import { expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { actionName } from "@niwa-labs/core";
import {
  SessionRetryCancelled, SessionRetryScheduled, SessionRetryStopped, SessionTurnResult, SessionTurnStarted, sessionEnd,
  sessionInterrupt, sessionStart, sessionTurnSend, sessionTurnWait, sessionTurnWaitMany,
} from "@niwa-labs/sessions/records";
import { SleepRequested, TimerSlept } from "@niwa-labs/timer/records";
import { FakeControl, baseStack, createNiwa, eventually, fakeHarness, openBoxes, tempHome, testClock, workflow } from "@niwa-labs/testing";
import { retryPlugin } from "../src/index.ts";
import { retry } from "../src/flow.ts";

type Event = ReturnType<FakeControl["life"]> extends AsyncIterable<infer T> ? T : never;
type Id = Parameters<FakeControl["send"]>[0];
/** What a start is asked with, with the callback a harness calls when it names the session. */
type Starting = Parameters<FakeControl["start"]>[0] & { named?: (session: Id) => Promise<void> | void };

class RateLimitedControl extends FakeControl {
  private events!: ReadableStreamDefaultController<Event>;
  private readonly stream = new ReadableStream<Event>({ start: (events) => { this.events = events; } });
  private held = false;
  readonly resumed: Id[] = [];
  readonly targets: Id[] = [];
  beforeReceipt?: (turn: number) => Promise<void>;
  /** Holds the stream before its first event: the host hears of no turn while it waits. */
  beforeLife?: () => Promise<void>;
  terminalSeen?: (turn: number) => void;
  /** The prompt of a start runs as the first turn before the start answers, as a real harness does. */
  firstTurn = false;
  startHold?: Promise<void>;
  enteredStart?: () => void;
  running = false;
  holdTurn = false;
  interruptRefused = false;

  constructor(private readonly failures: readonly (number | undefined)[]) {
    super("retry-fixture", undefined);
  }

  override async start(...[options]: [Starting]) {
    const { session } = await super.start(options);
    this.held = true;
    if (!this.firstTurn) return { session };
    await options.named?.(session);
    this.events.enqueue({ kind: "turn-started", turn: 1 });
    this.events.enqueue({ kind: "turn-ended", turn: 1, outcome: "failed", failure: { kind: "rate-limit", retryAfterMs: this.failures[0] } });
    this.enteredStart?.();
    await this.startHold;
    return { session, first: { status: "started" as const, turn: 1 } };
  }

  override async resume(id?: Id) {
    if (id !== undefined) this.resumed.push(id);
    this.held = true;
  }

  override async state() {
    return this.running ? "running" as const : this.held ? "idle" as const : "unknown" as const;
  }

  override async send(id: Id, message: string) {
    this.targets.push(id);
    const receipt = await super.send(id, message);
    const turn = this.firstTurn ? this.sent.length + 1 : receipt.turn!;
    const started = turn === receipt.turn ? receipt : { ...receipt, turn };
    this.events.enqueue({ kind: "turn-started", turn });
    if (this.holdTurn) return started;
    if (turn <= this.failures.length) {
      const retryAfterMs = this.failures[turn - 1];
      const event = { kind: "turn-ended", turn, outcome: "failed", failure: { kind: "rate-limit", retryAfterMs } } as const;
      this.events.enqueue(event);
      this.events.enqueue(event);
    } else {
      this.events.enqueue({ kind: "turn-ended", turn, outcome: "completed", answer: '{"ok":true}' });
    }
    await this.beforeReceipt?.(turn);
    return started;
  }

  override async interrupt() {
    if (this.interruptRefused) throw new Error("harness refused interrupt");
    this.running = false;
  }

  override async *life() {
    await this.beforeLife?.();
    for await (const event of this.stream) {
      if (event.kind === "turn-ended") this.terminalSeen?.(event.turn);
      yield event;
    }
  }

  async dispose() { this.events.close(); }
}

const START = 1_800_000_000_000;

function stack(home: string, failures: readonly (number | undefined)[], clock = testClock(START), installed = true, supportsInterrupt = false) {
  const control = new RateLimitedControl(failures);
  const fixture = fakeHarness({ id: "retry-fixture" });
  const instance = {
    ...fixture.instance,
    sides: { ...fixture.instance.sides, control: { ...fixture.instance.sides.control!, interrupt: supportsInterrupt } },
  };
  const host = createNiwa({ home, clock });
  host.use(...baseStack({ sandbox: openBoxes(), harnesses: [{ instance, control }] }).plugins);
  if (installed) host.use(retryPlugin());
  return { host, clock, control };
}

async function send(host: ReturnType<typeof createNiwa>, effects = [retry({ maxAttempts: 3 })]) {
  const { session } = await host.call(sessionStart, { harness: "retry-fixture", prompt: "" });
  return host.call(sessionTurnSend, {
    session, message: "start", operation: "logical-turn", effects,
    schema: { type: "object", properties: { ok: { const: true } }, required: ["ok"] },
  });
}

test("typed rate limits use native sleeps, and the original single and group waits get the final answer", async () => {
  const home = await tempHome();
  const { host, clock, control } = stack(home.path, [200, undefined]);
  try {
    await host.serve();
    const { handle } = await send(host);
    const waiting = host.call(sessionTurnWait, { ...handle, timeoutMs: 8000 });
    const group = host.call(sessionTurnWaitMany, { handles: [handle], until: "all", timeoutMs: 8000 });
    await eventually(async () => (await host.records.read({ types: [SleepRequested] })).length === 1);
    expect(await host.call(actionName("timer.list"), {})).toMatchObject({
      sleeps: [expect.objectContaining({ key: expect.stringContaining("session-retry") })],
    });
    expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 0 })).toEqual({ status: "timed-out" });
    await clock.advance(199);
    expect(control.sent).toHaveLength(1);
    await clock.advance(1);
    await eventually(async () => (await host.records.read({ types: [SleepRequested] })).length === 2);
    const plans = (await host.records.read({ types: [SessionRetryScheduled] })).map((row) => SessionRetryScheduled.schema.parse(row.data));
    expect(plans.map((data) => [String(data.session), data.logicalTurn, data.previousTurn, data.attempt, data.dueAt]))
      .toEqual([[handle.session, 1, 1, 2, START + 200], [handle.session, 1, 2, 3, START + 2200]]);
    await clock.advance(2000);
    const result = { status: "completed", value: { ok: true } } as const;
    expect(await waiting).toEqual(result);
    expect((await group).done).toEqual([{ index: 0, result }]);
    expect(control.sent.map((text) => text.split("\n")[0])).toEqual(["start", "Продолжай", "Продолжай"]);
    expect(control.targets.every((id) => id.native === control.targets[0]?.native)).toBe(true);
    expect(await host.records.read({ types: [TimerSlept] })).toHaveLength(2);
    await host.call(sessionEnd, { session: handle.session, reason: "finished" });
    expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 0 })).toEqual(result);
  } finally {
    await host.close();
    await home.cleanup();
  }
});

