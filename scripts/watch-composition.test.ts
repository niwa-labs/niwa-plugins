// Composition over the real sessions, watch and triage plugins: no fixture plugin declares the
// records the host reads, and each module is the package root entry it ships.

import { expect, test } from "bun:test";

import { actionName } from "@niwa-labs/niwa/core";
import {
  SessionActivity,
  SessionRefSchema,
  SessionReverseAsked,
  SessionStarted,
  SessionTurnStarted,
} from "@niwa-labs/niwa/sessions/records";
import { baseStack, createNiwa, eventually, openBoxes, tempHome, testClock } from "@niwa-labs/niwa/testing";
import type { TestClock } from "@niwa-labs/niwa/testing";

import { triage } from "../packages/triage/src/index.ts";
import { WatchStuck, sessionSubject, watch, watchGet } from "../packages/watch/src/index.ts";

const MINUTE = 60_000;
const START = 1_000_000;
const HARNESS = "fake-harness";

interface TriageList {
  readonly reports: Array<{ readonly subject: string; readonly trigger: string; readonly tier: string; readonly verdict: { readonly category: string } }>;
}

interface Rig {
  readonly niwa: ReturnType<typeof createNiwa>;
  readonly clock: TestClock;
  readonly home: string;
}

async function withComposition(run: (rig: Rig) => Promise<void>): Promise<void> {
  const home = await tempHome();
  const clock = testClock(START);
  const niwa = createNiwa({ home: home.path, clock });
  const stack = baseStack({ sandbox: openBoxes() });
  try {
    niwa.use(...stack.plugins, watch({ silentAfter: 5 * MINUTE, tick: 10_000 }), triage({ auto: true }));
    await niwa.serve();
    await run({ niwa, clock, home: home.path });
    expect(clock.failures()).toEqual([]);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
}

const watchFlags = async (niwa: Rig["niwa"]) =>
  (await niwa.records.read()).filter((row) => row.type === "watch.stuck" || row.type === "watch.recovered");

const refOf = (text: string) => SessionRefSchema.parse(text);

test("real sessions, watch and triage follow a session started by the sessions plugin", async () => {
  await withComposition(async ({ niwa, home }) => {
    const started = (await niwa.call(actionName("session.start"), {
      harness: HARNESS,
      prompt: "",
      cwd: home,
    })) as { ref: string };
    const [harness, ...native] = started.ref.split(" ");
    const subject = sessionSubject(harness!, native.join(" "));
    const reading = await niwa.call(watchGet, { subject });
    expect(reading).toMatchObject({ subject, state: "idle" });
    expect(await watchFlags(niwa)).toEqual([]);
  });
});

test("real sessions, watch and triage flag and triage a silent session end to end", async () => {
  await withComposition(async ({ niwa, clock }) => {
    const ref = `${HARNESS} s-1`;
    const me = sessionSubject(HARNESS, "s-1");
    await niwa.emit(SessionStarted, { session: refOf(ref), id: "s-aaaaaa" as never });
    await niwa.emit(SessionTurnStarted, { session: refOf(ref), turn: 1 });
    await clock.advance(6 * MINUTE);

    const flags = await watchFlags(niwa);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ type: "watch.stuck", data: { subject: me, kind: "silent", since: START + 5 * MINUTE, last: START } });
    expect(await niwa.call(watchGet, { subject: me })).toMatchObject({ state: "stuck", kind: "silent" });

    await eventually(async () => ((await niwa.call(actionName("triage.list"), {})) as TriageList).reports.length === 1);
    const listed = (await niwa.call(actionName("triage.list"), {})) as TriageList;
    expect(listed.reports[0]).toMatchObject({
      subject: me,
      trigger: "watch.stuck",
      tier: "deterministic",
      verdict: { category: "silent-stall" },
    });
  });
});

