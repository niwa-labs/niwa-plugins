import { describe, expect, test } from "bun:test";

import { principalOf, recordId, recordTypeName, resolveQuery, selectsType, seq, streamId, timestamp } from "@niwa-labs/niwa/core";
import type { Caller, StoredRecord } from "@niwa-labs/niwa/core";

import { DEFAULT_SETTINGS, Model, SOURCES, transitions } from "../src/readings.ts";
import type { OpenFlag, Settings, Transition } from "../src/readings.ts";
import { runSubject, sessionSubject } from "../src/records.ts";
import { Reading } from "../src/records.ts";

const MINUTE = 60_000;
const HOST: Caller = { kind: "host" };

let counter = 0;
function row(type: string, data: unknown, at: number, actor: Caller = HOST): StoredRecord {
  counter += 1;
  const id = recordId(`r${counter}`);
  return {
    id,
    seq: seq(counter),
    stream: streamId("test"),
    type: recordTypeName(type),
    schema: 1,
    data,
    actor,
    cause: null,
    root: id,
    at: timestamp(at),
  };
}

function runActor(runId: string): Caller {
  return { kind: "client", id: runId as never, principal: principalOf("run", runId) };
}

function modelOf(rows: StoredRecord[], floor = 0): Model {
  const model = new Model(floor);
  for (const one of rows) model.apply(one);
  return model;
}

function read(model: Model, subject: ReturnType<typeof sessionSubject>, now: number, settings: Settings = DEFAULT_SETTINGS): Reading | undefined {
  return model.readingOf(subject, now, settings);
}

const ME = "claude abc";
const me = sessionSubject("claude", "abc");