test("a scheduled retry and its original handle survive closing and reopening the host", async () => {
  const home = await tempHome();
  const first = stack(home.path, [500]);
  const second = stack(home.path, [], testClock(START + 501));
  try {
    await first.host.serve();
    const { session } = await first.host.call(sessionStart, { harness: "retry-fixture", prompt: "", effects: [retry({ maxAttempts: 2 })] });
    const { handle } = await first.host.call(sessionTurnSend, { session, message: "start", schema: { type: "object" } });
    await eventually(async () => (await first.host.records.read({ types: [SleepRequested] })).length === 1);
    await first.host.close();
    await second.host.serve();
    expect(await second.host.call(sessionTurnWait, { ...handle, timeoutMs: 8000 })).toEqual({ status: "completed", value: { ok: true } });
    expect(second.control.resumed.map((id) => String(id.native))).toEqual(["session-1"]);
    expect(second.control.sent.map((text) => text.split("\n")[0])).toEqual(["Продолжай"]);
    expect((await second.host.records.read({ types: [SessionTurnResult] })).map((row) => SessionTurnResult.schema.parse(row.data).turn)).toContain(2);
    expect(await second.host.records.read({ types: [SleepRequested] })).toHaveLength(1);
    expect(await second.host.records.read({ types: [TimerSlept] })).toHaveLength(1);
  } finally {
    await second.host.close();
    await first.host.close();
    await home.cleanup();
  }
});

