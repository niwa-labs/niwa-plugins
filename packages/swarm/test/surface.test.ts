import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { recordId, recordTypeName } from "@niwa-labs/niwa/core";
import type { Caller, ClientId, Principal, PrincipalId, StoredRecord } from "@niwa-labs/niwa/core";
import { plugin, type PluginDb } from "@niwa-labs/niwa/plugin";
import {
  GLANCE_SLICE,
  ItemSchema,
  SURFACE_SOURCE,
  UI_MODULE,
  formatTarget,
  target,
  type Commit,
  type NiwaClient,
  type ProgressNode,
  type ReadContext,
  type ReadSnapshot,
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";
import { createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";

import {
  MONITOR_TICK_MS,
  createSwarmSurface,
  grantExternalAccess,
  revokeExternalAccess,
  swarm,
  swarmAdd,
  swarmDecision,
  swarmDecisionKey,
  swarmDecisionsTable,
  swarmFactsTable,
  swarmGenerationsTable,
  swarmIncidentsTable,
  swarmLaunch,
  swarmMembersTable,
  swarmNodesTable,
  swarmPlanPatch,
  swarmPost,
  swarmRunsTable,
  swarmSegmentsTable,
  swarmTick,
  swarmUiModule,
  swarmWorkReport,
  computeMetricsSnapshot,
} from "../src/index.ts";
import {
  CriticalPathBar,
  Launcher,
  Mascot,
  OperationWait,
  SwarmMissionScreen,
  SwarmMissionsScreen,
  SwarmStage,
  activityReader,
  callSwarm,
  default as swarmUiBundle,
  mascot,
  memberMood,
  screens,
  snapshotActivity,
  streamSlots,
  toolMood,
  watchActivity,
} from "../src/ui/index.tsx";
import type { MemberView } from "../src/ui/contracts.ts";
import { bubbleText } from "../src/ui/text.ts";

const START = 1_800_000_000_000;
const PKG_DIR = join(import.meta.dir, "..");
const UI_DIR = join(PKG_DIR, "src/ui");
const COCKPIT_SHARED_EXTERNALS = [
  "react",
  "react/jsx-runtime",
  "react/compiler-runtime",
  "react-dom",
  "react-dom/client",
  "@tanstack/react-query",
  "@niwa-labs/niwa/ui",
  "@niwa-labs/niwa/surface/contract",
  "@niwa-labs/niwa/ui-kit",
  "zod",
  "zod/v4",
] as const;

function makeReadContext(opts: {
  caller?: Caller;
  principal?: Principal;
  isOwner?: boolean;
  audience?: ReadContext["audience"];
  canCall?: (action: string, target?: string) => boolean;
  scope?: ReadContext["scope"];
}): ReadContext {
  const principal: Principal = opts.principal ?? { kind: "owner", id: "owner" as PrincipalId };
  const caller: Caller =
    opts.caller ??
    (opts.isOwner !== false
      ? { kind: "host" }
      : { kind: "client", id: `${principal.kind}:${principal.id}` as ClientId, principal });
  return {
    caller,
    principal,
    grant: opts.isOwner !== false ? "unlimited" : { actions: ["swarm.list"] } as never,
    policy: "pol-1",
    audience: opts.audience ?? "owner",
    scope: opts.scope ?? { kind: "global" },
    isOwner: opts.isOwner ?? true,
    canCall: opts.canCall ?? (() => opts.isOwner ?? true),
    canEmit: () => false,
  };
}

function makeSliceContext(auth: ReadContext, now: number): SliceContext {
  return { auth, scope: auth.scope, audience: auth.audience, now };
}

function fakeRecord(type: string, data: Record<string, unknown>, seq = 1): StoredRecord {
  return {
    id: recordId(`rec_${seq}_${type}`),
    seq: seq as never,
    stream: "swarm" as never,
    type: recordTypeName(type),
    schema: 1,
    root: recordId(`rec_${seq}`),
    cause: null,
    at: START as never,
    actor: { kind: "host" } as never,
    data,
  };
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else if (/\.(?:ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

describe("@niwa-labs/swarm surface sources, slices, and trusted UI module", () => {
  test("swarm plugin offers SURFACE_SOURCE, GLANCE_SLICE, and UI_MODULE to surface host", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    const capturedSources: Source<any, any, any>[] = [];
    const capturedSlices: SliceSpec<any>[] = [];
    const capturedModules: UiModule[] = [];

    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "surface-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    host.use(
      plugin("surface", (api) => {
        for (const entry of api.offers(SURFACE_SOURCE)) capturedSources.push(entry.value);
        for (const entry of api.offers(GLANCE_SLICE)) capturedSlices.push(entry.value);
        for (const entry of api.offers(UI_MODULE)) capturedModules.push(entry.value);
      }),
    );

    await host.serve();
    try {
      expect(capturedSources.map((s) => s.id)).toEqual([
        "swarm.missions",
        "swarm.decisions",
        "swarm.stalls",
      ]);
      expect(capturedSlices.map((s) => s.id)).toEqual([
        "swarm.missions",
        "swarm.decisions",
        "swarm.stalls",
      ]);
      expect(capturedModules.length).toBe(1);
      expect(capturedModules[0]?.id).toBe("swarm");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("swarm.missions supports keyed invalidation (mission A change does not look up mission B), ACL, and publicLine redaction", async () => {
    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: pin.id === "root_alpha" ? "project-alpha" : "project-beta",
          local: home.path,
          base: "main",
        }),
      }),
    );

    await host.serve();
    try {
      const mA = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_alpha", rev: 1 },
          profile: "standard",
          goal: "Mission Alpha secret kernel task",
          key: "launch-a",
        })
      ).mission;
      const mB = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_beta", rev: 1 },
          profile: "standard",
          goal: "Mission Beta sibling task",
          key: "launch-b",
        })
      ).mission;

      await host.call(swarmAdd, { mission: mA, key: "w1", name: "writer-1", brief: "Implement core" });
      await host.call(swarmPlanPatch, {
        mission: mA,
        key: "p1",
        baseRev: 0,
        reason: "Init plan",
        ops: [
          { op: "thread", id: "t1", phase: "build", ordinal: 0, title: "Core", goal: "Build core" },
          { op: "addNode", id: "n1", thread: "t1", title: "Kernel invariant", estimate: 5, owner: "writer-1" },
        ],
      });

      const surface = createSwarmSurface({ db: host.db as unknown as PluginDb, now: () => clock.now() });
      const snapAt: ReadSnapshot = { seq: 10, at: clock.now() };
      const initial = await surface.missionsSource.snapshot("default", snapAt);
      expect(initial.rows.map((r) => r.mission).sort()).toEqual([mA, mB].sort());

      // 1. Keyed invalidation: commit touching mission A invalidates ONLY [mA], never mB!
      const commitA: Commit = {
        seq: 11,
        records: [fakeRecord("swarm.posted", { mission: mA, seq: 1 }, 11)],
      };
      const changesA = surface.missionsSource.affected(commitA);
      expect(changesA).toEqual([{ kind: "keys", keys: [mA] }]);

      // Lookup with ONLY dirty keys returns ONLY mA (never queries or returns mB).
      const lookedUp = await surface.missionsSource.lookup([mA], { seq: 11, at: clock.now() });
      expect(lookedUp.rows.map((r) => r.mission)).toEqual([mA]);

      // Unrelated commit produces zero invalidations.
      expect(
        surface.missionsSource.affected({
          seq: 12,
          records: [fakeRecord("kv.set", { key: "unrelated" }, 12)],
        }),
      ).toEqual([]);

      // 2. ACL enforcement: owner, denied caller, external grant (mA only), revoked, and bound member
      const rowA = initial.rows.find((r) => r.mission === mA)!;
      const rowB = initial.rows.find((r) => r.mission === mB)!;

      const ownerAuth = makeReadContext({ isOwner: true });
      expect(surface.missionsSource.visible(ownerAuth, rowA)?.title).toBe("Mission Alpha secret kernel task");
      expect(surface.missionsSource.visible(ownerAuth, rowB)?.title).toBe("Mission Beta sibling task");

      const deniedAuth = makeReadContext({
        isOwner: false,
        principal: { kind: "client", id: "no-grant" as PrincipalId },
        canCall: () => false,
      });
      expect(surface.missionsSource.visible(deniedAuth, rowA)).toBeNull();
      expect(surface.missionsSource.visible(deniedAuth, rowB)).toBeNull();

      const extPrincipal: Principal = { kind: "client", id: "ext-reader" as PrincipalId };
      const extAuth = makeReadContext({
        isOwner: false,
        principal: extPrincipal,
        caller: { kind: "client", id: "c-ext" as ClientId, principal: extPrincipal },
        canCall: (a) => a === "swarm.list",
      });
      // Before grant -> neither visible
      expect(surface.missionsSource.visible(extAuth, rowA)).toBeNull();
      expect(surface.missionsSource.visible(extAuth, rowB)).toBeNull();

      // Grant mA ONLY -> sees mA, NOT mB
      grantExternalAccess(host.db, { principal: "client:ext-reader", mission: mA, role: "reader" });
      expect(surface.missionsSource.visible(extAuth, rowA)?.mission).toBe(mA);
      expect(surface.missionsSource.visible(extAuth, rowB)).toBeNull();

      // Revoke -> denied again
      revokeExternalAccess(host.db, { principal: "client:ext-reader", mission: mA });
      expect(surface.missionsSource.visible(extAuth, rowA)).toBeNull();

      // Bound active member session of mA -> sees ONLY mA, NOT mB
      const writerA = host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mA), eq(swarmMembersTable.name, "writer-1")))
        .get()!;
      host.db.client
        .update(swarmGenerationsTable)
        .set({ session: "sess_writer_a" })
        .where(
          and(
            eq(swarmGenerationsTable.m, mA),
            eq(swarmGenerationsTable.member, writerA.id),
            eq(swarmGenerationsTable.isCurrent, 1),
          ),
        )
        .run();
      const memberPrincipal: Principal = { kind: "session", id: "sess_writer_a" as PrincipalId };
      const memberAuth = makeReadContext({
        isOwner: false,
        principal: memberPrincipal,
        caller: { kind: "client", id: "c-mem" as ClientId, principal: memberPrincipal },
        canCall: (a) => a === "swarm.status",
      });
      expect(surface.missionsSource.visible(memberAuth, rowA)?.mission).toBe(mA);
      expect(surface.missionsSource.visible(memberAuth, rowB)).toBeNull();

      // Killed/stale member generation is immediately denied
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "killed" })
        .where(and(eq(swarmMembersTable.m, mA), eq(swarmMembersTable.id, writerA.id)))
        .run();
      expect(surface.missionsSource.visible(memberAuth, rowA)).toBeNull();

      // 3. publicLine redaction: hides mission title, line, project label, run, member sessions, and bottleneck title/member
      // Insert a supervisor run + active member session and re-snapshot to verify owner linkage vs publicLine redaction
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting" })
        .where(and(eq(swarmMembersTable.m, mA), eq(swarmMembersTable.id, writerA.id)))
        .run();
      host.db.client
        .update(swarmGenerationsTable)
        .set({ session: "s-member-active" })
        .where(
          and(
            eq(swarmGenerationsTable.m, mA),
            eq(swarmGenerationsTable.member, writerA.id),
            eq(swarmGenerationsTable.isCurrent, 1),
          ),
        )
        .run();
      host.db.client
        .insert(swarmRunsTable)
        .values({ m: mA, epoch: 1, run: "run-swarm-sup-a", state: "running" })
        .run();
      const snapLinked = await surface.missionsSource.snapshot("default", { seq: 15, at: clock.now() });
      const rowLinked = snapLinked.rows.find((r) => r.mission === mA)!;

      const publicAuth = makeReadContext({ isOwner: true, audience: "publicLine" });
      const redactedA = surface.missionsSource.visible(publicAuth, rowLinked)!;
      expect(redactedA.redacted).toBe(true);
      expect(redactedA.title).toBe("Сворм");
      expect(redactedA.title).not.toContain("secret");
      expect(redactedA.project.label).toBe("Проект");
      expect(redactedA.line).toBeUndefined();
      expect(redactedA.run).toBeUndefined();
      expect(redactedA.memberSessions).toEqual([]);

      // 4. Slice projection conforms to ItemSchema with subject, open, root, run, related sessions, and measures
      const missionsSlice = surface.slices.find((s) => s.id === "swarm.missions")!;
      const safeA = surface.missionsSource.visible(ownerAuth, rowLinked)!;
      const item = missionsSlice.project(safeA, makeSliceContext(ownerAuth, clock.now()))!;
      expect(() => ItemSchema.parse(item)).not.toThrow();
      expect(item.subject).toEqual({ kind: "mission", id: mA });
      expect(formatTarget(item.open)).toBe(`niwa://entity/mission/${mA}`);
      expect(item.root).toBe("root_alpha");
      expect(item.run).toBe("run-swarm-sup-a");
      expect(item.related).toContainEqual({ kind: "session", id: "s-member-active" });
      const redactedItem = missionsSlice.project(redactedA, makeSliceContext(publicAuth, clock.now()))!;
      expect(redactedItem.run).toBeUndefined();
      expect(redactedItem.related).toBeUndefined();
      expect(item.measures.some((m) => m.kind === "count" && m.label === "activeWorkers")).toBe(true);
      expect(item.measures.some((m) => m.kind === "count" && m.label === "nodes" && m.total === 1)).toBe(true);
      expect(item.measures.some((m) => m.kind === "phase" && m.name.includes("bottleneck"))).toBe(true);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("swarm.decisions shares exact canonical decisionKey ('request:<id>') with owner requests and invalidates on request outcomes", async () => {
    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "dec-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );

    await host.serve();
    try {
      const m1 = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_dec", rev: 1 },
          profile: "standard",
          goal: "Decision dedupe mission",
          key: "launch-dec",
        })
      ).mission;

      const deadline = START + 30 * 60_000;
      const d1 = await host.call(swarmDecision, {
        mission: m1,
        key: "dec-with-req",
        question: "Approve storage migration?",
        choices: [
          { id: "yes", label: "Approve" },
          { id: "no", label: "Reject" },
        ],
        deadline,
      });
      const d2 = await host.call(swarmDecision, {
        mission: m1,
        key: "dec-without-req",
        question: "Pending unbound decision",
        choices: [{ id: "ok", label: "OK" }],
      });

      // Bind d1 to an owner request id (as the supervisor workflow does via request.ask)
      const ownerRequestId = "req-owner-9001";
      host.db.client
        .update(swarmDecisionsTable)
        .set({ request: ownerRequestId })
        .where(and(eq(swarmDecisionsTable.m, m1), eq(swarmDecisionsTable.id, d1.id)))
        .run();

      const surface = createSwarmSurface({ db: host.db as unknown as PluginDb, now: () => clock.now() });
      const snap = await surface.decisionsSource.snapshot("default", { seq: 20, at: clock.now() });
      expect(snap.rows.length).toBe(2);

      const ownerAuth = makeReadContext({ isOwner: true });
      const decisionsSlice = surface.slices.find((s) => s.id === "swarm.decisions")!;

      const rowWithReq = snap.rows.find((r) => r.id === d1.id)!;
      const safeWithReq = surface.decisionsSource.visible(ownerAuth, rowWithReq)!;
      const itemWithReq = decisionsSlice.project(safeWithReq, makeSliceContext(ownerAuth, clock.now()))!;
      expect(() => ItemSchema.parse(itemWithReq)).not.toThrow();

      // CRITICAL: exact canonical decisionKey matching requests.open (`request:<id>`)
      expect(itemWithReq.decisionKey).toBe(`request:${ownerRequestId}`);
      expect(itemWithReq.decisionKey).toBe(swarmDecisionKey(m1, d1.id, ownerRequestId));
      expect(itemWithReq.subject).toEqual({ kind: "request", id: ownerRequestId });
      expect(itemWithReq.related).toEqual([{ kind: "mission", id: m1 }]);
      expect(itemWithReq.open).toEqual(target.entity("mission", m1, { section: "decisions" }));
      expect(
        itemWithReq.measures.some((m) => m.kind === "time" && m.meaning === "due" && m.at === deadline),
      ).toBe(true);
      expect(surface.decisionsSource.nextChangeAt?.(safeWithReq, START)).toBe(deadline - 10 * 60_000);

      // Decision without linked request uses swarm-decision:${m}:${id}
      const rowNoReq = snap.rows.find((r) => r.id === d2.id)!;
      const safeNoReq = surface.decisionsSource.visible(ownerAuth, rowNoReq)!;
      const itemNoReq = decisionsSlice.project(safeNoReq, makeSliceContext(ownerAuth, clock.now()))!;
      expect(() => ItemSchema.parse(itemNoReq)).not.toThrow();
      expect(itemNoReq.decisionKey).toBe(`swarm-decision:${m1}:${d2.id}`);
      expect(itemNoReq.subject).toEqual({ kind: "mission", id: m1 });
      expect(itemNoReq.related).toEqual([{ kind: "mission", id: m1 }]);

      // Invalidation on swarm.decision-changed, request.answered, request.cancelled, request.expired
      expect(
        surface.decisionsSource.affected({
          seq: 21,
          records: [fakeRecord("swarm.decision-changed", { mission: m1, id: d2.id, state: "answered" }, 21)],
        }),
      ).toEqual([{ kind: "keys", keys: [`${m1}:${d2.id}`] }]);

      for (const reqType of ["request.answered", "request.cancelled", "request.expired"]) {
        expect(
          surface.decisionsSource.affected({
            seq: 22,
            records: [fakeRecord(reqType, { id: ownerRequestId }, 22)],
          }),
        ).toEqual([{ kind: "keys", keys: [`${m1}:${d1.id}`] }]);
      }

      // Unrelated request outcome does not invalidate any Swarm decision
      expect(
        surface.decisionsSource.affected({
          seq: 23,
          records: [fakeRecord("request.answered", { id: "req-foreign-999" }, 23)],
        }),
      ).toEqual([]);

      // Marking decision answered removes it from lookup
      host.db.client
        .update(swarmDecisionsTable)
        .set({ state: "answered" })
        .where(and(eq(swarmDecisionsTable.m, m1), eq(swarmDecisionsTable.id, d1.id)))
        .run();
      const afterAnswer = await surface.decisionsSource.lookup([`${m1}:${d1.id}`], {
        seq: 24,
        at: clock.now(),
      });
      expect(afterAnswer.rows).toEqual([]);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("swarm.stalls surfaces unresolved monitor incidents, blocked members, and circular waits with mission-scoped invalidation", async () => {
    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "stall-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );

    await host.serve();
    try {
      const mA = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_stall", rev: 1 },
          profile: "standard",
          goal: "Stall mission A",
          key: "launch-stall-a",
        })
      ).mission;
      const mB = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_stall", rev: 1 },
          profile: "standard",
          goal: "Healthy mission B",
          key: "launch-stall-b",
        })
      ).mission;

      await host.call(swarmAdd, { mission: mA, key: "add-a", name: "alice", brief: "Work A" });
      await host.call(swarmAdd, { mission: mA, key: "add-b", name: "bob", brief: "Work B" });

      // Put coordinator in waiting + unread post -> monitor opens unresolved incident
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(eq(swarmMembersTable.m, mA))
        .run();
      await host.call(swarmPost, { mission: mA, key: "p1", body: "@coordinator Needs triage" });
      await clock.advance(MONITOR_TICK_MS + 1000);
      await host.call(swarmTick, { mission: mA, epoch: 1, due: clock.now() });

      // Put alice & bob in a circular wait cycle without a runnable exit
      host.db.client
        .update(swarmMembersTable)
        .set({ policy: JSON.stringify({ ownedPaths: [], waitMode: "mentions", waitSince: 0, waitingOn: ["bob"] }) })
        .where(and(eq(swarmMembersTable.m, mA), eq(swarmMembersTable.name, "alice")))
        .run();
      host.db.client
        .update(swarmMembersTable)
        .set({ policy: JSON.stringify({ ownedPaths: [], waitMode: "mentions", waitSince: 0, waitingOn: ["alice"] }) })
        .where(and(eq(swarmMembersTable.m, mA), eq(swarmMembersTable.name, "bob")))
        .run();

      const surface = createSwarmSurface({ db: host.db as unknown as PluginDb, now: () => clock.now() });
      const snap = await surface.stallsSource.snapshot("default", { seq: 30, at: clock.now() });

      // Must include both the unread-coordinator incident AND circular-wait stall for mA, zero for mB!
      expect(snap.rows.every((r) => r.mission === mA)).toBe(true);
      expect(snap.rows.some((r) => r.kind === "unread-coordinator")).toBe(true);
      expect(snap.rows.some((r) => r.kind === "circular-wait" && r.severity === "urgent")).toBe(true);

      const ownerAuth = makeReadContext({ isOwner: true });
      const stallsSlice = surface.slices.find((s) => s.id === "swarm.stalls")!;
      for (const row of snap.rows) {
        const safe = surface.stallsSource.visible(ownerAuth, row)!;
        const item = stallsSlice.project(safe, makeSliceContext(ownerAuth, clock.now()))!;
        expect(() => ItemSchema.parse(item)).not.toThrow();
        expect(["urgent", "act"]).toContain(item.severity);
        expect(item.open).toEqual(target.entity("mission", mA));
      }

      // Mission B commit does NOT invalidate Mission A stalls
      const changesB = surface.stallsSource.affected({
        seq: 31,
        records: [fakeRecord("swarm.posted", { mission: mB, seq: 1 }, 31)],
      });
      expect(changesB).toEqual([]);

      // Resolving the incident in DB + emitting swarm.incident-changed removes it on lookup
      const openInc = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(eq(swarmIncidentsTable.m, mA))
        .get()!;
      host.db.client
        .update(swarmIncidentsTable)
        .set({ resolved: clock.now() })
        .where(and(eq(swarmIncidentsTable.m, mA), eq(swarmIncidentsTable.key, openInc.key)))
        .run();

      const resolvedChanges = surface.stallsSource.affected({
        seq: 32,
        records: [
          fakeRecord("swarm.incident-changed", { mission: mA, key: openInc.key, state: "resolved" }, 32),
        ],
      });
      expect(resolvedChanges[0]?.kind).toBe("keys");
      const lookupAfterResolve = await surface.stallsSource.lookup([`${mA}:${openInc.key}`], {
        seq: 32,
        at: clock.now(),
      });
      expect(lookupAfterResolve.rows).toEqual([]);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("UI_MODULE manifest declares swarm.missions and swarm.mission (owns: 'mission') with valid entry & params", () => {
    const manifest = swarmUiModule();
    expect(manifest.id).toBe("swarm");
    expect(existsSync(manifest.entry)).toBe(true);
    expect(manifest.entry.endsWith("/src/ui/index.tsx")).toBe(true);

    const missionsSpec = manifest.screens.find((s) => s.id === "swarm.missions");
    const missionSpec = manifest.screens.find((s) => s.id === "swarm.mission");
    expect(missionsSpec).toBeDefined();
    expect(missionsSpec!.layouts).toEqual(["full", "pane"]);
    expect(missionsSpec!.owns).toBeUndefined();

    expect(missionSpec).toBeDefined();
    expect(missionSpec!.owns).toBe("mission");
    expect(missionSpec!.layouts).toEqual(["full", "pane", "card"]);

    // Validate Zod params schema for swarm.mission
    const paramsSchema = missionSpec!.params as { safeParse: (v: unknown) => { success: boolean } };
    expect(paramsSchema.safeParse({ id: "m_123" }).success).toBe(true);
    expect(
      paramsSchema.safeParse({ id: "m_123", tab: "workers", member: "writer-1", rev: "3" }).success,
    ).toBe(true);
    expect(paramsSchema.safeParse({ id: "" }).success).toBe(false);
    expect(paramsSchema.safeParse({}).success).toBe(false);

    // Runtime UI bundle matches manifest screens
    expect(swarmUiBundle.id).toBe("swarm");
    expect(screens["swarm.missions"]).toBe(SwarmMissionsScreen);
    expect(screens["swarm.mission"]).toBe(SwarmMissionScreen);
    expect(SwarmMissionsScreen.layouts).toEqual(["full", "pane"]);
    expect(SwarmMissionScreen.layouts).toEqual(["full", "pane", "card"]);
  });

  test("src/ui preserves Mascot, SwarmStage, CriticalPathBar, Launcher, live speech bubbles, browser build, and rejects session.pool.*", async () => {
    // 1. Key Studio components & mascot/live-activity primitives are preserved
    expect(typeof Mascot).toBe("function");
    expect(typeof SwarmStage).toBe("function");
    expect(typeof CriticalPathBar).toBe("function");
    expect(typeof Launcher).toBe("function");
    expect(typeof OperationWait).toBe("function");

    // Deterministic mission/role mascots & tool mood matching
    const m1 = mascot("m_alpha", "writer-1", "worker");
    expect(mascot("m_alpha", "writer-1", "worker")).toEqual(m1);
    expect(mascot("m_beta", "writer-1", "worker").seed).not.toBe(m1.seed);
    expect(toolMood("read_file")).toBe("read");
    expect(toolMood("swarm.edit")).toBe("edit");
    expect(toolMood("swarm.build")).toBe("run");
    expect(toolMood("swarm.post")).toBe("board");

    // 2. Live inter-tool speech bubbles over client.sessions.stream
    const workingMember: Pick<MemberView, "state" | "session" | "id" | "activeTool" | "recentTools" | "wait"> = {
      id: "w1",
      state: "working",
      session: "sess-w1",
      wait: null,
      activeTool: { tool: "read_file" },
      recentTools: ["list"],
    };
    const reader = activityReader(snapshotActivity(workingMember));
    expect(reader({ kind: "frame", channel: "assistant", data: { text: "Checking <" } }).speech).toBe("Checking");
    expect(reader({ kind: "frame", channel: "delta", data: "tool>secret</tool> now" }).speech).toBe("Checking now");
    expect(
      reader({ kind: "frame", channel: "assistant", data: { kind: "tool-call", name: "edit_file", input: "hidden" } }),
    ).toMatchObject({ speech: "Checking now", tool: "edit_file", speaking: false });
    expect(reader({ kind: "record", record: { type: "session.retry.changed", data: { text: "hidden" } } }).speech).toBe(
      "Checking now",
    );
    expect(bubbleText('Found {"args":"raw"}')).toBe("Found");
    expect(memberMood({ state: "operation-wait", wait: null }, "swarm.build")).toBe("operation-wait");
    expect([...streamSlots([workingMember])]).toEqual(["w1"]);

    // watchActivity uses client.sessions.stream and rejects late callbacks after dispose
    let streamedListener: ((event: unknown) => void) | undefined;
    let streamDisposed = 0;
    const mockClient = {
      call: async () => {
        throw new Error("should not be called");
      },
      sessions: {
        read: async () => ({ items: [] }),
        stream: (_sessionId: string, fn: (event: unknown) => void) => {
          streamedListener = fn;
          return () => {
            streamDisposed += 1;
          };
        },
      },
    } as unknown as NiwaClient;

    const seenSpeech: string[] = [];
    const stopWatch = watchActivity(mockClient, "sess-w1", snapshotActivity(workingMember), (val) =>
      seenSpeech.push(val.speech),
    );
    streamedListener?.({ type: "session.assistant", data: { text: "Live update!" } });
    await Bun.sleep(80);
    expect(seenSpeech).toEqual(["Live update!"]);
    stopWatch();
    streamedListener?.({ type: "session.assistant", data: { text: "Late update!" } });
    await Bun.sleep(80);
    expect(streamDisposed).toBe(1);
    expect(seenSpeech).toEqual(["Live update!"]);

    // 3. Strict guard: callSwarm rejects ALL session.pool.* calls before touching client.call
    await expect(callSwarm(mockClient, "session.pool.list", {})).rejects.toThrow(/пулов подписок/i);
    await expect(callSwarm(mockClient, "session.pool.summary", {})).rejects.toThrow(/пулов подписок/i);

    // 4. Static scan across src/ui/ enforces zero forbidden APIs & zero pool/retry data queries
    const uiFiles = listFiles(UI_DIR);
    expect(uiFiles.length).toBeGreaterThanOrEqual(20);
    const forbidden: readonly RegExp[] = [
      /\blocalStorage\b/,
      /\bsessionStorage\b/,
      /\bindexedDB\b/,
      /\bdocument\.cookie\b/,
      /\bBun\.serve\b/,
      /from\s+["'](?:node|bun):/,
      /\bsession\.pool\.(?:list|operations|probe|release|resolve)\b/,
      /\bSessionPoolChanged\b/,
      /\bSessionRetryChanged\b/,
      /\bSessionProviderObserved\b/,
    ];
    for (const file of uiFiles) {
      const text = readFileSync(file, "utf8");
      for (const re of forbidden) {
        expect({ file, match: re.exec(text)?.[0] }).toEqual({ file, match: undefined });
      }
    }

    // 5. Server boundary guard: src/surface.ts & src/index.ts have ZERO React/UI imports
    for (const serverFile of [join(PKG_DIR, "src/surface.ts"), join(PKG_DIR, "src/index.ts")]) {
      const source = readFileSync(serverFile, "utf8");
      expect(source).not.toMatch(/from\s+["'](?:react|react-dom|@niwa-labs\/ui|@niwa-labs\/ui-kit|\.?\.\/ui\/)/);
    }

    // 6. Browser bundling check: Bun.build produces single ESM bundle with ONLY Cockpit shared externals + mascot CSS
    const built = await Bun.build({
      throw: false,
      entrypoints: [join(UI_DIR, "index.tsx")],
      target: "browser",
      format: "esm",
      external: [...COCKPIT_SHARED_EXTERNALS],
      jsx: { runtime: "automatic", importSource: "react", development: false },
    });
    expect(built.success, built.logs.map((l) => l.message).join("\n")).toBe(true);
    expect(built.outputs.length).toBe(1);
    const bundleText = await built.outputs[0]!.text();
    expect(bundleText).toContain(".swarm-studio");
    expect(bundleText).toContain(".ss-stage-track");
    expect(bundleText).toContain("@keyframes ss-scan");
    expect(bundleText).toContain("@keyframes ss-blink");
    expect(bundleText).toContain("prefers-reduced-motion: reduce");
    expect(bundleText).toContain("#081426");
    expect(bundleText).toContain("#10223D");
    expect(bundleText).toContain("Ожидание операции ↗");

    const allowed = new Set<string>(COCKPIT_SHARED_EXTERNALS);
    const imports = new Bun.Transpiler({ loader: "js" }).scanImports(bundleText).map((i) => i.path);
    for (const spec of imports) {
      expect(allowed.has(spec), `Unexpected external import "${spec}" in src/ui bundle`).toBe(true);
    }

    // 7. Every swarm.* action called by src/ui/ exists verbatim in src/actions.ts
    const actionsSource = readFileSync(join(PKG_DIR, "src/actions.ts"), "utf8");
    const registered = new Set<string>();
    const regRe = /actionRef\("([a-z0-9._-]+)"/g;
    let rm: RegExpExecArray | null;
    while ((rm = regRe.exec(actionsSource)) !== null) {
      if (rm[1]) registered.add(rm[1]);
    }
    const callRe = /\bcallSwarm(?:<[^>]+>)?\(\s*[^,]+,\s*"(swarm\.[a-z0-9._-]+)"/g;
    for (const file of uiFiles) {
      const text = readFileSync(file, "utf8");
      let cm: RegExpExecArray | null;
      while ((cm = callRe.exec(text)) !== null) {
        expect(registered.has(cm[1]!), `Action "${cm[1]}" in ${file} not found in src/actions.ts`).toBe(true);
      }
    }
  });

  test("swarm.missions populates Kimi CPM item.progress with phase/lane tree, activeTool, 100% parity, homogeneous fallback, and redaction", async () => {
    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "kimi-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );

    await host.serve();
    try {
      const missionId = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_kimi", rev: 1 },
          profile: "standard",
          goal: { title: "Ship unified Kimi progress", badge: "Kimi CPM" },
          key: "launch-kimi",
        })
      ).mission;

      await host.call(swarmAdd, { mission: missionId, key: "w1", name: "writer-a", brief: "Implement API" });
      await host.call(swarmAdd, { mission: missionId, key: "w2", name: "writer-b", brief: "Write tests" });
      await host.call(swarmPlanPatch, {
        mission: missionId,
        key: "p-kimi",
        baseRev: 0,
        reason: "Parallel build graph",
        ops: [
          { op: "phase", id: "build", ordinal: 0, title: "Build" },
          { op: "phase", id: "verify", ordinal: 1, title: "Verify" },
          { op: "thread", id: "t-build", phase: "build", ordinal: 0, title: "Core", goal: "Build core" },
          { op: "thread", id: "t-verify", phase: "verify", ordinal: 0, title: "QA", goal: "Verify" },
          { op: "addNode", id: "n-spec", thread: "t-build", title: "Spec", estimate: 2, owner: "writer-a" },
          { op: "addNode", id: "n-api", thread: "t-build", title: "API", estimate: 6, owner: "writer-a" },
          { op: "addNode", id: "n-ui", thread: "t-build", title: "UI", estimate: 3, owner: "writer-b" },
          { op: "addNode", id: "n-qa", thread: "t-verify", title: "QA Gate", estimate: 2, owner: "writer-b" },
          { op: "link", pred: "n-spec", succ: "n-api", kind: "depends" },
          { op: "link", pred: "n-spec", succ: "n-ui", kind: "depends" },
          { op: "link", pred: "n-api", succ: "n-qa", kind: "depends" },
          { op: "link", pred: "n-ui", succ: "n-qa", kind: "depends" },
        ],
      });

      const db = host.db as unknown as PluginDb;
      // Set realistic node & member states + realized Kimi segments + active pending tool fact.
      db.client
        .update(swarmNodesTable)
        .set({ state: "accepted" })
        .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, "n-spec")))
        .run();
      db.client
        .update(swarmNodesTable)
        .set({ state: "running" })
        .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, "n-api")))
        .run();
      db.client
        .update(swarmNodesTable)
        .set({ state: "running" })
        .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, "n-ui")))
        .run();
      db.client
        .update(swarmMembersTable)
        .set({ state: "working" })
        .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "writer-a")))
        .run();

      db.client
        .insert(swarmSegmentsTable)
        .values([
          {
            m: missionId,
            id: "seg-spec",
            node: "n-spec",
            op: "op-1",
            attempt: 1,
            member: "writer-a",
            gen: 1,
            predecessors: JSON.stringify([]),
            started: START,
            ended: START + 1000,
            rounds: 2,
            calls: 4,
            turns: 1,
            coverage: "exact",
          },
          {
            m: missionId,
            id: "seg-api",
            node: "n-api",
            op: "op-2",
            attempt: 1,
            member: "writer-a",
            gen: 1,
            predecessors: JSON.stringify(["seg-spec"]),
            started: START + 1000,
            ended: null,
            rounds: 6,
            calls: 14,
            turns: 2,
            coverage: "exact",
          },
          {
            m: missionId,
            id: "seg-ui",
            node: "n-ui",
            op: "op-3",
            attempt: 1,
            member: "writer-b",
            gen: 1,
            predecessors: JSON.stringify(["seg-spec"]),
            started: START + 1000,
            ended: null,
            rounds: 3,
            calls: 5,
            turns: 1,
            coverage: "exact",
          },
        ])
        .run();

      db.client
        .insert(swarmFactsTable)
        .values({
          m: missionId,
          op: "op-2",
          attempt: 1,
          kind: "tool-call",
          sourceKey: "call-live-1",
          segment: "seg-api",
          payload: JSON.stringify({
            tool: "edit_file /secret/path/file.ts",
            status: "pending",
            started: START + 2000,
            ended: null,
          }),
        })
        .run();

      const metrics = computeMetricsSnapshot(db, missionId, clock.now());
      const surface = createSwarmSurface({ db, now: () => clock.now() });
      const snap = await surface.missionsSource.snapshot("default", { seq: 20, at: clock.now() });
      const row = snap.rows.find((r) => r.mission === missionId)!;

      const ownerAuth = makeReadContext({ isOwner: true, audience: "owner" });
      const modelAuth = makeReadContext({ isOwner: true, audience: "model" });
      const publicAuth = makeReadContext({ isOwner: true, audience: "publicLine" });

      const missionsSlice = surface.slices.find((s) => s.id === "swarm.missions")!;
      const ownerItem = missionsSlice.project(
        surface.missionsSource.visible(ownerAuth, row)!,
        makeSliceContext(ownerAuth, clock.now()),
      )!;
      expect(() => ItemSchema.parse(ownerItem)).not.toThrow();
      expect(ownerItem.badge).toBe("Kimi CPM");
      expect(ownerItem.progress).toBeDefined();

      // 100% Kimi CPM parity with computeMetricsSnapshot: C=2+6=8, W=2+6+3=11, P=11/8=1.38
      expect(ownerItem.progress!.unit).toBe("rounds");
      expect(ownerItem.progress!.criticalSteps).toBe(metrics.criticalSteps);
      expect(ownerItem.progress!.criticalSteps).toBe(8);
      expect(ownerItem.progress!.totalWork).toBe(metrics.totalWork);
      expect(ownerItem.progress!.totalWork).toBe(11);
      expect(ownerItem.progress!.parallelism).toBe(metrics.parallelism);
      expect(ownerItem.progress!.parallelism).toBe(1.38);
      expect(ownerItem.progress!.toolCalls).toBe(23);
      expect(ownerItem.progress!.done).toBe(1);
      expect(ownerItem.progress!.total).toBe(4);
      expect(ownerItem.progress!.bottleneck?.id).toBe("n-api");
      expect(ownerItem.progress!.bottleneck?.owner).toBe("writer-a");

      // Phase -> lane tree includes critical markers, rounds, toolCalls, owner, and live activeTool
      const buildPhase = ownerItem.progress!.tree.find((n) => n.id === "build")!;
      expect(buildPhase).toBeDefined();
      expect(buildPhase.critical).toBe(true);
      expect(buildPhase.done).toBe(1);
      expect(buildPhase.total).toBe(3);
      const apiNode = buildPhase.children?.find((n) => n.id === "n-api")!;
      expect(apiNode.badge).toBe("writer-a");
      expect(apiNode.critical).toBe(true);
      expect(apiNode.rounds).toBe(6);
      expect(apiNode.toolCalls).toBe(14);
      expect(apiNode.estimatedRounds).toBe(6);
      expect(apiNode.estimateSource).toBe("plan");
      expect(apiNode.owner).toBe("writer-a");
      expect(apiNode.activeTool).toBe("edit_file /secret/path/file.ts");
      expect(buildPhase.estimatedRounds).toBe(8);
      expect(buildPhase.estimateSource).toBe("plan");
      expect(ownerItem.progress!.estimatedRounds).toBe(10); // baselineSpan = 2 + 6 + 2
      expect(ownerItem.progress!.estimateSource).toBe("plan");

      // Model audience sanitizes raw paths from activeTool!
      const modelItem = missionsSlice.project(
        surface.missionsSource.visible(modelAuth, row)!,
        makeSliceContext(modelAuth, clock.now()),
      )!;
      const modelApi = modelItem.progress!.tree.find((n) => n.id === "build")?.children?.find((n) => n.id === "n-api");
      expect(modelApi?.activeTool).toBe("edit_file");

      // publicLine redaction drops tree & bottleneck while keeping numeric Kimi aggregates
      const publicItem = missionsSlice.project(
        surface.missionsSource.visible(publicAuth, row)!,
        makeSliceContext(publicAuth, clock.now()),
      )!;
      expect(publicItem.badge).toBeUndefined();
      expect(publicItem.progress!.tree).toEqual([]);
      expect(publicItem.progress!.bottleneck).toBeUndefined();
      expect(publicItem.progress!.criticalSteps).toBe(8);
      expect(publicItem.progress!.totalWork).toBe(11);
      expect(publicItem.progress!.parallelism).toBe(1.38);

      // Homogeneous-unit fallback: switching one branch to turn-fallback recomputes entire DAG in turns!
      db.client
        .update(swarmSegmentsTable)
        .set({ coverage: "turn-fallback" })
        .where(and(eq(swarmSegmentsTable.m, missionId), eq(swarmSegmentsTable.id, "seg-ui")))
        .run();
      const snapFallback = await surface.missionsSource.snapshot("default", { seq: 21, at: clock.now() });
      const rowFallback = snapFallback.rows.find((r) => r.mission === missionId)!;
      const fallbackItem = missionsSlice.project(
        surface.missionsSource.visible(ownerAuth, rowFallback)!,
        makeSliceContext(ownerAuth, clock.now()),
      )!;
      expect(fallbackItem.progress!.unit).toBe("turns");
      expect(fallbackItem.progress!.criticalSteps).toBe(3); // 1 + 2 turns
      expect(fallbackItem.progress!.totalWork).toBe(4); // 1 + 2 + 1 turns

      // Working member on a ready node with unassigned tool calls promotes node/phase to active and exposes since measure.
      db.client
        .update(swarmNodesTable)
        .set({ state: "ready" })
        .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, "n-api")))
        .run();
      db.client
        .update(swarmSegmentsTable)
        .set({ node: "__unassigned", calls: 37, rounds: 9 })
        .where(and(eq(swarmSegmentsTable.m, missionId), eq(swarmSegmentsTable.id, "seg-api")))
        .run();
      const snapLive = await surface.missionsSource.snapshot("default", { seq: 22, at: clock.now() });
      const rowLive = snapLive.rows.find((r) => r.mission === missionId)!;
      const liveItem = missionsSlice.project(
        surface.missionsSource.visible(ownerAuth, rowLive)!,
        makeSliceContext(ownerAuth, clock.now()),
      )!;
      const liveBuild = liveItem.progress!.tree.find((n) => n.id === "build")!;
      const liveApi = liveBuild.children!.find((n) => n.id === "n-api")!;
      expect(liveBuild.state).toBe("active");
      expect(liveApi.state).toBe("active");
      expect(liveApi.toolCalls).toBe(37);
      expect(liveItem.measures.some((m) => m.kind === "time" && m.meaning === "since" && m.at === rowLive.created)).toBe(true);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("swarm.missions attributes __coord worker work once, preserves direct node work, and derives clean fallback badges", async () => {
    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "coord-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const missionId = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_coord", rev: 1 },
          profile: "standard",
          goal: { title: "Implement Replay extensions for progress" },
          key: "launch-coord",
        })
      ).mission;
      await host.call(swarmAdd, { mission: missionId, key: "w-a", name: "writer-a", brief: "Implement API" });
      await host.call(swarmAdd, { mission: missionId, key: "w-b", name: "writer-b", brief: "Implement UI" });
      await host.call(swarmPlanPatch, {
        mission: missionId,
        key: "p-coord",
        baseRev: 0,
        reason: "Attribution graph",
        ops: [
          { op: "phase", id: "build", ordinal: 0, title: "Build" },
          { op: "thread", id: "t-build", phase: "build", ordinal: 0, title: "Core", goal: "Build core" },
          { op: "addNode", id: "n-api", thread: "t-build", title: "API", estimate: 5, owner: "writer-a" },
          { op: "addNode", id: "n-ui", thread: "t-build", title: "UI", estimate: 3, owner: "writer-b" },
          { op: "addNode", id: "n-integrate", thread: "t-build", title: "Integrate", estimate: 2, owner: "coordinator" },
        ],
      });
      const db = host.db as unknown as PluginDb;
      db.client
        .update(swarmNodesTable)
        .set({ state: "running" })
        .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, "n-api")))
        .run();
      db.client
        .update(swarmNodesTable)
        .set({ state: "running" })
        .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, "n-integrate")))
        .run();
      db.client
        .update(swarmMembersTable)
        .set({ state: "working" })
        .where(and(eq(swarmMembersTable.m, missionId), inArray(swarmMembersTable.name, ["writer-a", "writer-b", "coordinator"])))
        .run();
      db.client
        .insert(swarmSegmentsTable)
        .values([
          {
            m: missionId,
            id: "seg-a-coord",
            node: "__coord:writer-a",
            op: "op-a-coord",
            attempt: 1,
            member: "writer-a",
            gen: 1,
            predecessors: JSON.stringify([]),
            started: START,
            ended: null,
            rounds: 12,
            calls: 60,
            turns: 4,
            coverage: "exact",
          },
          {
            m: missionId,
            id: "seg-a-api",
            node: "n-api",
            op: "op-a-api",
            attempt: 1,
            member: "writer-a",
            gen: 1,
            predecessors: JSON.stringify(["seg-a-coord"]),
            started: START + 100,
            ended: null,
            rounds: 3,
            calls: 9,
            turns: 1,
            coverage: "exact",
          },
          {
            m: missionId,
            id: "seg-b-coord",
            node: "__coord:writer-b",
            op: "op-b-coord",
            attempt: 1,
            member: "writer-b",
            gen: 1,
            predecessors: JSON.stringify([]),
            started: START,
            ended: null,
            rounds: 4,
            calls: 20,
            turns: 2,
            coverage: "exact",
          },
          {
            m: missionId,
            id: "seg-coord",
            node: "__coord:coordinator",
            op: "op-coord",
            attempt: 1,
            member: "coordinator",
            gen: 1,
            predecessors: JSON.stringify([]),
            started: START,
            ended: null,
            rounds: 20,
            calls: 100,
            turns: 6,
            coverage: "exact",
          },
        ])
        .run();
      db.client
        .insert(swarmFactsTable)
        .values([
          {
            m: missionId,
            op: "op-a-coord",
            attempt: 1,
            kind: "tool-call",
            sourceKey: "call-coord-1",
            segment: "seg-a-coord",
            payload: JSON.stringify({ tool: "read_file", status: "done", started: START + 10, ended: START + 20 }),
          },
          {
            m: missionId,
            op: "op-a-api",
            attempt: 1,
            kind: "tool-call",
            sourceKey: "call-api-1",
            segment: "seg-a-api",
            payload: JSON.stringify({ tool: "edit_file", status: "done", started: START + 110, ended: START + 120 }),
          },
        ])
        .run();

      const surface = createSwarmSurface({ db, now: () => clock.now() });
      const ownerAuth = makeReadContext({ isOwner: true, audience: "owner" });
      const missionsSlice = surface.slices.find((s) => s.id === "swarm.missions")!;
      const snapshotAt = async (seq: number) => {
        const snap = await surface.missionsSource.snapshot("default", { seq, at: clock.now() });
        const row = snap.rows.find((r) => r.mission === missionId)!;
        return {
          row,
          item: missionsSlice.project(
            surface.missionsSource.visible(ownerAuth, row)!,
            makeSliceContext(ownerAuth, clock.now()),
          )!,
        };
      };

      const first = await snapshotAt(30);
      expect(first.item.badge).toBe("Replay extensions");
      expect(first.item.badge!.length).toBeLessThanOrEqual(18);
      expect(first.item.badge!.startsWith("Implement")).toBe(false);
      const firstChildren = first.item.progress!.tree[0]!.children!;
      const apiNode = firstChildren.find((n) => n.id === "n-api")!;
      const uiNode = firstChildren.find((n) => n.id === "n-ui")!;
      const integrateNode = firstChildren.find((n) => n.id === "n-integrate")!;
      expect(apiNode.state).toBe("active");
      expect(apiNode.rounds).toBe(15); // 3 direct + 12 pre-binding
      expect(apiNode.toolCalls).toBe(69); // 9 direct + 60 pre-binding
      expect(uiNode.state).toBe("active");
      expect(uiNode.rounds).toBe(4);
      expect(uiNode.toolCalls).toBe(20);
      expect(integrateNode.state).toBe("active");
      expect(integrateNode.rounds).toBe(20);
      expect(integrateNode.toolCalls).toBe(100);
      expect(first.item.progress!.toolCalls).toBe(189); // 69 + 20 + 100, no double count

      // CPM/metrics stay scoped to directly node-bound work: only seg-a-api contributes (3 rounds).
      const metrics = computeMetricsSnapshot(db, missionId, clock.now());
      expect(metrics.totalWork).toBe(3);
      expect(metrics.criticalSteps).toBe(3);
      expect(metrics.overheadWork).toBe(20); // coordinator ceiling only; worker pre-binding rounds are not off-plan
      expect(first.item.progress!.totalWork).toBe(3);
      expect(first.item.progress!.criticalSteps).toBe(3);

      // Moving the pre-binding segment through __unassigned keeps node and mission totals monotonic.
      db.client
        .update(swarmSegmentsTable)
        .set({ node: "__unassigned" })
        .where(and(eq(swarmSegmentsTable.m, missionId), eq(swarmSegmentsTable.id, "seg-a-coord")))
        .run();
      const unassigned = await snapshotAt(31);
      const unassignedApi = unassigned.item.progress!.tree[0]!.children!.find((n) => n.id === "n-api")!;
      expect(unassignedApi.rounds).toBe(15);
      expect(unassignedApi.toolCalls).toBe(69);
      expect(unassigned.item.progress!.toolCalls).toBe(189);

      // Once the segment is directly bound to n-api, direct attribution takes over without double counting.
      db.client
        .update(swarmSegmentsTable)
        .set({ node: "n-api" })
        .where(and(eq(swarmSegmentsTable.m, missionId), eq(swarmSegmentsTable.id, "seg-a-coord")))
        .run();
      const direct = await snapshotAt(32);
      const directApi = direct.item.progress!.tree[0]!.children!.find((n) => n.id === "n-api")!;
      expect(directApi.rounds).toBe(15);
      expect(directApi.toolCalls).toBe(69);
      expect(direct.item.progress!.toolCalls).toBe(189);
      expect(direct.item.progress!.totalWork).toBe(15);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("surface floors credited rounds once across rejection/fix transfer, excludes ready coordinator overhead, and cleans short badges", async () => {
    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "credit-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const missionId = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_credit", rev: 1 },
          profile: "standard",
          goal: { title: "Fix it." },
          key: "launch-credit",
        })
      ).mission;
      const cleanMission = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_clean", rev: 1 },
          profile: "standard",
          goal: { title: "Clean up" },
          key: "launch-clean",
        })
      ).mission;
      await host.call(swarmAdd, { mission: missionId, key: "c-w", name: "writer-a", brief: "Core work" });
      await host.call(swarmPlanPatch, {
        mission: missionId,
        key: "p-credit",
        baseRev: 0,
        reason: "Credit graph",
        ops: [
          { op: "phase", id: "build", ordinal: 0, title: "Build" },
          { op: "thread", id: "t-build", phase: "build", ordinal: 0, title: "Core", goal: "Build core" },
          { op: "addNode", id: "n-core", thread: "t-build", title: "Core", estimate: 2, owner: "writer-a" },
          { op: "addNode", id: "n-ready", thread: "t-build", title: "Ready ops", estimate: 1, owner: "coordinator" },
        ],
      });
      const db = host.db as unknown as PluginDb;
      db.client
        .update(swarmNodesTable)
        .set({ state: "running" })
        .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, "n-core")))
        .run();
      db.client
        .update(swarmMembersTable)
        .set({ state: "working" })
        .where(and(eq(swarmMembersTable.m, missionId), inArray(swarmMembersTable.name, ["writer-a", "coordinator"])))
        .run();
      db.client
        .insert(swarmSegmentsTable)
        .values([
          {
            m: missionId,
            id: "seg-credit",
            node: "__coord:writer-a",
            op: "op-credit",
            attempt: 1,
            member: "writer-a",
            gen: 1,
            predecessors: JSON.stringify([]),
            started: START,
            ended: null,
            rounds: 2,
            calls: 4,
            turns: 1,
            coverage: "exact",
          },
          {
            m: missionId,
            id: "seg-coord-ready",
            node: "__coord:coordinator",
            op: "op-coord-ready",
            attempt: 1,
            member: "coordinator",
            gen: 1,
            predecessors: JSON.stringify([]),
            started: START,
            ended: null,
            rounds: 5,
            calls: 10,
            turns: 2,
            coverage: "exact",
          },
        ])
        .run();

      // Rejection credits n-core with the same 2 rounds the host measured pre-binding.
      await host.call(swarmWorkReport, {
        mission: missionId,
        key: "reject-core",
        node: "n-core",
        state: "rejected",
        creditedRounds: 2,
        note: "Needs follow-up",
      });
      const allNodes = db.client
        .select()
        .from(swarmNodesTable)
        .where(eq(swarmNodesTable.m, missionId))
        .all();
      const fixId = allNodes.find((n) => n.id.startsWith("n-core-fix-"))!.id;

      const surface = createSwarmSurface({ db, now: () => clock.now() });
      const ownerAuth = makeReadContext({ isOwner: true, audience: "owner" });
      const missionsSlice = surface.slices.find((s) => s.id === "swarm.missions")!;
      const flatten = (nodes: readonly ProgressNode[]): ProgressNode[] =>
        nodes.flatMap((node) => [node, ...(node.children === undefined ? [] : flatten(node.children))]);
      const snapshotAt = async (seq: number) => {
        const snap = await surface.missionsSource.snapshot("default", { seq, at: clock.now() });
        const itemFor = (id: string) => {
          const row = snap.rows.find((r) => r.mission === id)!;
          return missionsSlice.project(
            surface.missionsSource.visible(ownerAuth, row)!,
            makeSliceContext(ownerAuth, clock.now()),
          )!;
        };
        return { item: itemFor(missionId), clean: itemFor(cleanMission) };
      };

      const rejected = await snapshotAt(40);
      expect(rejected.item.badge).toBe("Fix it");
      expect(rejected.clean.badge).toBe("Clean up");
      const rejectedNodes = flatten(rejected.item.progress!.tree);
      const rejectedCore = rejectedNodes.find((n) => n.id === "n-core")!;
      const rejectedFix = rejectedNodes.find((n) => n.id === fixId)!;
      const readyCoord = rejectedNodes.find((n) => n.id === "n-ready")!;
      expect(rejectedCore.rounds).toBe(2); // credited floor, not measured + credited (4)
      expect(rejectedFix.rounds).toBeUndefined(); // pre-rejection work is not double-counted onto fix
      expect(rejectedFix.toolCalls).toBe(4);
      expect(readyCoord.rounds).toBeUndefined(); // coordinator overhead does not attach to a merely ready node
      expect(readyCoord.toolCalls).toBeUndefined();
      expect(readyCoord.state).toBe("waiting");
      expect(computeMetricsSnapshot(db, missionId, clock.now()).overheadWork).toBe(5);

      // Coordinator work attaches only once its owned node is actually active.
      db.client
        .update(swarmNodesTable)
        .set({ state: "running" })
        .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, "n-ready")))
        .run();
      const activeCoord = await snapshotAt(41);
      const activeReady = flatten(activeCoord.item.progress!.tree).find((n) => n.id === "n-ready")!;
      expect(activeReady.state).toBe("active");
      expect(activeReady.rounds).toBe(5);
      expect(activeReady.toolCalls).toBe(10);

      // New pre-binding fix rounds transfer to the fix node, net of the already-credited rejection work.
      db.client
        .insert(swarmSegmentsTable)
        .values({
          m: missionId,
          id: "seg-fix",
          node: "__coord:writer-a",
          op: "op-fix",
          attempt: 1,
          member: "writer-a",
          gen: 1,
          predecessors: JSON.stringify([]),
          started: START + 100,
          ended: null,
          rounds: 3,
          calls: 6,
          turns: 1,
          coverage: "exact",
        })
        .run();
      const fixFallback = await snapshotAt(42);
      const fixFallbackNodes = flatten(fixFallback.item.progress!.tree);
      expect(fixFallbackNodes.find((n) => n.id === "n-core")!.rounds).toBe(2);
      expect(fixFallbackNodes.find((n) => n.id === fixId)!.rounds).toBe(3);
      expect(fixFallbackNodes.find((n) => n.id === fixId)!.toolCalls).toBe(10);

      // Direct binding takes over cleanly without counting the remaining pre-binding segment twice.
      db.client
        .update(swarmSegmentsTable)
        .set({ node: fixId })
        .where(and(eq(swarmSegmentsTable.m, missionId), eq(swarmSegmentsTable.id, "seg-fix")))
        .run();
      const fixDirect = await snapshotAt(43);
      const fixDirectNodes = flatten(fixDirect.item.progress!.tree);
      expect(fixDirectNodes.find((n) => n.id === "n-core")!.rounds).toBe(2);
      expect(fixDirectNodes.find((n) => n.id === fixId)!.rounds).toBe(3);
      expect(fixDirectNodes.find((n) => n.id === fixId)!.toolCalls).toBe(10);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("surface ranks primary open lanes running > claimed > ready > blocked > submitted > draft with explicit binding and stable ties", async () => {
    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "rank-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const missionId = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_rank", rev: 1 },
          profile: "standard",
          goal: { title: "Rank primary lanes" },
          key: "launch-rank",
        })
      ).mission;
      await host.call(swarmAdd, { mission: missionId, key: "rank-w", name: "writer-a", brief: "Ranked work" });
      await host.call(swarmPlanPatch, {
        mission: missionId,
        key: "p-rank",
        baseRev: 0,
        reason: "Rank graph",
        ops: [
          { op: "phase", id: "build", ordinal: 0, title: "Build" },
          { op: "thread", id: "t-build", phase: "build", ordinal: 0, title: "Core", goal: "Build core" },
          { op: "addNode", id: "n-blocked", thread: "t-build", title: "Blocked", estimate: 1, owner: "writer-a" },
          { op: "addNode", id: "n-submitted", thread: "t-build", title: "Submitted", estimate: 1, owner: "writer-a" },
          { op: "addNode", id: "n-running", thread: "t-build", title: "Running", estimate: 1, owner: "writer-a" },
          { op: "addNode", id: "n-claimed", thread: "t-build", title: "Claimed", estimate: 1, owner: "writer-a" },
          { op: "addNode", id: "n-draft", thread: "t-build", title: "Draft", estimate: 1, owner: "writer-a" },
          { op: "addNode", id: "n-ready", thread: "t-build", title: "Ready", estimate: 1, owner: "writer-a" },
        ],
      });
      const db = host.db as unknown as PluginDb;
      const nodeState = (id: string, state: string) => {
        db.client
          .update(swarmNodesTable)
          .set({ state })
          .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, id)))
          .run();
      };
      nodeState("n-blocked", "blocked");
      nodeState("n-submitted", "submitted");
      nodeState("n-running", "running");
      nodeState("n-claimed", "claimed");
      nodeState("n-draft", "draft");
      db.client
        .update(swarmMembersTable)
        .set({ state: "working" })
        .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "writer-a")))
        .run();
      db.client
        .insert(swarmSegmentsTable)
        .values({
          m: missionId,
          id: "seg-rank",
          node: "__coord:writer-a",
          op: "op-rank",
          attempt: 1,
          member: "writer-a",
          gen: 1,
          predecessors: JSON.stringify([]),
          started: START,
          ended: null,
          rounds: 9,
          calls: 18,
          turns: 3,
          coverage: "exact",
        })
        .run();

      const surface = createSwarmSurface({ db, now: () => clock.now() });
      const ownerAuth = makeReadContext({ isOwner: true, audience: "owner" });
      const missionsSlice = surface.slices.find((s) => s.id === "swarm.missions")!;
      const flatten = (nodes: readonly ProgressNode[]): ProgressNode[] =>
        nodes.flatMap((node) => [node, ...(node.children === undefined ? [] : flatten(node.children))]);
      const snapshotAt = async (seq: number) => {
        const snap = await surface.missionsSource.snapshot("default", { seq, at: clock.now() });
        const row = snap.rows.find((r) => r.mission === missionId)!;
        const item = missionsSlice.project(
          surface.missionsSource.visible(ownerAuth, row)!,
          makeSliceContext(ownerAuth, clock.now()),
        )!;
        const nodes = flatten(item.progress!.tree);
        return {
          item,
          node: (id: string) => nodes.find((n) => n.id === id)!,
          credited: nodes
            .filter((n) => n.owner === "writer-a" && n.toolCalls !== undefined)
            .map((n) => n.id),
        };
      };

      const initial = await snapshotAt(50);
      expect(initial.node("n-running").state).toBe("active");
      expect(initial.node("n-running").rounds).toBe(9);
      expect(initial.node("n-running").toolCalls).toBe(18);
      expect(initial.credited).toEqual(["n-running"]);
      expect(initial.node("n-claimed").toolCalls).toBeUndefined();
      expect(initial.node("n-ready").toolCalls).toBeUndefined();
      expect(initial.node("n-blocked").toolCalls).toBeUndefined();
      expect(initial.node("n-submitted").toolCalls).toBeUndefined();
      expect(initial.node("n-draft").toolCalls).toBeUndefined();

      nodeState("n-running", "accepted");
      const claimed = await snapshotAt(51);
      expect(claimed.node("n-claimed").toolCalls).toBe(18);
      expect(claimed.credited).toEqual(["n-claimed"]);

      nodeState("n-claimed", "accepted");
      const ready = await snapshotAt(52);
      expect(ready.node("n-ready").state).toBe("active");
      expect(ready.node("n-ready").rounds).toBe(9);
      expect(ready.node("n-ready").toolCalls).toBe(18);
      expect(ready.credited).toEqual(["n-ready"]);

      nodeState("n-ready", "accepted");
      const blocked = await snapshotAt(53);
      expect(blocked.node("n-blocked").toolCalls).toBe(18);
      expect(blocked.credited).toEqual(["n-blocked"]);

      nodeState("n-blocked", "accepted");
      const submitted = await snapshotAt(54);
      expect(submitted.node("n-submitted").toolCalls).toBe(18);
      expect(submitted.credited).toEqual(["n-submitted"]);

      nodeState("n-submitted", "accepted");
      const draft = await snapshotAt(55);
      expect(draft.node("n-draft").toolCalls).toBe(18);
      expect(draft.credited).toEqual(["n-draft"]);

      // A valid explicit currentNodeId binding wins even against a higher-ranked open lane.
      nodeState("n-running", "running");
      nodeState("n-blocked", "ready");
      db.client
        .update(swarmMembersTable)
        .set({ policy: JSON.stringify({ currentNodeId: "n-blocked" }) })
        .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "writer-a")))
        .run();
      const explicit = await snapshotAt(56);
      expect(explicit.node("n-blocked").state).toBe("active");
      expect(explicit.node("n-blocked").toolCalls).toBe(18);
      expect(explicit.credited).toEqual(["n-blocked"]);

      // An unknown binding is ignored and ranking takes over again.
      db.client
        .update(swarmMembersTable)
        .set({ policy: JSON.stringify({ currentNodeId: "n-missing" }) })
        .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "writer-a")))
        .run();
      const fallbackRank = await snapshotAt(57);
      expect(fallbackRank.node("n-running").toolCalls).toBe(18);
      expect(fallbackRank.credited).toEqual(["n-running"]);

      // Equal ranks stay stable in metrics lane order.
      nodeState("n-running", "accepted");
      nodeState("n-draft", "ready");
      const lanes = computeMetricsSnapshot(db, missionId, clock.now()).lanes;
      const readyIds = lanes
        .filter((l) => l.member === "writer-a" && (l.nodeId === "n-blocked" || l.nodeId === "n-draft"))
        .map((l) => l.nodeId);
      expect(readyIds).toHaveLength(2);
      const tie = await snapshotAt(58);
      expect(tie.node(readyIds[0]!).toolCalls).toBe(18);
      expect(tie.node(readyIds[1]!).toolCalls).toBeUndefined();
      expect(tie.credited).toEqual([readyIds[0]!]);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