describe("sessions", () => {
  const turn = (at: number) => [row("session.started", { session: ME, id: "s-1" }, 0), row("session.turn-started", { session: ME, turn: 1 }, at)];

  test("a session in a turn is working until it has been quiet for too long, then stuck since that moment", () => {
    const model = modelOf(turn(0));
    expect(read(model, me, 9 * MINUTE)).toMatchObject({ state: "working", since: 0, last: 0 });
    expect(read(model, me, 10 * MINUTE)).toEqual({ subject: me, state: "stuck", kind: "silent", since: 10 * MINUTE, last: 0 });
  });

  test("a sign of life moves the end of the quiet", () => {
    const model = modelOf([...turn(0), row("session.activity", { session: ME, tool: "Bash" }, 6 * MINUTE)]);
    expect(read(model, me, 15 * MINUTE)).toMatchObject({ state: "working", last: 6 * MINUTE });
    expect(read(model, me, 16 * MINUTE)).toMatchObject({ state: "stuck", kind: "silent", since: 16 * MINUTE });
  });

  test("a session that says how long a turn may go quiet is held to that, not to the default", () => {
    const model = modelOf([row("session.started", { session: ME, id: "s-1", stuckAfter: 2 * MINUTE }, 0), row("session.turn-started", { session: ME, turn: 1 }, 0)]);
    expect(read(model, me, 2 * MINUTE)).toMatchObject({ state: "stuck", kind: "silent", since: 2 * MINUTE });
  });

  test("a session between turns is idle for as long as it likes", () => {
    const model = modelOf([...turn(0), row("session.turn-ended", { session: ME, turn: 1, how: "completed" }, MINUTE)]);
    expect(read(model, me, 5 * 60 * MINUTE)).toMatchObject({ state: "idle", since: MINUTE });
  });

  test("a turn that ended nobody knows how leaves the session unknown", () => {
    const model = modelOf([...turn(0), row("session.turn-ended", { session: ME, turn: 1, how: "unknown" }, MINUTE)]);
    expect(read(model, me, 2 * MINUTE)).toMatchObject({ state: "unknown", since: MINUTE });
    // The next turn makes it working again.
    model.apply(row("session.turn-started", { session: ME, turn: 2 }, 3 * MINUTE));
    expect(read(model, me, 4 * MINUTE)).toMatchObject({ state: "working", since: 3 * MINUTE });
  });

  const activity = (tool: string | undefined, sig: unknown, at: number) =>
    row("session.activity", { session: ME, ...(tool === undefined ? {} : { tool }), ...(sig === undefined ? {} : { sig }) }, at);

  test("the same call over and over with no progress is looping, since the first of them", () => {
    const rows = [...turn(0)];
    for (let n = 1; n <= 25; n += 1) rows.push(activity("Edit", "same", n * 1000));
    const model = modelOf(rows);
    expect(read(model, me, 26_000)).toEqual({ subject: me, state: "looping", kind: "looping", since: 1000, last: 25_000 });
    // Progress breaks the loop.
    model.apply(row("session.progress", { session: { harness: "claude", native: "abc" }, done: 1, total: 3 }, 27_000));
    expect(read(model, me, 28_000)?.state).toBe("working");
  });

  test("a different tool in between, or one fewer repeat, is not a loop", () => {
    const rows = [...turn(0)];
    for (let n = 1; n <= 24; n += 1) rows.push(activity("Edit", "same", n * 1000));
    expect(read(modelOf(rows), me, 25_000)?.state).toBe("working");
    rows.push(activity("Read", "same", 25_000), activity("Edit", "same", 26_000));
    expect(read(modelOf(rows), me, 27_000)?.state).toBe("working");
  });

  test("25 bash calls without a signature never loop, and neither do calls whose signatures vary", () => {
    const noSig = [...turn(0)];
    for (let n = 1; n <= 25; n += 1) noSig.push(activity("Bash", undefined, n * 1000));
    expect(read(modelOf(noSig), me, 26_000)).toMatchObject({ state: "working", last: 25_000 });

    const varying = [...turn(0)];
    for (let n = 1; n <= 25; n += 1) varying.push(activity("Bash", `call-${n}`, n * 1000));
    expect(read(modelOf(varying), me, 26_000)).toMatchObject({ state: "working", last: 25_000 });
  });

  test("calls repeating with a period of one to five loop, and a period of six does not", () => {
    for (let period = 1; period <= 5; period += 1) {
      const rows = [...turn(0)];
      for (let n = 1; n <= 25; n += 1) rows.push(activity("Bash", `sig-${n % period}`, n * 1000));
      expect(read(modelOf(rows), me, 26_000), `period ${period}`).toEqual({
        subject: me,
        state: "looping",
        kind: "looping",
        since: 1000,
        last: 25_000,
      });
    }
    const six = [...turn(0)];
    for (let n = 1; n <= 25; n += 1) six.push(activity("Bash", `sig-${n % 6}`, n * 1000));
    expect(read(modelOf(six), me, 26_000)).toMatchObject({ state: "working", last: 25_000 });
  });

  test("a call without a signature breaks the cycle", () => {
    const rows = [...turn(0)];
    for (let n = 1; n <= 12; n += 1) rows.push(activity("Edit", "same", n * 1000));
    rows.push(activity("Edit", undefined, 13_000));
    for (let n = 14; n <= 25; n += 1) rows.push(activity("Edit", "same", n * 1000));
    expect(read(modelOf(rows), me, 26_000)).toMatchObject({ state: "working", last: 25_000 });

    // The same break ends a cycle already found.
    const found = [...turn(0)];
    for (let n = 1; n <= 25; n += 1) found.push(activity("Edit", "same", n * 1000));
    const model = modelOf(found);
    expect(read(model, me, 26_000)?.state).toBe("looping");
    model.apply(activity("Edit", undefined, 26_000));
    expect(read(model, me, 27_000)).toMatchObject({ state: "working", last: 26_000 });
  });

  test("activity that names no tool is a sign of life and not a repeated operation", () => {
    const rows = [...turn(0)];
    for (let n = 1; n <= 40; n += 1) rows.push(row("session.activity", { session: ME }, n * 1000));
    expect(read(modelOf(rows), me, 41_000)).toMatchObject({ state: "working", last: 40_000 });
    // Between calls of one tool it neither adds to the repeats nor breaks them.
    const calls = [...turn(0)];
    for (let n = 1; n <= 25; n += 1) calls.push(activity("Edit", "same", n * 2000), row("session.activity", { session: ME }, n * 2000 + 1000));
    expect(read(modelOf(calls), me, 60_000)).toMatchObject({ state: "looping", since: 2000 });
  });

  test("a head that moved for the session counts as progress and breaks a loop", () => {
    const rows = [...turn(0)];
    for (let n = 1; n <= 25; n += 1) rows.push(activity("Edit", "same", n * 1000));
    rows.push(row("git.head.moved", { session: ME, head: "abc123" }, 26_000));
    expect(read(modelOf(rows), me, 27_000)).toMatchObject({ state: "working", last: 26_000 });
  });

  test("an open question from the session means waiting for a person, not silence", () => {
    const asker = { kind: "session", harness: "claude", id: "abc" };
    const model = modelOf([...turn(0), row("request.created", { id: "req-1", to: { kind: "owner" }, from: asker }, MINUTE)]);
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("request.answered", { id: "req-1", answer: {} }, 31 * MINUTE));
    expect(read(model, me, 32 * MINUTE)).toMatchObject({ state: "working", last: 31 * MINUTE });
  });

  test("a question to another session is waiting for an event, not for a person", () => {
    const asker = { kind: "session", harness: "claude", id: "abc" };
    const model = modelOf([...turn(0), row("request.created", { id: "req-1", to: { kind: "session", harness: "codex", id: "x1" }, from: asker }, MINUTE)]);
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-event" });
    // A person's question beside it makes the session wait for the person.
    model.apply(row("request.created", { id: "req-2", to: { kind: "owner" }, from: asker }, 2 * MINUTE));
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("request.cancelled", { id: "req-2" }, 3 * MINUTE));
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-event" });
    model.apply(row("request.answered", { id: "req-1", answer: {} }, 4 * MINUTE));
    expect(read(model, me, 5 * MINUTE)).toMatchObject({ state: "working" });
  });

  test("a question puts the session in waiting-human from its own moment, and the answer ends it", () => {
    const asker = { kind: "session", harness: "claude", id: "abc" };
    const model = modelOf([...turn(0), row("request.created", { id: "req-1", to: { kind: "owner" }, from: asker }, MINUTE)]);
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-human", since: MINUTE });
    model.apply(row("request.answered", { id: "req-1", answer: {} }, 31 * MINUTE));
    expect(read(model, me, 32 * MINUTE)).toMatchObject({ state: "working", since: 31 * MINUTE });
  });

  test("a reverse question is waiting-human until every pending question is answered or cancelled", () => {
    const named = { harness: "claude", native: "abc" };
    const model = modelOf([...turn(0), row("session.reverse.asked", { id: "rev-1", session: named }, MINUTE)]);
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-human", since: MINUTE });
    model.apply(row("session.reverse.asked", { id: "rev-2", session: named }, 2 * MINUTE));
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-human", since: MINUTE });
    // Answering one leaves the other pending.
    model.apply(row("session.reverse.answered", { id: "rev-1", session: named, by: "starter" }, 3 * MINUTE));
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("session.reverse.answered", { id: "rev-2", session: named, by: "starter" }, 4 * MINUTE));
    expect(read(model, me, 5 * MINUTE)).toMatchObject({ state: "working", last: 4 * MINUTE });
    // A cancelled question ends the wait too.
    model.apply(row("session.reverse.asked", { id: "rev-3", session: named }, 6 * MINUTE));
    expect(read(model, me, 7 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("session.reverse.cancelled", { id: "rev-3", session: named }, 8 * MINUTE));
    expect(read(model, me, 9 * MINUTE)).toMatchObject({ state: "working" });
  });

  test("hyphenated reverse events wait for a person and release on answer or cancel", () => {
    const named = { harness: "claude", native: "abc" };
    const model = modelOf([...turn(0), row("session.reverse-asked", { id: "rev-1", session: named }, MINUTE)]);
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-human", since: MINUTE });
    model.apply(row("session.reverse-asked", { id: "rev-2", session: named }, 2 * MINUTE));
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("session.reverse-answered", { id: "rev-1", session: named, by: "starter" }, 3 * MINUTE));
    expect(read(model, me, 30 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("session.reverse-answered", { id: "rev-2", session: named, by: "starter" }, 4 * MINUTE));
    expect(read(model, me, 5 * MINUTE)).toMatchObject({ state: "working", last: 4 * MINUTE });
    model.apply(row("session.reverse-asked", { id: "rev-3", session: named }, 6 * MINUTE));
    expect(read(model, me, 7 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("session.reverse-cancelled", { id: "rev-3", session: named }, 8 * MINUTE));
    expect(read(model, me, 9 * MINUTE)).toMatchObject({ state: "working" });
    // Dotted and hyphenated names name the same question.
    model.apply(row("session.reverse.asked", { id: "rev-4", session: named }, 10 * MINUTE));
    expect(read(model, me, 11 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("session.reverse-answered", { id: "rev-4", session: named, by: "starter" }, 12 * MINUTE));
    expect(read(model, me, 13 * MINUTE)).toMatchObject({ state: "working" });
  });

  test("a reverse question settled by a grant or remembered answer does not wait for a person", () => {
    const named = { harness: "claude", native: "abc" };
    const model = modelOf([...turn(0), row("session.reverse.asked", { id: "rev-g", session: named, route: "grant" }, MINUTE)]);
    expect(read(model, me, 2 * MINUTE)).toMatchObject({ state: "working", last: MINUTE });
    model.apply(row("session.reverse.asked", { id: "rev-m", session: named, route: "remembered" }, 3 * MINUTE));
    expect(read(model, me, 4 * MINUTE)).toMatchObject({ state: "working", last: 3 * MINUTE });
    model.apply(row("session.reverse.asked", { id: "rev-s", session: named, route: "starter" }, 5 * MINUTE));
    expect(read(model, me, 6 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("session.reverse.answered", { id: "rev-s", session: named, by: "starter" }, 7 * MINUTE));
    expect(read(model, me, 8 * MINUTE)).toMatchObject({ state: "working", last: 7 * MINUTE });
  });

  test("a child session's stuck condition bubbles to its parent and is not alerted on its own", () => {
    const childRef = { harness: "claude", native: "child" };
    const child = sessionSubject("claude", "child");
    const parentRef = { harness: "claude", native: "abc" };
    const model = modelOf([
      ...turn(0),
      row("session.activity", { session: ME, tool: "Bash", sig: "still-here" }, 9 * MINUTE),
      row("session.started", { session: childRef, id: "s-child", parentSession: parentRef }, 0),
      row("session.turn-started", { session: childRef, turn: 1 }, 0),
    ]);
    expect(read(model, child, 11 * MINUTE)).toMatchObject({ state: "working" });
    expect(read(model, child, 11 * MINUTE)?.kind).toBeUndefined();
    expect(read(model, me, 11 * MINUTE)).toEqual({ subject: me, state: "stuck", kind: "silent", since: 10 * MINUTE, last: 0 });
    expect(transitions(model.flags(), model.readings(11 * MINUTE))).toEqual([
      { type: "stuck", data: { subject: me, since: 10 * MINUTE, last: 0, kind: "silent" } },
    ]);
    model.apply(row("watch.stuck", { subject: me, since: 10 * MINUTE, last: 0, kind: "silent" }, 10 * MINUTE));

    model.apply(row("session.activity", { session: childRef, tool: "Bash", sig: "awake" }, 12 * MINUTE));
    expect(read(model, me, 13 * MINUTE)).toMatchObject({ state: "working", last: 9 * MINUTE });
    expect(transitions(model.flags(), model.readings(13 * MINUTE))).toEqual([
      { type: "recovered", data: { subject: me, since: 10 * MINUTE, kind: "silent" } },
    ]);
  });

  test("a child recovering releases its parent when the parent's own silence is not the condition", () => {
    const childRef = { harness: "claude", native: "child" };
    const child = sessionSubject("claude", "child");
    const model = modelOf([
      row("session.started", { session: ME, id: "s-1", stuckAfter: 60 * MINUTE }, 0),
      row("session.turn-started", { session: ME, turn: 1 }, 0),
      row("session.started", { session: childRef, id: "s-child", parentSession: { harness: "claude", native: "abc" } }, 0),
      row("session.turn-started", { session: childRef, turn: 1 }, 0),
    ]);
    expect(read(model, me, 11 * MINUTE)).toEqual({ subject: me, state: "stuck", kind: "silent", since: 10 * MINUTE, last: 0 });
    model.apply(row("watch.stuck", { subject: me, since: 10 * MINUTE, last: 0, kind: "silent" }, 10 * MINUTE));
    model.apply(row("session.activity", { session: childRef, tool: "Bash", sig: "awake" }, 12 * MINUTE));
    expect(read(model, me, 13 * MINUTE)).toMatchObject({ state: "working" });
    expect(transitions(model.flags(), model.readings(13 * MINUTE))).toEqual([
      { type: "recovered", data: { subject: me, since: 10 * MINUTE, kind: "silent" } },
    ]);
  });

  test("a session started with a parent named as text is a child too", () => {
    const childRef = "claude kid";
    const child = sessionSubject("claude", "kid");
    const model = modelOf([
      ...turn(0),
      row("session.activity", { session: ME, tool: "Bash", sig: "still-here" }, 9 * MINUTE),
      row("session.started", { session: childRef, id: "s-kid", parentSession: ME }, 0),
      row("session.turn-started", { session: childRef, turn: 1 }, 0),
    ]);
    expect(read(model, child, 11 * MINUTE)?.kind).toBeUndefined();
    expect(read(model, me, 11 * MINUTE)).toMatchObject({ state: "stuck", kind: "silent" });
  });

  test("a child whose parent ended surfaces its own stall instead of being swallowed", () => {
    const parentRef = { harness: "claude", native: "abc" };
    const childRef = { harness: "claude", native: "child" };
    const child = sessionSubject("claude", "child");
    const model = modelOf([
      row("session.started", { session: ME, id: "s-1" }, 0),
      row("session.turn-started", { session: ME, turn: 1 }, 0),
      row("session.started", { session: childRef, id: "s-child", parentSession: parentRef }, 0),
      row("session.turn-started", { session: childRef, turn: 1 }, 0),
      row("session.ended", { session: ME }, MINUTE),
    ]);
    expect(read(model, me, 15 * MINUTE)).toBeUndefined();
    expect(read(model, child, 15 * MINUTE)).toEqual({ subject: child, state: "stuck", kind: "silent", since: 10 * MINUTE, last: 0 });
    expect(transitions(model.flags(), model.readings(15 * MINUTE))).toEqual([
      { type: "stuck", data: { subject: child, since: 10 * MINUTE, last: 0, kind: "silent" } },
    ]);
  });

  test("a child whose parent was never followed still alerts on its own stall", () => {
    const childRef = { harness: "claude", native: "child" };
    const child = sessionSubject("claude", "child");
    const model = modelOf([
      row("session.started", { session: childRef, id: "s-child", parentSession: { harness: "claude", native: "missing" } }, 0),
      row("session.turn-started", { session: childRef, turn: 1 }, 0),
    ]);
    expect(read(model, child, 11 * MINUTE)).toEqual({ subject: child, state: "stuck", kind: "silent", since: 10 * MINUTE, last: 0 });
  });

  test("a child bubbles its stall to the nearest live parent when an intermediate parent ends", () => {
    const grandRef = { harness: "claude", native: "grand" };
    const parentRef = { harness: "claude", native: "abc" };
    const childRef = { harness: "claude", native: "child" };
    const grand = sessionSubject("claude", "grand");
    const child = sessionSubject("claude", "child");
    const model = modelOf([
      row("session.started", { session: grandRef, id: "s-grand", stuckAfter: 60 * MINUTE }, 0),
      row("session.turn-started", { session: grandRef, turn: 1 }, 0),
      row("session.started", { session: ME, id: "s-parent", parentSession: grandRef }, 0),
      row("session.turn-started", { session: ME, turn: 1 }, 0),
      row("session.started", { session: childRef, id: "s-child", parentSession: parentRef }, 0),
      row("session.turn-started", { session: childRef, turn: 1 }, 0),
      row("session.ended", { session: ME }, MINUTE),
    ]);
    expect(read(model, child, 11 * MINUTE)).toMatchObject({ state: "working" });
    expect(read(model, child, 11 * MINUTE)?.kind).toBeUndefined();
    expect(read(model, grand, 11 * MINUTE)).toEqual({ subject: grand, state: "stuck", kind: "silent", since: 10 * MINUTE, last: 0 });
    expect(transitions(model.flags(), model.readings(11 * MINUTE)).map((one) => (one.type === "stuck" ? one.data.subject : undefined))).toEqual([grand]);
  });

  test("parent links are kept only while a live descendant still walks through them", () => {
    const grandRef = { harness: "claude", native: "grand" };
    const parentRef = { harness: "claude", native: "abc" };
    const childRef = { harness: "claude", native: "child" };
    const grand = sessionSubject("claude", "grand");
    const child = sessionSubject("claude", "child");
    const model = modelOf([
      row("session.started", { session: grandRef, id: "s-grand" }, 0),
      row("session.turn-started", { session: grandRef, turn: 1 }, 0),
      row("session.started", { session: ME, id: "s-parent", parentSession: grandRef }, 0),
      row("session.turn-started", { session: ME, turn: 1 }, 0),
      row("session.started", { session: childRef, id: "s-child", parentSession: parentRef }, 0),
      row("session.turn-started", { session: childRef, turn: 1 }, 0),
    ]);
    const links = (model as unknown as { parentLinks: ReadonlyMap<string, string> }).parentLinks;
    expect([...links.entries()]).toEqual([
      [me, grand],
      [child, me],
    ]);
    // The ended parent keeps its link only because the live child still bubbles through it.
    model.apply(row("session.ended", { session: ME }, MINUTE));
    expect([...links.entries()]).toEqual([
      [me, grand],
      [child, me],
    ]);
    // With no live descendant left, every ended link is released.
    model.apply(row("session.ended", { session: childRef }, 2 * MINUTE));
    expect(links.size).toBe(0);
  });

  test("a session of another harness is unknown when first seen, working with its progress, idle when it pauses", () => {
    const named = { harness: "codex", native: "x1" };
    const subject = sessionSubject("codex", "x1");
    const model = modelOf([row("history.session.seen", { session: named, harness: "codex" }, 0)]);
    expect(read(model, subject, MINUTE)).toMatchObject({ state: "unknown" });
    model.apply(row("session.progress", { session: named, done: 0, total: 2 }, 2 * MINUTE));
    expect(read(model, subject, 3 * MINUTE)).toMatchObject({ state: "working", since: 2 * MINUTE });
    model.apply(row("history.session.paused", { session: named, upto: "x", why: "idle" }, 4 * MINUTE));
    expect(read(model, subject, 99 * MINUTE)).toMatchObject({ state: "idle", since: 4 * MINUTE });
  });

  test("the history beginning to watch a session niwa runs does not make it unknown", () => {
    const model = modelOf([...turn(0), row("history.session.seen", { session: { harness: "claude", native: "abc" }, harness: "claude" }, 1000)]);
    expect(read(model, me, 2000)).toMatchObject({ state: "working", since: 0 });
  });

  test("an ended session is not followed, and a stray sign after the end does not bring it back", () => {
    const model = modelOf([...turn(0), row("session.ended", { session: ME }, MINUTE)]);
    expect(read(model, me, 2 * MINUTE)).toBeUndefined();
    model.apply(row("session.activity", { session: ME, tool: "Bash" }, 3 * MINUTE));
    expect(model.readings(4 * MINUTE)).toEqual([]);
    // A new turn is a reason.
    model.apply(row("session.turn-started", { session: ME, turn: 2 }, 5 * MINUTE));
    expect(read(model, me, 6 * MINUTE)?.state).toBe("working");
  });

  test("a session whose name cannot be a subject is passed over, not thrown at", () => {
    const rows = [
      row("session.started", { session: "claude", id: "s-1" }, 0),
      row("session.turn-started", { session: "claude ", turn: 1 }, 0),
      row("session.activity", { session: { harness: "cl aude", native: "x" } }, 0),
      row("session.progress", { session: { harness: "claude", native: "" }, done: 0, total: 1 }, 0),
      row("history.session.seen", { session: "  x", harness: "claude" }, 0),
      row("request.created", { id: "req-1", to: { kind: "owner" }, from: { kind: "session", harness: "a b", id: "c" } }, 0),
      ...turn(0),
    ];
    expect(() => modelOf(rows)).not.toThrow();
    expect(modelOf(rows).readings(MINUTE).map((one) => one.subject)).toEqual([me]);
  });

  test("a limit that is not a whole number of milliseconds is ignored, so a flag can always be dated", () => {
    const model = modelOf([row("session.started", { session: ME, id: "s-1", stuckAfter: 1500.5 }, 0), row("session.turn-started", { session: ME, turn: 1 }, 0)]);
    const reading = read(model, me, 20 * MINUTE);
    expect(reading).toMatchObject({ state: "stuck", kind: "silent", since: 10 * MINUTE });
    expect(Reading.safeParse(reading).success).toBe(true);
  });

  test("a record that cannot be read is passed over", () => {
    const model = modelOf([row("session.started", { nonsense: true }, 0), row("session.activity", 7, 0), ...turn(0)]);
    expect(model.readings(MINUTE).map((one) => one.subject)).toEqual([me]);
  });
});

describe("sessions the history also follows", () => {
  const named = { harness: "claude", native: "abc" };
  const managed = (at = 0) => [row("session.started", { session: ME, id: "s-1" }, 0), row("session.turn-started", { session: ME, turn: 1 }, at)];

  test("a pause of the transcript does not make a turn niwa runs idle: a hung turn goes on to be stuck", () => {
    const model = modelOf([...managed(), row("history.session.seen", { session: named, harness: "claude" }, 1000), row("history.session.paused", { session: named, upto: "x", why: "idle" }, MINUTE)]);
    expect(read(model, me, 5 * MINUTE)).toMatchObject({ state: "working", since: 0 });
    expect(read(model, me, 10 * MINUTE)).toMatchObject({ state: "stuck", kind: "silent", since: 10 * MINUTE });
  });

  test("a guessed end from the history does not end a session niwa runs; an exact one does", () => {
    const model = modelOf([...managed(), row("history.session.ended", { session: named, certainty: "guessed", why: "idle" }, MINUTE)]);
    expect(read(model, me, 2 * MINUTE)).toMatchObject({ state: "working" });
    model.apply(row("history.session.ended", { session: named, certainty: "exact", why: "session-ended" }, 3 * MINUTE));
    expect(read(model, me, 4 * MINUTE)).toBeUndefined();
  });

  test("a session only the history follows is not followed once it is unwatched, and its flag is closed", () => {
    const other = { harness: "codex", native: "x1" };
    const subject = sessionSubject("codex", "x1");
    const model = modelOf([
      row("history.session.seen", { session: other, harness: "codex" }, 0),
      row("session.progress", { session: other, done: 1, total: 3 }, MINUTE),
      row("watch.stuck", { subject, since: 11 * MINUTE, last: MINUTE, kind: "silent" }, 11 * MINUTE),
      row("history.session.unwatched", { session: other }, 12 * MINUTE),
    ]);
    expect(read(model, subject, 60 * MINUTE)).toBeUndefined();
    expect(transitions(model.flags(), model.readings(60 * MINUTE)).map((one) => one.type)).toEqual(["recovered"]);
    // A sign from it afterwards does not bring it back.
    model.apply(row("session.progress", { session: other, done: 2, total: 3 }, 13 * MINUTE));
    expect(model.readings(14 * MINUTE)).toEqual([]);
  });

  test("a session niwa runs is still watched by its own records after the history stops watching it", () => {
    const model = modelOf([...managed(), row("history.session.unwatched", { session: named }, MINUTE)]);
    expect(read(model, me, 2 * MINUTE)).toMatchObject({ state: "working" });
    expect(read(model, me, 10 * MINUTE)).toMatchObject({ state: "stuck", kind: "silent" });
  });
});

describe("runs", () => {
  const run = runSubject("run-1");
  const actor = runActor("run-1");
  const started = (at = 0) => [row("workflow.run.requested", { run: "run-1", file: "f.ts" }, at), row("workflow.run.started", { run: "run-1", file: "f.ts" }, at, actor)];
  const stepStarted = (
    key: string,
    input: unknown,
    at: number,
    action = "git.status",
    wait?: { kind: string; sources?: Array<{ kind: string }> },
  ) =>
    row("workflow.step.started", { run: "run-1", key, attempt: 1, action, input, inputHash: `h-${key}`, operationId: `op-${key}`, ...(wait === undefined ? {} : { wait }) }, at);
  const stepSettled = (key: string, at: number) =>
    row("workflow.step.settled", { run: "run-1", key, attempt: 1, settledSeq: 1, outcome: { status: "completed", value: null } }, at);

  test("a run asked for and not started is idle", () => {
    const model = modelOf([row("workflow.run.requested", { run: "run-1", file: "f.ts" }, 0)]);
    expect(model.readingOf(run, 99 * MINUTE)).toMatchObject({ state: "idle", since: 0 });
  });

  test("a started run is working, and stuck when its steps stop for too long", () => {
    const model = modelOf([...started(), stepStarted("a", 1, MINUTE)]);
    expect(model.readingOf(run, 5 * MINUTE)).toMatchObject({ state: "working", last: MINUTE });
    expect(model.readingOf(run, 11 * MINUTE)).toEqual({ subject: run, state: "stuck", kind: "silent", since: 11 * MINUTE, last: MINUTE });
  });

  test("a run suspended on a record waits for an event; on a timer it sleeps; on a question it waits for a person", () => {
    const model = modelOf([
      ...started(),
      stepStarted("w1", { type: "x.done" }, MINUTE, "workflow.script.wait", { kind: "record" }),
    ]);
    expect(model.readingOf(run, 60 * MINUTE)).toMatchObject({ state: "waiting-event" });
    model.apply(stepSettled("w1", 2 * MINUTE));

    model.apply(stepStarted("nap", null, 2 * MINUTE, "workflow.script.sleep", { kind: "timer" }));
    expect(model.readingOf(run, 60 * MINUTE)).toMatchObject({ state: "sleeping" });
    model.apply(stepSettled("nap", 90 * MINUTE));
    model.apply(stepStarted("w2", { type: "y.done" }, 90 * MINUTE, "workflow.script.wait", { kind: "record" }));
    expect(model.readingOf(run, 91 * MINUTE)).toMatchObject({ state: "waiting-event" });

    model.apply(row("request.created", { id: "req-9", to: { kind: "owner" } }, 92 * MINUTE, actor));
    expect(model.readingOf(run, 120 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("request.expired", { id: "req-9" }, 121 * MINUTE));
    model.apply(stepSettled("w2", 121 * MINUTE));
    expect(model.readingOf(run, 122 * MINUTE)).toMatchObject({ state: "working" });
  });

  test("a wait with a timeout waits for an event, and a timer left behind does not make a later wait a sleep", () => {
    const model = modelOf([
      ...started(),
      stepStarted("w1", { type: "x.done" }, MINUTE, "workflow.script.wait", { kind: "record" }),
      row("timer.sleep.requested", { at: 90 * MINUTE, key: "run-1:w1" }, MINUTE, actor),
    ]);
    expect(model.readingOf(run, 30 * MINUTE)).toMatchObject({ state: "waiting-event" });
    // The record came before the timer ran out; its timer is still armed when the run waits again.
    model.apply(stepSettled("w1", 2 * MINUTE));
    model.apply(stepStarted("w2", { type: "y.done" }, 3 * MINUTE, "workflow.script.wait", { kind: "record" }));
    expect(model.readingOf(run, 30 * MINUTE)).toMatchObject({ state: "waiting-event" });
  });

  test("a sleep that is cancelled with its branch is no longer what the run waits for", () => {
    const model = modelOf([
      ...started(),
      stepStarted("nap", null, MINUTE, "workflow.script.sleep", { kind: "timer" }),
      stepStarted("w", { type: "x.done" }, MINUTE, "workflow.script.wait", { kind: "record" }),
      row("workflow.step.stopped", { run: "run-1", prefixes: ["w"], reason: "enough" }, 2 * MINUTE),
    ]);
    expect(model.readingOf(run, 30 * MINUTE)).toMatchObject({ state: "sleeping" });
  });

  test("wait.any sleeps only when every source is a timer, and waits for an event otherwise", () => {
    const timerOnly = modelOf([
      ...started(),
      stepStarted("any-timer", null, MINUTE, "workflow.wait.any", { kind: "any", sources: [{ kind: "timer" }] }),
    ]);
    expect(timerOnly.readingOf(run, 30 * MINUTE)).toMatchObject({ state: "sleeping" });

    const mixed = modelOf([
      ...started(),
      stepStarted("any-mixed", null, MINUTE, "workflow.wait.any", { kind: "any", sources: [{ kind: "timer" }, { kind: "event" }] }),
    ]);
    expect(mixed.readingOf(run, 30 * MINUTE)).toMatchObject({ state: "waiting-event" });
  });

  test("a run that asked a session waits for an event; one that asked the owner waits for a person", () => {
    const model = modelOf([...started()]);
    model.apply(row("request.created", { id: "req-s", to: { kind: "session", harness: "codex", id: "x1" } }, 2 * MINUTE, actor));
    expect(model.readingOf(run, 30 * MINUTE)).toMatchObject({ state: "waiting-event" });
    model.apply(row("request.created", { id: "req-o", to: { kind: "owner" } }, 3 * MINUTE, actor));
    expect(model.readingOf(run, 30 * MINUTE)).toMatchObject({ state: "waiting-human" });
  });

  const resolved = (at: number, choice = "retry") => row("workflow.step.resolved", { run: "run-1", key: "a", attempt: 1, choice }, at);

  test("a run paused on an error waits for a person until the answer, whichever it is", () => {
    const paused = [...started(), row("workflow.run.paused", { run: "run-1", reason: "a step failed", key: "a", choices: ["retry", "skip", "cancel"] }, MINUTE, actor)];
    const model = modelOf(paused);
    expect(model.readingOf(run, 60 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(resolved(61 * MINUTE));
    expect(model.readingOf(run, 62 * MINUTE)).toMatchObject({ state: "working" });
  });

  test("a run cancelled from a pause is over, and one that waits for its script to be revised is not", () => {
    const failed = [...started(), row("workflow.run.paused", { run: "run-1", reason: "a step failed", key: "a", choices: ["retry", "skip", "cancel"] }, MINUTE, actor)];
    const cancelled = modelOf([...failed, resolved(2 * MINUTE, "cancel"), row("workflow.run.finished", { run: "run-1", outcome: { status: "cancelled" } }, 2 * MINUTE)]);
    expect(cancelled.readings(3 * MINUTE)).toEqual([]);

    const edited = modelOf([...started(), row("workflow.run.paused", { run: "run-1", reason: "the script was edited", choices: ["cancel"] }, MINUTE, actor)]);
    expect(edited.readingOf(run, 60 * MINUTE)).toMatchObject({ state: "waiting-human" });
  });

  test("a superseded run ends and its replacement starts clean", () => {
    const run2 = runSubject("run-2");
    const actor2 = runActor("run-2");
    const model = modelOf([...started(), row("workflow.run.paused", { run: "run-1", reason: "the script was edited", choices: ["cancel"] }, MINUTE, actor)]);
    model.apply(row("workflow.run.superseded", { run: "run-1", by: "run-2", reason: "revised" }, 2 * MINUTE));
    model.apply(row("workflow.run.requested", { run: "run-2", file: "f.ts" }, 2 * MINUTE));
    expect(model.readingOf(run, 3 * MINUTE)).toBeUndefined();
    expect(model.readingOf(run2, 3 * MINUTE)).toMatchObject({ state: "idle" });
    model.apply(row("workflow.run.started", { run: "run-2", file: "f.ts" }, 4 * MINUTE, actor2));
    expect(model.readingOf(run2, 5 * MINUTE)).toMatchObject({ state: "working" });
    // Late records from the superseded run's actor do not affect the new run.
    model.apply(row("workflow.run.paused", { run: "run-2", reason: "late" }, 6 * MINUTE, actor));
    expect(model.readingOf(run2, 7 * MINUTE)).toMatchObject({ state: "working" });
  });

  test("a pause someone asked for holds the run at its next boundary, and only the matching continue releases it", () => {
    const begun = [...started(), stepStarted("a", 1, 30_000)];
    const pause = row("workflow.run.pause-requested", { run: "run-1" }, MINUTE);
    const model = modelOf([...begun, pause]);
    // Not yet at a boundary: the run goes on while step "a" is in flight.
    expect(model.readingOf(run, 2 * MINUTE)).toMatchObject({ state: "working" });
    model.apply(stepSettled("a", 3 * MINUTE));
    expect(model.readingOf(run, 60 * MINUTE)).toMatchObject({ state: "waiting-human" });
    // Another pause's release (a hold shares the record) does not free it.
    model.apply(row("workflow.run.continued", { run: "run-1", pause: "some-hold" }, 4 * MINUTE));
    expect(model.readingOf(run, 60 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("workflow.run.continued", { run: "run-1", pause: String(pause.id) }, 5 * MINUTE));
    expect(model.readingOf(run, 6 * MINUTE)).toMatchObject({ state: "working" });
  });

  test("a run that reached its deadline waits for a person from the moment it says so, until it is extended", () => {
    const begun = started();
    const pause = row("workflow.run.pause-requested", { run: "run-1", kind: "deadline", deadline: MINUTE }, MINUTE);
    const model = modelOf([...begun, pause]);
    expect(model.readingOf(run, 2 * MINUTE)).toMatchObject({ state: "waiting-human" });
    model.apply(row("workflow.run.continued", { run: "run-1", pause: String(pause.id) }, 3 * MINUTE));
    expect(model.readingOf(run, 4 * MINUTE)).toMatchObject({ state: "working" });
  });

  test("the same step six times in a row is a loop; another step or a moved head ends it", () => {
    const rows = [...started()];
    for (let n = 1; n <= 6; n += 1) rows.push(stepStarted(`k${n}`, { repo: "r" }, n * 1000));
    const model = modelOf(rows);
    expect(model.readingOf(run, 7000)).toEqual({ subject: run, state: "looping", kind: "looping", since: 1000, last: 6000 });

    model.apply(row("git.head.moved", { repo: "r", head: "h2" }, 8000, actor));
    expect(model.readingOf(run, 9000)?.state).toBe("working");

    const other = modelOf([...rows.slice(0, 5), stepStarted("odd", { repo: "x" }, 6000), stepStarted("k7", { repo: "r" }, 7000)]);
    expect(other.readingOf(run, 8000)?.state).toBe("working");
  });

  test("internal coordination steps do not hide a loop of the calls", () => {
    const rows = [...started()];
    for (let n = 1; n <= 6; n += 1) {
      rows.push(stepStarted(`k${n}~auth`, { verb: "call", name: "git.status" }, n * 1000, "workflow.authorize"), stepStarted(`k${n}`, { repo: "r" }, n * 1000 + 1));
    }
    expect(modelOf(rows).readingOf(run, 7000)).toEqual({ subject: run, state: "looping", kind: "looping", since: 1001, last: 6001 });
    // They are signs of life all the same.
    const lone = modelOf([...started(), stepStarted("k1~auth", { verb: "call", name: "x" }, 5 * MINUTE, "workflow.authorize")]);
    expect(lone.readingOf(run, 6 * MINUTE)).toMatchObject({ state: "working", last: 5 * MINUTE });
  });

  test("a loop of the same sleep is not counted as looping", () => {
    const rows = [...started()];
    for (let n = 1; n <= 6; n += 1) {
      rows.push(
        stepStarted(`nap${n}`, { durationMs: 5000 }, n * 1000, "workflow.script.sleep", { kind: "timer" }),
        stepSettled(`nap${n}`, n * 1000 + 500),
      );
    }
    expect(modelOf(rows).readingOf(run, 7000)).toMatchObject({ state: "working" });
  });

  test("a line the run wrote to its log is a sign of life, a line of another run actor is not", () => {
    const model = modelOf([...started(), stepStarted("a", 1, 0), row("workflow.run.log", { run: "run-1", text: "halfway" }, 9 * MINUTE + 50_000, actor)]);
    expect(model.readingOf(run, 19 * MINUTE)).toMatchObject({ state: "working", last: 9 * MINUTE + 50_000 });
    expect(model.readingOf(run, 20 * MINUTE)).toMatchObject({ state: "stuck", kind: "silent" });
    model.apply(row("workflow.run.log", { run: "run-1", text: "late" }, 15 * MINUTE, runActor("run-0")));
    expect(model.readingOf(run, 20 * MINUTE)).toMatchObject({ last: 9 * MINUTE + 50_000 });
  });

  test("a phase the script enters or leaves is progress: a loop before it is over", () => {
    const rows = [...started()];
    for (let n = 1; n <= 6; n += 1) rows.push(stepStarted(`k${n}`, { repo: "r" }, n * 1000));
    const model = modelOf(rows);
    expect(model.readingOf(run, 7000)?.state).toBe("looping");
    model.apply(row("workflow.phase.entered", { run: "run-1", branch: "", phase: "Review" }, 8000, actor));
    expect(model.readingOf(run, 9000)).toMatchObject({ state: "working", last: 8000 });
    for (let n = 7; n <= 12; n += 1) model.apply(stepStarted(`k${n}`, { repo: "r" }, n * 1000));
    expect(model.readingOf(run, 13_000)?.state).toBe("looping");
    model.apply(row("workflow.phase.left", { run: "run-1", branch: "" }, 14_000, actor));
    expect(model.readingOf(run, 15_000)).toMatchObject({ state: "working", last: 14_000 });
  });

  test("since is when the state last changed: before a wait, inside it, and after it", () => {
    const model = modelOf(started(10));
    expect(model.readingOf(run, 50)).toMatchObject({ state: "working", since: 10 });
    model.apply(stepStarted("w1", { type: "x.done" }, 100, "workflow.script.wait", { kind: "record" }));
    expect(model.readingOf(run, 150)).toMatchObject({ state: "waiting-event", since: 100 });
    model.apply(row("request.created", { id: "req-o", to: { kind: "owner" } }, 120, actor));
    expect(model.readingOf(run, 150)).toMatchObject({ state: "waiting-human", since: 120 });
    model.apply(row("request.answered", { id: "req-o", answer: {} }, 180));
    expect(model.readingOf(run, 190)).toMatchObject({ state: "waiting-event", since: 180 });
    model.apply(stepSettled("w1", 200));
    expect(model.readingOf(run, 210)).toMatchObject({ state: "working", since: 200 });
  });

  test("the time a pause begins is the time it is read from", () => {
    const begun = started();
    const pause = row("workflow.run.pause-requested", { run: "run-1", kind: "deadline", deadline: MINUTE }, MINUTE);
    const model = modelOf([...begun, pause]);
    expect(model.readingOf(run, 2 * MINUTE)).toMatchObject({ state: "waiting-human", since: MINUTE });
    model.apply(row("workflow.run.continued", { run: "run-1", pause: String(pause.id) }, 3 * MINUTE));
    expect(model.readingOf(run, 4 * MINUTE)).toMatchObject({ state: "working", since: 3 * MINUTE });
  });

  test("a record read twice is counted once", () => {
    const rows = [...started()];
    for (let n = 1; n <= 5; n += 1) rows.push(stepStarted(`k${n}`, { repo: "r" }, n * 1000));
    const model = new Model();
    for (const one of rows) model.apply(one);
    for (const one of rows) model.apply(one);
    expect(model.readingOf(run, 6000)).toMatchObject({ state: "working" });
    model.apply(stepStarted("k6", { repo: "r" }, 6000));
    expect(model.readingOf(run, 7000)).toMatchObject({ state: "looping" });
  });

  test("the input is compared as data, not as text: key order does not hide a loop", () => {
    const rows = [...started()];
    for (let n = 1; n <= 6; n += 1) rows.push(stepStarted(`k${n}`, n % 2 === 0 ? { a: 1, b: 2 } : { b: 2, a: 1 }, n * 1000));
    expect(modelOf(rows).readingOf(run, 7000)?.state).toBe("looping");
  });

  const shield = (scope: string, at: number) => row("workflow.scope.opened", { run: "run-1", scope, onExit: "wait", shield: true }, at);
  const cancel = (at: number, except?: string[]) =>
    row("workflow.step.stopped", { run: "run-1", prefixes: [""], ...(except === undefined ? {} : { except }), reason: "enough" }, at);

  test("a cancel that spares a shielded scope makes the run stuck once the grace has passed, until the scope closes", () => {
    const model = modelOf([...started(), shield("safe", 1000), cancel(5000, ["safe"])]);
    expect(model.readingOf(run, 5000 + 59_999)?.kind).toBeUndefined();
    expect(model.readingOf(run, 5000 + MINUTE)).toEqual({ subject: run, state: "stuck", kind: "shielded-cancel", since: 5000, last: 5000 });
    model.apply(row("workflow.scope.closed", { run: "run-1", scope: "safe", outcome: "done" }, 70_000));
    expect(model.readingOf(run, 80_000)?.kind).toBeUndefined();
  });

  test("a cancel that spares nothing is not held against the run, even when a shield opens long after it", () => {
    const model = modelOf([...started(), cancel(5000), shield("late", 10 * MINUTE)]);
    expect(model.readingOf(run, 15 * MINUTE)).toMatchObject({ state: "working", last: 10 * MINUTE });
  });

  test("only the shields a cancel spared are blamed, each from its own cancel", () => {
    const model = modelOf([...started(), shield("a", 1000), cancel(5000, ["a"]), shield("b", 6000), cancel(10_000, ["a", "b"])]);
    expect(model.readingOf(run, 20_000)?.kind).toBeUndefined();
    expect(model.readingOf(run, 5000 + MINUTE)).toMatchObject({ kind: "shielded-cancel", since: 5000 });
    // "a" closes: "b", spared by the later cancel, is what is left.
    model.apply(row("workflow.scope.closed", { run: "run-1", scope: "a", outcome: "done" }, 62_000));
    expect(model.readingOf(run, 63_000)?.kind).toBeUndefined();
    expect(model.readingOf(run, 10_000 + MINUTE)).toMatchObject({ kind: "shielded-cancel", since: 10_000 });
  });

  test("a finished run is not followed", () => {
    const model = modelOf([...started(), row("workflow.run.finished", { run: "run-1", outcome: { status: "done", result: null } }, MINUTE)]);
    expect(model.readings(2 * MINUTE)).toEqual([]);
  });

  test("steps of another run are passed over", () => {
    const model = modelOf([...started(), row("workflow.step.started", { run: "run-other", key: "a", attempt: 1, action: "x", input: 1, inputHash: "h", operationId: "op" }, 5000)]);
    expect(model.readingOf(run, 6000)).toMatchObject({ last: 0 });
  });
});

describe("the time the watch was not looking", () => {
  test("silence is counted from the moment the watch began, not from a record written before it", () => {
    const rows = [row("session.started", { session: ME, id: "s-1" }, 0), row("session.turn-started", { session: ME, turn: 1 }, 0)];
    const model = modelOf(rows, 100 * MINUTE);
    expect(read(model, me, 105 * MINUTE)?.state).toBe("working");
    expect(read(model, me, 110 * MINUTE)).toMatchObject({ state: "stuck", since: 110 * MINUTE, last: 0 });
  });

  test("a silence the watch had already flagged stays stuck from where it began", () => {
    const rows = [
      row("session.started", { session: ME, id: "s-1" }, 0),
      row("session.turn-started", { session: ME, turn: 1 }, 0),
      row("watch.stuck", { subject: me, since: 10 * MINUTE, last: 0, kind: "silent" }, 10 * MINUTE),
    ];
    const model = modelOf(rows, 100 * MINUTE);
    expect(read(model, me, 101 * MINUTE)).toMatchObject({ state: "stuck", kind: "silent", since: 10 * MINUTE });
    expect(transitions(model.flags(), model.readings(101 * MINUTE))).toEqual([]);
  });

  test("a flagged parent stays stuck across downtime even when its child is healthy", () => {
    const childRef = { harness: "claude", native: "child" };
    const child = sessionSubject("claude", "child");
    const parentRef = { harness: "claude", native: "abc" };
    const model = new Model(12 * MINUTE);
    for (const one of [
      row("session.started", { session: ME, id: "s-1" }, 0),
      row("session.turn-started", { session: ME, turn: 1 }, 0),
      row("session.started", { session: childRef, id: "s-child", parentSession: parentRef }, 0),
      row("session.turn-started", { session: childRef, turn: 1 }, 0),
      row("session.activity", { session: childRef, tool: "Bash", sig: "awake" }, 9 * MINUTE),
      row("watch.stuck", { subject: me, since: 10 * MINUTE, last: 0, kind: "silent" }, 10 * MINUTE),
    ]) {
      model.apply(one);
    }
    expect(read(model, me, 13 * MINUTE)).toEqual({ subject: me, state: "stuck", kind: "silent", since: 10 * MINUTE, last: 0 });
    expect(read(model, child, 13 * MINUTE)).toMatchObject({ state: "working", last: 9 * MINUTE });
    expect(transitions(model.flags(), model.readings(13 * MINUTE))).toEqual([]);
  });
});

describe("flags and transitions", () => {
  const reading = (over: Partial<Reading>): Reading => ({ subject: me, state: "stuck", since: 10, last: 0, kind: "silent", ...over });
  const flag = (over: Partial<OpenFlag> = {}): OpenFlag => ({ since: 10, last: 0, kind: "silent", ...over });
  const flags = (one?: OpenFlag) => new Map(one === undefined ? [] : [[me, one]]);

  test("a stuck subject with no flag gets one, and with the same flag gets nothing", () => {
    expect(transitions(flags(), [reading({})])).toEqual([{ type: "stuck", data: { subject: me, since: 10, last: 0, kind: "silent" } }]);
    expect(transitions(flags(flag()), [reading({})])).toEqual([]);
  });

  test("a flag whose subject works again, is gone, or is stuck another way is closed first", () => {
    const closes: Transition = { type: "recovered", data: { subject: me, since: 10, kind: "silent" } };
    expect(transitions(flags(flag()), [reading({ state: "working", kind: undefined })])).toEqual([closes]);
    expect(transitions(flags(flag()), [])).toEqual([closes]);
    expect(transitions(flags(flag()), [reading({ state: "looping", kind: "looping", since: 12 })])).toEqual([
      closes,
      { type: "stuck", data: { subject: me, since: 12, last: 0, kind: "looping" } },
    ]);
    // The same kind from a new moment is a new condition.
    expect(transitions(flags(flag()), [reading({ since: 99 })]).map((one) => one.type)).toEqual(["recovered", "stuck"]);
  });

  test("a recovered record closes the flag it names and not a newer one", () => {
    const model = modelOf([
      row("watch.stuck", { subject: me, since: 10, last: 0, kind: "silent" }, 10),
      row("watch.recovered", { subject: me, since: 10, kind: "silent" }, 20),
      row("watch.stuck", { subject: me, since: 30, last: 25, kind: "silent" }, 30),
      row("watch.recovered", { subject: me, since: 10, kind: "silent" }, 31),
    ]);
    expect([...model.flags().values()]).toEqual([{ since: 30, last: 25, kind: "silent" }]);
  });
});

describe("what the service reads", () => {
  test("the sources hold every record type the model reads", () => {
    const query = resolveQuery({ types: SOURCES });
    for (const type of [
      "session.activity",
      "session.reverse.asked",
      "session.reverse.answered",
      "session.reverse-asked",
      "session.reverse-answered",
      "session.reverse-cancelled",
      "history.session.unwatched",
      "workflow.run.pause-requested",
      "workflow.run.continued",
      "workflow.run.log",
      "workflow.phase.entered",
      "workflow.phase.left",
      "workflow.run.superseded",
      "workflow.step.started",
      "workflow.step.settled",
      "workflow.step.reused",
      "workflow.step.resolved",
      "workflow.step.stopped",
    ]) {
      expect(selectsType(query, type), type).toBe(true);
    }
  });
});