test("exhaustion returns the last typed failure, and closing a sleeping session prevents dispatch", async () => {
  for (const cancel of [false, "end", "interrupt"] as const) {
    const home = await tempHome();
    const { host, clock, control } = stack(home.path, [500, 500]);
    try {
      await host.serve();
      const { handle } = await send(host, [retry({ maxAttempts: 2 })]);
      await eventually(async () => (await host.records.read({ types: [SleepRequested] })).length === 1);
      if (cancel === "end") await host.call(sessionEnd, { session: handle.session, reason: "cancel retry" });
      if (cancel === "interrupt") await host.call(sessionInterrupt, { session: handle.session });
      await clock.advance(500);
      expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 8000 })).toEqual(cancel
        ? { status: "ended", how: "interrupted" }
        : { status: "ended", how: "failed", failure: { kind: "rate-limit", retryAfterMs: 500 } });
      await eventually(async () => (await host.records.read({ types: [TimerSlept] })).length === 1);
      expect(control.sent).toHaveLength(cancel ? 1 : 2);
      expect(await host.records.read({ types: [SessionRetryScheduled] })).toHaveLength(1);
      expect(await host.records.read({ types: [SessionRetryCancelled] })).toHaveLength(cancel === "interrupt" ? 1 : 0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  }
});

test("interrupting while a retry receipt is held cancels the logical turn and every future attempt", async () => {
  const home = await tempHome();
  const { host, clock, control } = stack(home.path, [500, 500]);
  const emitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  control.beforeReceipt = async (turn) => {
    if (turn !== 2) return;
    emitted.resolve();
    await release.promise;
  };
  try {
    await host.serve();
    const { handle } = await send(host);
    await eventually(async () => (await host.records.read({ types: [SleepRequested] })).length === 1);
    await clock.advance(500);
    await emitted.promise;
    await host.call(sessionInterrupt, { session: handle.session });
    const interrupted = { status: "ended", how: "interrupted" } as const;
    expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 0 })).toEqual(interrupted);
    const [cancelled] = await host.records.read({ types: [SessionRetryCancelled] });
    expect(cancelled?.data).toEqual({ session: handle.session, logicalTurn: handle.turn });
    release.resolve();
    await eventually(async () => (await host.records.read({ types: [SessionTurnResult] }))
      .some((row) => SessionTurnResult.schema.parse(row.data).turn === 2));
    await clock.advance(5_000);
    expect(control.sent.map((text) => text.split("\n")[0])).toEqual(["start", "Продолжай"]);
    expect(await host.records.read({ types: [SessionRetryScheduled] })).toHaveLength(1);
    expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 0 })).toEqual(interrupted);
    await host.close();
    const reopened = stack(home.path, [], testClock(START + 6_000));
    try {
      await reopened.host.serve();
      expect(await reopened.host.call(sessionTurnWait, { ...handle, timeoutMs: 0 })).toEqual(interrupted);
      expect(reopened.control.sent).toEqual([]);
    } finally {
      await reopened.host.close();
    }
  } finally {
    release.resolve();
    await host.close();
    await home.cleanup();
  }
});

test("a confirmed interrupt binds to the first tracked send while its receipt is held", async () => {
  const home = await tempHome();
  const clock = testClock(START);
  const { host, control } = stack(home.path, [500], clock, true, true);
  const seen = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  control.beforeReceipt = (turn) => turn === 1 ? release.promise : Promise.resolve();
  control.terminalSeen = (turn) => { if (turn === 1) seen.resolve(); };
  try {
    await host.serve();
    const { session } = await host.call(sessionStart, { harness: "retry-fixture", prompt: "" });
    const sending = host.call(sessionTurnSend, { session, message: "start", effects: [retry({ maxAttempts: 3 })] });
    await seen.promise;
    expect(await host.call(sessionInterrupt, { session })).toEqual({ interrupted: true });
    release.resolve();
    const { handle } = await sending;
    expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 8000 })).toEqual({ status: "ended", how: "interrupted" });
    await clock.advance(5_000);
    expect(control.sent).toEqual(["start"]);
    expect(await host.records.read({ types: [SessionRetryScheduled] })).toHaveLength(0);
    expect((await host.records.read({ types: [SessionRetryCancelled] })).map((row) => row.data))
      .toEqual([{ session: handle.session, logicalTurn: handle.turn }]);
  } finally {
    release.resolve();
    await host.close();
    await home.cleanup();
  }
});

/** The schema every typed turn of the interrupt checks answers. */
const OK = { type: "object", properties: { ok: { const: true } }, required: ["ok"] };
const INTERRUPTED = { status: "ended", how: "interrupted" } as const;
/** What the harness was handed, each message by its first line. */
const sent = (control: RateLimitedControl) => control.sent.map((text) => text.split("\n")[0]);
const turnResults = async (host: ReturnType<typeof createNiwa>) =>
  (await host.records.read({ types: [SessionTurnResult] })).map((row) => SessionTurnResult.schema.parse(row.data));