test("real sessions records bubble a child session's stall to its parent through watch and triage", async () => {
  await withComposition(async ({ niwa, clock }) => {
    const parentRef = `${HARNESS} parent`;
    const childRef = `${HARNESS} child`;
    const parent = sessionSubject(HARNESS, "parent");
    const child = sessionSubject(HARNESS, "child");
    await niwa.emit(SessionStarted, { session: refOf(parentRef), id: "s-bbbbbb" as never, stuckAfter: 60 * MINUTE });
    await niwa.emit(SessionTurnStarted, { session: refOf(parentRef), turn: 1 });
    await niwa.emit(SessionStarted, { session: refOf(childRef), id: "s-cccccc" as never, parentSession: refOf(parentRef) });
    await niwa.emit(SessionTurnStarted, { session: refOf(childRef), turn: 1 });
    await clock.advance(6 * MINUTE);

    const flags = await watchFlags(niwa);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ type: "watch.stuck", data: { subject: parent, kind: "silent", since: START + 5 * MINUTE, last: START } });
    expect(await niwa.call(watchGet, { subject: child })).toMatchObject({ state: "working" });
    expect((await niwa.call(watchGet, { subject: child })).kind).toBeUndefined();
    expect(await niwa.call(watchGet, { subject: parent })).toMatchObject({ state: "stuck", kind: "silent" });

    await eventually(async () => ((await niwa.call(actionName("triage.list"), {})) as TriageList).reports.length === 1);
    const listed = (await niwa.call(actionName("triage.list"), {})) as TriageList;
    expect(listed.reports[0]).toMatchObject({ subject: parent, trigger: "watch.stuck", verdict: { category: "silent-stall" } });

    await niwa.emit(SessionActivity, { session: refOf(childRef), tool: "Bash" });
    await clock.advance(MINUTE);
    expect(await watchFlags(niwa)).toContainEqual(expect.objectContaining({ type: "watch.recovered", data: { subject: parent, kind: "silent", since: START + 5 * MINUTE } }));
    expect(await niwa.call(watchGet, { subject: parent })).toMatchObject({ state: "working" });
  });
});

test("real sessions activity without a signature keeps a session working and never loops it", async () => {
  await withComposition(async ({ niwa }) => {
    const ref = `${HARNESS} s-2`;
    const me = sessionSubject(HARNESS, "s-2");
    await niwa.emit(SessionStarted, { session: refOf(ref), id: "s-dddddd" as never });
    await niwa.emit(SessionTurnStarted, { session: refOf(ref), turn: 1 });
    for (let n = 1; n <= 25; n += 1) await niwa.emit(SessionActivity, { session: refOf(ref), tool: "Bash" });
    expect(await niwa.call(watchGet, { subject: me })).toMatchObject({ state: "working", last: START });
    expect((await niwa.call(watchGet, { subject: me })).kind).toBeUndefined();
  });
});

test("real sessions records with a granted reverse question leave the session working, not waiting for a person", async () => {
  await withComposition(async ({ niwa, clock }) => {
    const ref = `${HARNESS} s-3`;
    const me = sessionSubject(HARNESS, "s-3");
    const question = {
      kind: "permission" as const,
      title: "Run tool",
      options: [{ id: "allow" as never, label: "Allow once", flavor: "allow_once" as const }],
      subject: { tool: "Bash", kind: "execute", target: "ls" },
    };
    await niwa.emit(SessionStarted, { session: refOf(ref), id: "s-eeeeee" as never });
    await niwa.emit(SessionTurnStarted, { session: refOf(ref), turn: 1 });
    await niwa.emit(SessionReverseAsked, {
      id: "rev-grant" as never,
      session: refOf(ref),
      route: "grant",
      starter: { kind: "owner" },
      question,
      raw: { method: "permission", params: {} },
    });
    await niwa.emit(SessionReverseAsked, {
      id: "rev-remembered" as never,
      session: refOf(ref),
      route: "remembered",
      starter: { kind: "owner" },
      question,
      raw: { method: "permission", params: {} },
    });
    expect(await niwa.call(watchGet, { subject: me })).toMatchObject({ state: "working", last: START });
    await clock.advance(MINUTE);
    expect(await niwa.call(watchGet, { subject: me })).toMatchObject({ state: "working" });
  });
});

test("the composition uses the watch record contract triage subscribes to", () => {
  expect(String(WatchStuck.name)).toBe("watch.stuck");
});
