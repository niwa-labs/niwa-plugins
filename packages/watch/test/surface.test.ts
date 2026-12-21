// Surface source, keyed invalidation, watch service tick listen(), anomalies slice, and auth/redaction.

import { existsSync } from "node:fs";
import { expect, test } from "bun:test";
import { z } from "zod";

import { grant, principalOf, record, type ClientId } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import {
  GLANCE_SLICE,
  ItemSchema,
  SURFACE_SOURCE,
  UI_MODULE,
  formatTarget,
  type Audience,
  type Change,
  type ReadContext,
  type ResolvedScope,
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";
import { createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";

import { runSubject, sessionSubject, watch, type Reading, type Subject } from "../src/index.ts";
import watchUiModule from "../src/ui/index.tsx";

const START = 1_700_000_000_000;
const GLOBAL_SCOPE: ResolvedScope = { kind: "global" };

const FixtureTurnStarted = record("session.turn-started", z.object({ session: z.string() }));
const FixtureActivity = record("session.activity", z.object({ session: z.string(), tool: z.string().optional(), sig: z.string().optional() }));
const FixtureRunStarted = record("workflow.run.started", z.object({ run: z.string() }));
const FixtureRunPaused = record("workflow.run.paused", z.object({ run: z.string() }));

function makeAuth(opts: {
  readonly isOwner?: boolean;
  readonly audience?: Audience;
  readonly allowedActions?: readonly string[];
} = {}): ReadContext {
  const isOwner = opts.isOwner ?? true;
  const allowed = new Set(opts.allowedActions ?? []);
  return {
    caller: { kind: "client", id: "test-caller" as ClientId },
    principal: principalOf(isOwner ? "owner" : "session", isOwner ? "owner" : "guest"),
    grant: isOwner ? "unlimited" : grant([...allowed]),
    policy: "p-1",
    audience: opts.audience ?? "owner",
    scope: GLOBAL_SCOPE,
    isOwner,
    canCall: (action) => isOwner || allowed.has(action),
    canEmit: () => isOwner,
  };
}

function makeSliceCtx(auth: ReadContext, now: number): SliceContext {
  return { auth, scope: auth.scope, audience: auth.audience, now };
}

test("watch offers keyed anomalies source, listen() on service tick, severity mapping, and valid UI_MODULE", async () => {
  const home = await tempHome();
  const clock = testClock(START);
  const sources = new Map<string, Source<any, any, any>>();
  const slices = new Map<string, SliceSpec<any>>();
  const uiModules: UiModule[] = [];

  const fixtures = plugin("fixtures", (api) => {
    api.declare(FixtureTurnStarted, FixtureActivity, FixtureRunStarted, FixtureRunPaused);
  });
  const surfaceProbe = plugin("surface", (api) => {
    for (const offer of api.offers(SURFACE_SOURCE)) sources.set(offer.value.id, offer.value);
    for (const offer of api.offers(GLANCE_SLICE)) slices.set(offer.value.id, offer.value);
    for (const offer of api.offers(UI_MODULE)) uiModules.push(offer.value);
  });

  const niwa = createNiwa({ home: home.path, clock });
  try {
    niwa.use(
      fixtures,
      watch({ silentAfter: 30_000, sessionLoopRepeats: 3, tick: 10_000 }),
      surfaceProbe,
    );
    await niwa.serve();

    expect([...sources.keys()]).toEqual(["watch.anomalies"]);
    expect([...slices.keys()]).toEqual(["watch.anomalies"]);
    expect(uiModules).toHaveLength(1);
    expect(uiModules[0]!.id).toBe("watch");
    expect(existsSync(uiModules[0]!.entry)).toBe(true);
    expect(watchUiModule.id).toBe("watch");
    expect(Object.keys(watchUiModule.screens)).toEqual(["watch.anomalies"]);

    const watchSource = sources.get("watch.anomalies") as Source<Subject, Reading, Reading>;
    const watchSlice = slices.get("watch.anomalies")!;

    const tickEvents: Array<{ event: Change<Subject>; generation: number }> = [];
    const dispose = watchSource.listen!((event, generation) => {
      tickEvents.push({ event, generation });
    });

    try {
      const stuckSession = sessionSubject("claude", "sess-stuck");
      const loopSession = sessionSubject("codex", "sess-loop");
      const waitingRun = runSubject("run-wait-1");
      const healthyRun = runSubject("run-ok-1");

      // Start subjects
      await niwa.emit(FixtureTurnStarted, { session: "claude sess-stuck" });
      await niwa.emit(FixtureTurnStarted, { session: "codex sess-loop" });
      await niwa.emit(FixtureActivity, { session: "codex sess-loop", tool: "Bash", sig: "same" });
      await niwa.emit(FixtureActivity, { session: "codex sess-loop", tool: "Bash", sig: "same" });
      await niwa.emit(FixtureActivity, { session: "codex sess-loop", tool: "Bash", sig: "same" });
      await niwa.emit(FixtureRunStarted, { run: "run-wait-1" });
      await niwa.emit(FixtureRunPaused, { run: "run-wait-1" });
      await niwa.emit(FixtureRunStarted, { run: "run-ok-1" });

      // Keyed invalidation on a single subject record MUST return only that subject's key.
      const latestRecords = await niwa.records.read();
      const lastRec = latestRecords.at(-1)!;
      expect(
        watchSource.affected({ records: [lastRec], seq: Number(lastRec.seq) }),
      ).toEqual([{ kind: "keys", keys: [healthyRun] }]);

      // Advance clock past silentAfter (30s) so watch service ticks and flags stuckSession + emits listen()!
      const genBefore = watchSource.generation!();
      await clock.advance(35_000);
      expect(watchSource.generation!()).toBeGreaterThan(genBefore);
      expect(
        tickEvents.some((e) => e.event.kind === "keys" && e.event.keys.includes(stuckSession)),
      ).toBe(true);

      // Keep healthyRun alive right before snapshot so it stays working, while stuckSession is stuck.
      const now = clock.now();
      const snap = { seq: Number((await niwa.records.read()).at(-1)?.seq ?? 0), at: now };

      // lookup([stuckSession]) returns ONLY stuckSession.
      const oneLookup = await watchSource.lookup([stuckSession], snap);
      expect(oneLookup.rows).toHaveLength(1);
      expect(oneLookup.rows[0]?.subject).toBe(stuckSession);
      expect(oneLookup.rows[0]?.state).toBe("stuck");

      // Snapshot & project anomalies slice
      const batch = await watchSource.snapshot("default", snap);
      const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
      const ownerCtx = makeSliceCtx(ownerAuth, now);

      const items = batch.rows
        .map((r) => watchSource.visible(ownerAuth, r))
        .filter((r): r is Reading => r !== null)
        .filter((r) => (watchSlice.select ? watchSlice.select(r, ownerCtx) : true))
        .map((r) => watchSlice.project(r, ownerCtx))
        .filter((i): i is NonNullable<typeof i> => i !== null);

      const byId = new Map(items.map((item) => [item.id, item]));
      const stuckItem = byId.get(`watch.anomaly:${stuckSession}`)!;
      const loopItem = byId.get(`watch.anomaly:${loopSession}`)!;
      const waitItem = byId.get(`watch.anomaly:${waitingRun}`)!;

      expect(stuckItem).toBeDefined();
      expect(ItemSchema.safeParse(stuckItem).success).toBe(true);
      expect(stuckItem.severity).toBe("urgent");
      expect(formatTarget(stuckItem.open)).toBe("niwa://entity/session/claude%20sess-stuck");
      expect(stuckItem.measures.some((m) => m.kind === "time" && m.meaning === "since")).toBe(true);

      expect(loopItem).toBeDefined();
      expect(ItemSchema.safeParse(loopItem).success).toBe(true);
      expect(loopItem.severity).toBe("act");
      expect(formatTarget(loopItem.open)).toBe("niwa://entity/session/codex%20sess-loop");

      expect(waitItem).toBeDefined();
      expect(ItemSchema.safeParse(waitItem).success).toBe(true);
      expect(waitItem.severity).toBe("notice");
      expect(formatTarget(waitItem.open)).toBe("niwa://entity/run/run-wait-1");

      // Authorization & publicLine redaction
      const deniedAuth = makeAuth({ isOwner: false, allowedActions: [] });
      expect(watchSource.visible(deniedAuth, oneLookup.rows[0]!)).toBeNull();

      const publicAuth = makeAuth({ isOwner: false, audience: "publicLine", allowedActions: ["watch.list"] });
      const publicItem = watchSlice.project(
        watchSource.visible(publicAuth, oneLookup.rows[0]!)!,
        makeSliceCtx(publicAuth, now),
      )!;
      expect(publicItem.title).not.toContain("sess-stuck");
    } finally {
      dispose();
    }
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