const cancellations = async (host: ReturnType<typeof createNiwa>) =>
  (await host.records.read({ types: [SessionRetryCancelled] })).map((row) => row.data);

test("a confirmed interrupt outlives a late turn start of the same turn and spares the next turn", async () => {
  for (const first of ["events", "receipt", "together"] as const) {
    const home = await tempHome();
    const clock = testClock(START);
    const { host, control } = stack(home.path, [500], clock, true, true);
    const entered = Promise.withResolvers<void>();
    const events = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<void>();
    // The harness queued the start and the rate limit of the turn. The host has read neither, and
    // the receipt that would name the turn for the send is still to come.
    control.beforeLife = () => events.promise;
    control.beforeReceipt = () => { entered.resolve(); return receipt.promise; };
    try {
      await host.serve();
      const { session } = await host.call(sessionStart, { harness: "retry-fixture", prompt: "" });
      const sending = host.call(sessionTurnSend, { session, message: "start", effects: [retry({ maxAttempts: 3 })], schema: OK });
      await entered.promise;
      expect(await host.records.read({ types: [SessionTurnStarted, SessionRetryScheduled] })).toHaveLength(0);
      expect(await host.call(sessionInterrupt, { session })).toEqual({ interrupted: true });
      if (first === "events") {
        events.resolve();
        await eventually(async () => (await host.records.read({ types: [SessionTurnStarted] })).length === 1);
        receipt.resolve();
      } else {
        receipt.resolve();
        if (first === "together") events.resolve();
      }
      const { handle } = await sending;
      if (first === "receipt") {
        // The receipt names the turn: the cancellation is written and the wait is answered before
        // the harness has reported anything of the turn.
        expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 0 })).toEqual(INTERRUPTED);
        expect(await cancellations(host)).toEqual([{ session: handle.session, logicalTurn: handle.turn }]);
        expect(await host.records.read({ types: [SessionTurnStarted, SessionRetryScheduled] })).toHaveLength(0);
        events.resolve();
      }
      await eventually(async () => (await turnResults(host)).some((row) => row.turn === handle.turn));
      expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 0 })).toEqual(INTERRUPTED);
      expect((await turnResults(host)).filter((row) => row.turn === handle.turn)).toMatchObject([{ how: "interrupted" }]);
      await clock.advance(5_000);
      expect(sent(control)).toEqual(["start"]);
      expect(await host.records.read({ types: [SessionRetryScheduled] })).toHaveLength(0);
      expect(await cancellations(host)).toEqual([{ session: handle.session, logicalTurn: handle.turn }]);
      // The interrupt ended that turn only: a turn asked for afterwards is an ordinary one.
      const next = await host.call(sessionTurnSend, { session, message: "next", effects: [retry({ maxAttempts: 3 })], schema: OK });
      expect(await host.call(sessionTurnWait, { ...next.handle, timeoutMs: 8000 })).toEqual({ status: "completed", value: { ok: true } });
      expect(sent(control)).toEqual(["start", "next"]);
      expect(await cancellations(host)).toEqual([{ session: handle.session, logicalTurn: handle.turn }]);
    } finally {
      events.resolve();
      receipt.resolve();
      await host.close();
      await home.cleanup();
    }
  }
});

test("a confirmed interrupt is kept across a restart of the host once the receipt names the turn", async () => {
  const home = await tempHome();
  const { host, control } = stack(home.path, [500], undefined, true, true);
  const entered = Promise.withResolvers<void>();
  const events = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<void>();
  control.beforeLife = () => events.promise;
  control.beforeReceipt = () => { entered.resolve(); return receipt.promise; };
  try {
    await host.serve();
    const { session } = await host.call(sessionStart, { harness: "retry-fixture", prompt: "" });
    const sending = host.call(sessionTurnSend, { session, message: "start", effects: [retry({ maxAttempts: 3 })], schema: OK });
    await entered.promise;
    await host.call(sessionInterrupt, { session });
    // The receipt came and named the turn. The harness reported nothing of it before the host stopped.
    receipt.resolve();
    const { handle } = await sending;
    expect(await host.records.read({ types: [SessionTurnStarted, SessionRetryScheduled] })).toHaveLength(0);
    await host.close();
    const reopened = stack(home.path, [], testClock(START + 60_000));
    try {
      await reopened.host.serve();
      expect(await reopened.host.call(sessionTurnWait, { ...handle, timeoutMs: 0 })).toEqual(INTERRUPTED);
      await reopened.clock.advance(60_000);
      expect(reopened.control.sent).toEqual([]);
      expect(await reopened.host.records.read({ types: [SessionRetryScheduled] })).toHaveLength(0);
    } finally {
      await reopened.host.close();
    }
  } finally {
    events.resolve();
    receipt.resolve();
    await host.close();
    await home.cleanup();
  }
});

