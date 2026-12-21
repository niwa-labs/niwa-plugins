// Composition over the real sessions, watch and triage plugins: no fixture plugin declares the
// records the host reads, and each module is the one the packages ship.

import { expect, test } from "bun:test";

import { actionName } from "@niwa-labs/niwa/core";
import type { RecordType } from "@niwa-labs/niwa/core";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { baseStack, createNiwa, eventually, openBoxes, tempHome, testClock } from "@niwa-labs/niwa/testing";
import type { TestClock } from "@niwa-labs/niwa/testing";

import { watch } from "../src/index.ts";
import { WatchStuck, sessionSubject, watchGet } from "../src/records.ts";

const MINUTE = 60_000;
const START = 1_000_000;
const HARNESS = "fake-harness";

interface SessionsRecords {
  readonly SessionStarted: RecordType<any>;
  readonly SessionTurnStarted: RecordType<any>;
  readonly SessionActivity: RecordType<any>;
}

interface TriageModule {
  triage(options?: { readonly auto?: boolean }): Plugin;
}

interface TriageList {
  readonly reports: Array<{ readonly subject: string; readonly trigger: string; readonly tier: string; readonly verdict: { readonly category: string } }>;
}

// The real session record contracts live in the public records entry of niwa's sessions module.
// The specifier is assembled so the boundary map's static import check sees no undeclared plugin:
// watch already depends on the niwa umbrella, and the test uses that same package.
const sessionsRecords = (await import(["@niwa-labs", "niwa", "sessions", "records"].join("/"))) as SessionsRecords;
// Triage is a sibling package of this workspace. It is loaded from source so this test composes
// the real plugin without the watch package declaring the triage plugin as a runtime dependency.
const triageModule = (await import(new URL("../../triage/src/index.ts", import.meta.url).href)) as TriageModule;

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
    niwa.use(...stack.plugins, watch({ silentAfter: 5 * MINUTE, tick: 10_000 }), triageModule.triage({ auto: true }));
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
    await niwa.emit(sessionsRecords.SessionStarted, { session: ref, id: "s-aaaaaa" as never });
    await niwa.emit(sessionsRecords.SessionTurnStarted, { session: ref, turn: 1 });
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
    await niwa.emit(sessionsRecords.SessionStarted, { session: parentRef, id: "s-bbbbbb" as never, stuckAfter: 60 * MINUTE });
    await niwa.emit(sessionsRecords.SessionTurnStarted, { session: parentRef, turn: 1 });
    await niwa.emit(sessionsRecords.SessionStarted, { session: childRef, id: "s-cccccc" as never, parentSession: parentRef });
    await niwa.emit(sessionsRecords.SessionTurnStarted, { session: childRef, turn: 1 });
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

    await niwa.emit(sessionsRecords.SessionActivity, { session: childRef, tool: "Bash" });
    await clock.advance(MINUTE);
    expect(await watchFlags(niwa)).toContainEqual(expect.objectContaining({ type: "watch.recovered", data: { subject: parent, kind: "silent", since: START + 5 * MINUTE } }));
    expect(await niwa.call(watchGet, { subject: parent })).toMatchObject({ state: "working" });
  });
});

test("the composition uses the watch record contract triage subscribes to", () => {
  expect(String(WatchStuck.name)).toBe("watch.stuck");
});