test("a confirmed interrupt ends the first prompt of a start the same way, and the turn after it is ordinary", async () => {
  const home = await tempHome();
  const clock = testClock(START);
  const { host, control } = stack(home.path, [500], clock, true, true);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  control.firstTurn = true;
  control.startHold = release.promise;
  control.enteredStart = () => entered.resolve();
  try {
    await host.serve();
    const starting = host.call(sessionStart, { harness: "retry-fixture", prompt: "start", effects: [retry({ maxAttempts: 3 })], schema: OK });
    await entered.promise;
    // The harness named the session and runs the first turn. Its start answered nothing yet, so niwa
    // has no receipt and no sign of the turn: the session is told by the pair the harness named.
    expect(await host.call(sessionInterrupt, { session: { harness: "retry-fixture", native: "session-1" } })).toEqual({ interrupted: true });
    release.resolve();
    const started = await starting;
    const handle = started.handle;
    if (handle === undefined) throw new Error("the first prompt of a start must answer the handle of its turn");
    expect(handle.turn).toBe(1);
    await eventually(async () => (await turnResults(host)).some((row) => row.turn === handle.turn));
    expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 0 })).toEqual(INTERRUPTED);
    expect((await turnResults(host)).filter((row) => row.turn === handle.turn)).toMatchObject([{ how: "interrupted" }]);
    await clock.advance(5_000);
    expect(sent(control)).toEqual([]);
    expect(await host.records.read({ types: [SessionRetryScheduled] })).toHaveLength(0);
    expect(await cancellations(host)).toEqual([{ session: handle.session, logicalTurn: 1 }]);
    const next = await host.call(sessionTurnSend, { session: started.session, message: "next", effects: [retry({ maxAttempts: 3 })], schema: OK });
    expect(await host.call(sessionTurnWait, { ...next.handle, timeoutMs: 8000 })).toEqual({ status: "completed", value: { ok: true } });
    expect(sent(control)).toEqual(["next"]);
    expect(await cancellations(host)).toEqual([{ session: handle.session, logicalTurn: 1 }]);
  } finally {
    release.resolve();
    await host.close();
    await home.cleanup();
  }
});

test("a missing interrupt capability or a refusal from a running harness leaves the turn pending", async () => {
  for (const supportsInterrupt of [false, true]) {
    const home = await tempHome();
    const { host, control } = stack(home.path, [], undefined, true, supportsInterrupt);
    control.running = true;
    control.holdTurn = true;
    control.interruptRefused = true;
    try {
      await host.serve();
      const { handle } = await send(host);
      await eventually(async () => (await host.records.read({ types: ["session.turn-started"] })).length === 1);
      await expect(host.call(sessionInterrupt, { session: handle.session })).rejects.toThrow(
        supportsInterrupt ? "harness refused interrupt" : "does not support control.interrupt",
      );
      expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 0 })).toEqual({ status: "timed-out" });
      expect(await host.records.read({ types: [SessionRetryCancelled, SessionTurnResult] })).toHaveLength(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  }
});

test("a stored workflow imports the SDK and receives a typed answer on its original turn", async () => {
  const home = await tempHome();
  const { host, clock } = stack(home.path, [300]);
  try {
    host.use(workflow({ harnesses: ["retry-fixture"] }));
    await host.serve();
    const scope = join(home.path, "node_modules", "@niwa-labs");
    await mkdir(scope, { recursive: true });
    await symlink(join(import.meta.dir, ".."), join(scope, "retry"), "dir");
    const file = join(home.path, "retry-flow.ts");
    await writeFile(file, [
      'import { retry } from "@niwa-labs/retry/flow";',
      'export default workflow({ name: "retry-flow", description: "Retry a typed session turn", uses: ["session.start.retry-fixture", "session.turn-send", "session.turn-wait", "session.end"], output: z.boolean() }, async (_input, niwa) => {',
      '  const conversation = await niwa.sessions.open({ harness: "retry-fixture", effects: [retry({ maxAttempts: 2 })], key: "session" });',
      '  const turn = await conversation.startTurn("start", { key: "turn", schema: z.object({ ok: z.boolean() }) });',
      '  const answer: { ok: boolean } = await turn.wait({ key: "wait" });',
      '  await conversation.end({ key: "end" });',
      '  return answer.ok;',
      '});',
    ].join("\n"));
    const checked = (await host.call(actionName("workflow.check"), { file })) as { ok: boolean; errors?: unknown[] };
    expect(checked.ok).toBe(true);
    expect(checked.errors ?? []).toEqual([]);
    const { id } = await host.call(actionName("workflow.register"), { file }) as { id: string };
    const result = host.call(actionName("workflow.start"), { id, wait: true, timeoutMs: 12_000 });
    const sleepExists = () => host.records.read({ types: [SleepRequested] }).then((rows) => rows.length === 1);
    await eventually(sleepExists);
    await clock.advance(300);
    const { run } = await result as { run: string };
    expect(await host.call(actionName("workflow.wait"), { run, timeoutMs: 12_000 })).toMatchObject({ outcome: { status: "done", result: true } });
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 20_000);

test("a prompt with retry is rejected by the workflow checker and the agent action", async () => {
  const home = await tempHome();
  const { host, control } = stack(home.path, [500]);
  try {
    host.use(workflow({ harnesses: ["retry-fixture"] }));
    await host.serve();
    const scope = join(home.path, "node_modules", "@niwa-labs");
    await mkdir(scope, { recursive: true });
    await symlink(join(import.meta.dir, ".."), join(scope, "retry"), "dir");
    const file = join(home.path, "ask-with-retry.ts");
    await writeFile(file, [
      'import { retry } from "@niwa-labs/retry/flow";',
      'export default workflow({ uses: ["session.start.retry-fixture"], output: z.boolean() }, async (_input, niwa) => {',
      '  await niwa.ask({ harness: "retry-fixture", effects: [retry({ maxAttempts: 3 })] }, "start");',
      '  return true;',
      '});',
    ].join("\n"));
    expect(await host.call(actionName("workflow.check"), { file })).toMatchObject({
      ok: false, errors: [expect.objectContaining({ code: "TS2769" })],
    });
    await expect(host.call(actionName("session.start.retry-fixture"), {
      prompt: "start", effects: [retry({ maxAttempts: 3 })],
    })).rejects.toThrow(/with a prompt does not accept session effects/);
    expect(control.starts).toBe(0);
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 20_000);

test("a newer turn supersedes the plan and replaying the original operation does not send again", async () => {
  const home = await tempHome();
  const { host, clock, control } = stack(home.path, [500]);
  try {
    await host.serve();
    const { session } = await host.call(sessionStart, { harness: "retry-fixture", prompt: "" });
    const original = { session, message: "first", operation: "retry-test-first", effects: [retry({ maxAttempts: 3 })] };
    const { handle } = await host.call(sessionTurnSend, original);
    await eventually(async () => (await host.records.read({ types: [SleepRequested] })).length === 1);
    expect((await host.call(sessionTurnSend, original)).handle).toEqual(handle);
    expect(control.sent).toEqual(["first"]);
    const replacement = await host.call(sessionTurnSend, { session, message: "new instructions" });
    expect(await host.call(sessionTurnWait, replacement.handle)).toMatchObject({ status: "completed" });
    await clock.advance(500);
    expect(await host.call(sessionTurnWait, { ...handle, timeoutMs: 8000 })).toMatchObject({ status: "ended", how: "failed" });
    expect(control.sent).toEqual(["first", "new instructions"]);
    const stopped = await host.records.read({ types: [SessionRetryStopped] });
    expect(stopped.map((row) => SessionRetryStopped.schema.parse(row.data).reason)).toEqual(["superseded"]);
  } finally {
    await host.close();
    await home.cleanup();
  }
});

test("without the effect a rate limit settles immediately, and a missing provider refuses opt-in", async () => {
  const home = await tempHome();
  const { host } = stack(home.path, [500], undefined, false);
  try {
    await host.serve();
    const { handle } = await send(host, []);
    expect(await host.call(sessionTurnWait, { ...handle })).toMatchObject({ status: "ended", how: "failed", failure: { kind: "rate-limit" } });
    await expect(host.call(sessionTurnSend, { session: handle.session, message: "again", effects: [retry({ maxAttempts: 3 })] }))
      .rejects.toThrow(/installed retry provider/);
    expect(await host.records.read({ types: [SessionRetryScheduled] })).toHaveLength(0);
  } finally {
    await host.close();
    await home.cleanup();
  }
});

test("retry plugin omits summary as an internal background plugin", () => {
  expect(retryPlugin().summary).toBeUndefined();
});
