/**
 * What the watch knows, folded from the journal records it reads.
 *
 * The model is fed record by record (`Model.apply`) and asked, at a moment, what every subject is
 * doing (`Model.readings`). It reads records by type name and parses only the fields it needs, so a
 * record it cannot read is passed over and a plugin it does not know of is not required. Time is
 * given, never read: the same records and the same moment always give the same readings.
 *
 * The sources are: the turns, activity and progress of sessions, the pauses, log, phases, scopes and steps of
 * runs, the requests and sleeps that hold either, a head that moved, and the watch's own flags.
 */

import { z } from "zod";

import { keyUnder, stableJson } from "@niwa-labs/niwa/core";
import type { StoredRecord } from "@niwa-labs/niwa/core";

import { Subject, runSubject, sessionSubject, tryRunSubject, trySessionSubject } from "./records.ts";
import type { Reading, StuckKind, WatchRecoveredData, WatchStuckData } from "./records.ts";

function actorRunId(actor: StoredRecord["actor"]): string | undefined {
  if (actor.kind === "client" && actor.principal?.kind === "run") return actor.principal.id;
  return undefined;
}

/** The record types, and families, the model reads. */
export const SOURCES: readonly string[] = [
  "session.*",
  "history.session.*",
  "request.*",
  "timer.sleep.requested",
  "timer.slept",
  "git.head.moved",
  "workflow.run.*",
  "workflow.scope.*",
  "workflow.phase.*",
  "workflow.step.*",
  "watch.*",
];

/** The limits that decide when a subject is stuck. All durations are milliseconds. */
export interface Settings {
  /** How long a subject that is working may give no sign of life. A session that says its own `stuckAfter` is held to that. */
  readonly silentAfter: number;
  /** How many identical steps in a row make a run loop. */
  readonly loopRepeats: number;
  /** How many identical activities, with no progress between them, make a session loop. */
  readonly sessionLoopRepeats: number;
  /** How long after a cancel a shielded scope may keep a run going. */
  readonly shieldGrace: number;
}

export const DEFAULT_SETTINGS: Settings = {
  silentAfter: 10 * 60_000,
  loopRepeats: 6,
  sessionLoopRepeats: 25,
  shieldGrace: 60_000,
};

// What is read of each record. A field the model does not use is not named.
const Text = z.string().min(1);
/** The id of a run as a record names it, when it can name a subject. */
const RunName = Text.refine((run) => tryRunSubject(run) !== undefined, "not the id of a run");
const SessionObject = z
  .object({ harness: Text, native: Text })
  .refine((named) => trySessionSubject(named.harness, named.native) !== undefined, "not a session");
/** A session as records name it, when it can name a subject: the pair as one text (niwa's own), or as an object (the history's). */
const SessionNamed = z.union([Text.refine((named) => Subject.safeParse(`session:${named}`).success, "not a session"), SessionObject]);

const OfSession = z.object({ session: SessionNamed });
const Started = z.object({
  session: SessionNamed,
  // A limit that is no whole number of milliseconds is not one a flag can be dated by: the session is followed under the default.
  stuckAfter: z.number().int().positive().optional().catch(undefined),
  // The session that started this one, when one did. It is read defensively: a host that does not write it is no error.
  parentSession: z.unknown().optional(),
});
const TurnEnded = z.object({ session: SessionNamed, how: z.string().optional() });
const HistoryEnded = z.object({ session: SessionNamed, certainty: z.string().optional() });
const Activity = z.object({
  session: SessionNamed,
  tool: z.string().optional(),
  permission: z.unknown().optional(),
  // A signature of the call, when the host writes one: only calls that have one are compared as repeats.
  sig: z.unknown().optional(),
  parentSession: z.unknown().optional(),
});
const ReverseAsked = z.object({ id: Text, session: SessionNamed, route: z.string().optional() });
const Reverse = z.object({ id: Text, session: SessionNamed });
const OfRun = z.object({ run: RunName });
const Scope = z.object({ run: RunName, scope: Text, shield: z.boolean().optional() });
const StepWaitSpecRow = z.object({
  kind: z.string(),
  sources: z.array(z.object({ kind: z.string() })).optional(),
});
const StepStarted = z.object({
  run: RunName,
  key: Text,
  action: z.string(),
  input: z.unknown().optional(),
  wait: StepWaitSpecRow.optional(),
});
const StepSettled = z.object({ run: RunName, key: z.string() });
const StepResolved = z.object({ run: RunName, choice: z.string().optional() });
const StepsStopped = z.object({
  run: RunName,
  prefixes: z.array(z.string()).optional(),
  except: z.array(z.string()).optional(),
});
/** Internal step keys written for scope/race coordination or bridge wrappers around a step. */
const INTERNAL_STEP = /~(?:auth|now|mark|arm|ended|winner|open|close|deadline|join)$/;
const SLEEP_ACTIONS = new Set(["workflow.script.sleep", "niwa.wait"]);
const WAIT_EVENT_ACTIONS = new Set([
  "workflow.script.wait",
  "workflow.wait.any",
  "workflow.request.wait",
  "session.turn-wait",
  "session.turn-wait-many",
]);
const INTERNAL_ACTIONS = new Set(["workflow.race", "workflow.scope.snapshot"]);
const Paused = z.object({ run: RunName, choices: z.array(z.string()).optional() });
const PauseRequested = z.object({ run: RunName, kind: z.string().optional() });
const Continued = z.object({ run: RunName, pause: z.string() });
const RequestMade = z.object({
  id: Text,
  to: z.object({ kind: z.string() }),
  from: z.object({ kind: z.string(), harness: z.string().optional(), id: z.string().optional() }).optional(),
});
const OfRequest = z.object({ id: Text });
const OfKey = z.object({ key: Text });
const HeadMoved = z.object({ session: SessionNamed.optional() });
const Flag = z.object({ subject: Subject, since: z.number(), kind: z.string() });
const Stuck = Flag.extend({ last: z.number() });

/** How a session is written as a subject, from either form of its name. */
function sessionSubjectOf(named: z.infer<typeof SessionNamed>): Subject {
  if (typeof named !== "string") return sessionSubject(named.harness, named.native);
  return Subject.parse(`session:${named}`);
}

type Base = "idle" | "working" | "unknown";

interface Streak {
  readonly signature: string;
  readonly count: number;
  /** When the first of the identical records was written. */
  readonly from: number;
}

/** A repeating cycle of activities of one tool: entries of a period of at most this many calls. */
const MAX_CYCLE_PERIOD = 5;

/**
 * The recent tool calls of a session and, for each period k, how long the sequence has repeated
 * itself k calls back. Only calls that name both a tool and a signature take part in a cycle; a
 * call without a signature breaks the sequence rather than being guessed at.
 */
interface Cycle {
  /** The last calls, oldest first, of at most `MAX_CYCLE_PERIOD`. */
  recent: { readonly key: string; readonly at: number }[];
  /** Indexed by k: how many calls in a row have matched the one k calls before. */
  same: number[];
  /** Indexed by k: when the current run of matches for k began. */
  startAt: number[];
}

interface OpenStep {
  readonly action: string;
  readonly kind: "work" | "sleep" | "wait-event";
}

/** The signature of a call, when the host wrote one that can tell one call from another. */
function signatureOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.length === 0 ? undefined : value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "object") return stableJson(value);
  return undefined;
}

/** The moment a repeating cycle of calls began, or undefined while no period of at most 5 repeats enough times. */
function cycleLoopFrom(cycle: Cycle, repeats: number): number | undefined {
  let from: number | undefined;
  for (let period = 1; period <= MAX_CYCLE_PERIOD; period += 1) {
    const same = cycle.same[period] ?? 0;
    if (same <= 0 || same + period < repeats) continue;
    const start = cycle.startAt[period] ?? 0;
    from = from === undefined ? start : Math.min(from, start);
  }
  return from;
}

/** Whether one stuck condition is the one to report over another: stuck before looping, then earlier, then by name. */
function betterCondition(candidate: Reading, current: Reading): boolean {
  const rank = (one: Reading): number => (one.state === "stuck" ? 0 : 1);
  if (rank(candidate) !== rank(current)) return rank(candidate) < rank(current);
  if (candidate.since !== current.since) return candidate.since < current.since;
  return candidate.subject < current.subject;
}

function classifyStep(data: z.infer<typeof StepStarted>): OpenStep["kind"] {
  const { wait, action } = data;
  if (wait !== undefined) {
    if (wait.kind === "timer") return "sleep";
    if (wait.kind === "any") {
      const sources = wait.sources ?? [];
      return sources.length > 0 && sources.every((src) => src.kind === "timer") ? "sleep" : "wait-event";
    }
    if (
      wait.kind === "record" ||
      wait.kind === "request" ||
      wait.kind === "child_run" ||
      wait.kind === "session_turn" ||
      wait.kind === "session_turns"
    ) {
      return "wait-event";
    }
  }
  if (SLEEP_ACTIONS.has(action)) return "sleep";
  if (WAIT_EVENT_ACTIONS.has(action)) return "wait-event";
  return "work";
}

interface Track {
  readonly subject: Subject;
  readonly kind: "session" | "run";
  base: Base;
  /** What the subject was last found doing, held or not; `since` is the moment that changed. */
  shown: Reading["state"];
  /** Whether niwa runs the session and says its turns itself; a session only the history follows is not. */
  managed: boolean;
  since: number;
  last: number;
  stuckAfter?: number;
  streak?: Streak;
  /** The repeating calls of a session. */
  cycle?: Cycle;
  /** The session that owns this one, when it is a child session. */
  parent?: Subject;
  /** The reverse questions of this session that are open. */
  reversed: Set<string>;
  // A run only.
  started: boolean;
  /** The pause of an error or of a script that cannot go on, until it is answered. */
  pause?: { readonly cancelOnly: boolean };
  /** The pause someone asked for, or the deadline that was reached, until the continue that names it. */
  manual?: { readonly id: string; readonly deadline: boolean };
  /** The requests the subject asked that are open, each with whether it is put to the owner. */
  asked: Map<string, boolean>;
  /** The steps of the run that have started and not settled, by key. */
  steps: Map<string, OpenStep>;
  /** The shielded scopes that are open, each with the moment a cancel spared it, once one has. */
  shields: Map<string, number | undefined>;
}

/** A flag the watch wrote and has not closed. */
export interface OpenFlag {
  readonly since: number;
  readonly last: number;
  readonly kind: StuckKind;
}

/** A record the watch should write to bring the journal in line with what it reads. */
export type Transition =
  | { readonly type: "stuck"; readonly data: WatchStuckData }
  | { readonly type: "recovered"; readonly data: WatchRecoveredData };

function isKind(value: string): value is StuckKind {
  return value === "silent" || value === "looping" || value === "shielded-cancel";
}

/** The model: every subject the records have named, and what holds each one. */
export class Model {
  private readonly tracks = new Map<Subject, Track>();
  /** The subjects that ended; a sign of life from one is not a reason to follow it again. */
  private readonly gone = new Set<Subject>();
  private readonly requests = new Map<string, Subject>();
  private readonly sleeps = new Map<string, Subject>();
  private readonly open = new Map<Subject, OpenFlag>();
  /** The nearest parent each subject named, kept after a parent ends so a child bubbles to the nearest live ancestor. */
  private readonly parentLinks = new Map<Subject, Subject>();
  /** The position of the last record applied: a record at or before it was seen already. */
  private seen = 0;

  /**
   * @param floor Silence is counted from the later of a subject's last sign and this moment: the
   * watch cannot say what happened while it was not looking.
   */
  constructor(private floor = 0) {}

  /** From now on, silence is counted from this moment at the earliest. */
  startedAt(moment: number): void {
    this.floor = Math.max(this.floor, moment);
  }

  /** The flags the watch has written and not closed, as its own records say. */
  flags(): ReadonlyMap<Subject, OpenFlag> {
    return this.open;
  }

  /** The subject that created an open request, if currently tracked. */
  subjectOfRequest(id: string): Subject | undefined {
    return this.requests.get(id);
  }

  /** The subject that requested a timer sleep key, if currently tracked. */
  subjectOfSleep(key: string): Subject | undefined {
    return this.sleeps.get(key);
  }

  /** Fold one record. Records are applied in the order they were committed; one seen before is passed over. */
  apply(row: StoredRecord): void {
    if (row.seq <= this.seen) return;
    this.seen = row.seq;
    const at = row.at as number;
    this.fold(row, at);
    // A subject that is now in another state has been in it since this record.
    for (const track of this.tracks.values()) {
      const state = this.heldState(track) ?? track.base;
      if (state !== track.shown) {
        track.shown = state;
        track.since = at;
      }
    }
  }

  private fold(row: StoredRecord, at: number): void {
    switch (row.type as string) {
      case "session.started": {
        const data = Started.safeParse(row.data);
        if (!data.success) return;
        const track = this.revive(sessionSubjectOf(data.data.session), "session", at);
        track.managed = true;
        track.base = "idle";
        track.last = at;
        if (data.data.stuckAfter !== undefined) track.stuckAfter = data.data.stuckAfter;
        this.setParent(track, this.parentOf(data.data.parentSession));
        return;
      }
      case "session.turn-started": {
        const data = OfSession.safeParse(row.data);
        if (!data.success) return;
        const track = this.revive(sessionSubjectOf(data.data.session), "session", at);
        track.managed = true;
        this.become(track, "working", at);
        this.clearRepeat(track);
        return;
      }
      case "session.turn-ended": {
        const data = TurnEnded.safeParse(row.data);
        if (!data.success) return;
        const track = this.known(sessionSubjectOf(data.data.session));
        if (track === undefined) return;
        this.become(track, data.data.how === "unknown" ? "unknown" : "idle", at);
        this.clearRepeat(track);
        return;
      }
      case "session.activity": {
        const data = Activity.safeParse(row.data);
        if (!data.success) return;
        const track = this.known(sessionSubjectOf(data.data.session)) ?? this.create(sessionSubjectOf(data.data.session), "session", at);
        if (track === undefined) return;
        if (track.base !== "working") this.become(track, "working", at);
        track.last = at;
        const parent = this.parentOf(data.data.parentSession);
        if (parent !== undefined) this.setParent(track, parent);
        // Only a call of a tool with a signature names an operation that can repeat; any other sign of life is just that.
        if (data.data.tool !== undefined) {
          const sig = signatureOf(data.data.sig);
          if (sig === undefined) track.cycle = undefined;
          else this.cycle(track, stableJson([data.data.tool, sig]), at);
        }
        return;
      }
      case "session.progress": {
        const data = OfSession.safeParse(row.data);
        if (!data.success) return;
        const subject = sessionSubjectOf(data.data.session);
        const track = this.known(subject) ?? this.create(subject, "session", at);
        if (track === undefined) return;
        if (track.base !== "working") this.become(track, "working", at);
        track.last = at;
        this.clearRepeat(track);
        return;
      }
      case "session.ended": {
        const data = OfSession.safeParse(row.data);
        if (data.success) this.end(sessionSubjectOf(data.data.session));
        return;
      }
      case "history.session.ended": {
        const data = HistoryEnded.safeParse(row.data);
        if (!data.success) return;
        const subject = sessionSubjectOf(data.data.session);
        // A quiet transcript only suggests that a session niwa runs is over: it says so itself.
        if (this.tracks.get(subject)?.managed === true && data.data.certainty !== "exact") return;
        this.end(subject);
        return;
      }
      case "history.session.unwatched": {
        const data = OfSession.safeParse(row.data);
        if (!data.success) return;
        const subject = sessionSubjectOf(data.data.session);
        // The history was the only source of a session niwa does not run: with it gone there is nothing to measure.
        // A session niwa runs goes on being read from its own records.
        if (this.tracks.get(subject)?.managed === false) this.end(subject);
        return;
      }
      case "history.session.seen": {
        const data = OfSession.safeParse(row.data);
        if (!data.success) return;
        const subject = sessionSubjectOf(data.data.session);
        if (this.tracks.has(subject)) return;
        this.revive(subject, "session", at).base = "unknown";
        return;
      }
      case "history.session.paused": {
        const data = OfSession.safeParse(row.data);
        if (!data.success) return;
        const track = this.known(sessionSubjectOf(data.data.session));
        // A quiet transcript says nothing of a turn niwa runs: the turn is open until it ends.
        if (track === undefined || track.managed) return;
        this.become(track, "idle", at);
        this.clearRepeat(track);
        return;
      }
      case "git.head.moved": {
        const data = HeadMoved.safeParse(row.data);
        // A moved head is progress for whoever it can be attributed to: the session it names, or
        // the run whose handler wrote it.
        const track =
          data.success && data.data.session !== undefined
            ? this.known(sessionSubjectOf(data.data.session))
            : this.ofActor(row);
        if (track === undefined) return;
        track.last = at;
        this.clearRepeat(track);
        return;
      }
      case "workflow.run.requested": {
        const data = OfRun.safeParse(row.data);
        if (!data.success) return;
        const track = this.revive(runSubject(data.data.run), "run", at);
        // An attempt at the script begins: nothing of the one before holds.
        this.release(track);
        track.base = "idle";
        track.started = false;
        track.pause = undefined;
        track.manual = undefined;
        this.clearRepeat(track);
        track.shields.clear();
        return;
      }
      case "workflow.run.started": {
        const data = OfRun.safeParse(row.data);
        if (!data.success) return;
        const track = this.revive(runSubject(data.data.run), "run", at);
        track.started = true;
        this.become(track, "working", at);
        return;
      }
      case "workflow.run.finished":
      case "workflow.run.superseded": {
        const data = OfRun.safeParse(row.data);
        if (data.success) this.end(runSubject(data.data.run));
        return;
      }
      case "workflow.run.paused": {
        const data = Paused.safeParse(row.data);
        const track = data.success ? this.attemptOf(row, data.data.run) : undefined;
        if (track === undefined || !data.success) return;
        track.pause = { cancelOnly: data.data.choices?.join() === "cancel" };
        track.last = at;
        return;
      }
      case "workflow.run.pause-requested": {
        const data = PauseRequested.safeParse(row.data);
        const track = data.success ? this.tracks.get(runSubject(data.data.run)) : undefined;
        if (track === undefined || !data.success) return;
        track.manual = { id: String(row.id), deadline: data.data.kind === "deadline" };
        track.last = at;
        return;
      }
      case "workflow.run.continued": {
        const data = Continued.safeParse(row.data);
        const track = data.success ? this.tracks.get(runSubject(data.data.run)) : undefined;
        if (track === undefined || !data.success) return;
        // It frees the pause it names: a hold shares the record, and a later pause is not the one that was released.
        if (track.manual?.id === data.data.pause) track.manual = undefined;
        track.last = at;
        return;
      }
      case "workflow.run.log": {
        const data = OfRun.safeParse(row.data);
        const track = data.success ? this.attemptOf(row, data.data.run) : undefined;
        if (track !== undefined) track.last = at;
        return;
      }
      case "workflow.phase.entered":
      case "workflow.phase.left": {
        const data = OfRun.safeParse(row.data);
        const track = data.success ? this.attemptOf(row, data.data.run) : undefined;
        if (track === undefined) return;
        // A script that moves to another phase is getting somewhere: what it repeated before is not a loop.
        track.last = at;
        this.clearRepeat(track);
        return;
      }
      case "workflow.scope.opened": {
        const data = Scope.safeParse(row.data);
        if (!data.success) return;
        const track = this.known(runSubject(data.data.run));
        if (track === undefined) return;
        if (data.data.shield === true && !track.shields.has(data.data.scope)) track.shields.set(data.data.scope, undefined);
        track.last = at;
        return;
      }
      case "workflow.scope.closed": {
        const data = Scope.safeParse(row.data);
        if (!data.success) return;
        const track = this.known(runSubject(data.data.run));
        if (track === undefined) return;
        track.shields.delete(data.data.scope);
        track.last = at;
        return;
      }
      case "workflow.step.started": {
        const data = StepStarted.safeParse(row.data);
        if (!data.success) return;
        const track = this.known(runSubject(data.data.run));
        if (track === undefined) return;
        track.last = at;
        const kind = classifyStep(data.data);
        track.steps.set(data.data.key, { action: data.data.action, kind });
        // Internal coordination steps and sleeps are signs of life: they are not the script repeating a call.
        if (
          kind !== "sleep" &&
          !INTERNAL_STEP.test(data.data.key) &&
          !INTERNAL_ACTIONS.has(data.data.action)
        ) {
          this.repeat(track, stableJson([data.data.action, data.data.input ?? null]), at);
        }
        return;
      }
      case "workflow.step.settled": {
        const data = StepSettled.safeParse(row.data);
        const track = data.success ? this.known(runSubject(data.data.run)) : undefined;
        if (track === undefined || !data.success) return;
        track.steps.delete(data.data.key);
        track.last = at;
        return;
      }
      case "workflow.step.reused": {
        const data = OfRun.safeParse(row.data);
        const track = data.success ? this.known(runSubject(data.data.run)) : undefined;
        if (track !== undefined) track.last = at;
        return;
      }
      case "workflow.step.stopped": {
        const data = StepsStopped.safeParse(row.data);
        const track = data.success ? this.known(runSubject(data.data.run)) : undefined;
        if (track === undefined || !data.success) return;
        // The steps it holds are over, whether or not an outcome is ever written for them.
        const { prefixes = [], except = [] } = data.data;
        for (const key of [...track.steps.keys()]) {
          if (prefixes.some((prefix) => keyUnder(key, prefix)) && !except.some((spared) => keyUnder(key, spared))) track.steps.delete(key);
        }
        // A cancel names the open shields it spares in `except`: those are the scopes that go on past it.
        for (const scope of data.data.except ?? []) {
          if (track.shields.has(scope) && track.shields.get(scope) === undefined) track.shields.set(scope, at);
        }
        track.last = at;
        return;
      }
      case "workflow.step.resolved": {
        const data = StepResolved.safeParse(row.data);
        const track = data.success ? this.known(runSubject(data.data.run)) : undefined;
        if (track === undefined || !data.success) return;
        // A retry, skip, or recheck answers the pause of the run.
        if (data.data.choice !== "cancel") track.pause = undefined;
        track.last = at;
        return;
      }
      case "request.created": {
        const data = RequestMade.safeParse(row.data);
        if (!data.success) return;
        const from = data.data.from;
        const subject =
          from?.kind === "session" && from.harness !== undefined && from.id !== undefined
            ? trySessionSubject(from.harness, from.id)
            : from?.kind === "client" && from.id !== undefined && from.id.startsWith("run:")
              ? tryRunSubject(from.id.slice("run:".length))
              : this.ofActor(row)?.subject;
        const track = subject === undefined ? undefined : this.tracks.get(subject);
        if (subject === undefined) return;
        this.requests.set(data.data.id, subject);
        // Only a question to the owner waits for a person; one to a session or another address waits for what answers it.
        track?.asked.set(data.data.id, data.data.to.kind === "owner");
        return;
      }
      case "request.answered":
      case "request.cancelled":
      case "request.expired": {
        const data = OfRequest.safeParse(row.data);
        if (!data.success) return;
        const subject = this.requests.get(data.data.id);
        this.requests.delete(data.data.id);
        const track = subject === undefined ? undefined : this.tracks.get(subject);
        if (track === undefined) return;
        track.asked.delete(data.data.id);
        track.last = at;
        return;
      }
      case "session.reverse.asked":
      case "session.reverse-asked": {
        const data = ReverseAsked.safeParse(row.data);
        if (!data.success) return;
        const track = this.known(sessionSubjectOf(data.data.session));
        if (track === undefined) return;
        // A question the session's grant or its memory of an answer settles is not one a person waits on.
        if (data.data.route !== undefined && data.data.route !== "starter") {
          track.last = at;
          return;
        }
        track.reversed.add(data.data.id);
        return;
      }
      case "session.reverse.answered":
      case "session.reverse.cancelled":
      case "session.reverse-answered":
      case "session.reverse-cancelled": {
        const data = Reverse.safeParse(row.data);
        if (!data.success) return;
        const track = this.known(sessionSubjectOf(data.data.session));
        if (track === undefined) return;
        track.reversed.delete(data.data.id);
        track.last = at;
        return;
      }
      case "timer.sleep.requested": {
        const data = OfKey.safeParse(row.data);
        if (!data.success) return;
        const run = actorRunId(row.actor) ?? data.data.key.split(":")[0];
        const track = run === undefined ? undefined : this.known(runSubject(run));
        if (track === undefined) return;
        this.sleeps.set(data.data.key, track.subject);
        return;
      }
      case "timer.slept": {
        const data = OfKey.safeParse(row.data);
        if (!data.success) return;
        const subject = this.sleeps.get(data.data.key);
        this.sleeps.delete(data.data.key);
        const track = subject === undefined ? undefined : this.tracks.get(subject);
        if (track === undefined) return;
        track.last = at;
        return;
      }
      case "watch.stuck": {
        const data = Stuck.safeParse(row.data);
        if (data.success && isKind(data.data.kind)) {
          this.open.set(data.data.subject, { since: data.data.since, last: data.data.last, kind: data.data.kind });
        }
        return;
      }
      case "watch.recovered": {
        const data = Flag.safeParse(row.data);
        if (!data.success) return;
        const flag = this.open.get(data.data.subject);
        // It closes the flag it names, not a newer one for the same subject.
        if (flag !== undefined && flag.since === data.data.since && flag.kind === data.data.kind) {
          this.open.delete(data.data.subject);
        }
        return;
      }
      default:
        return;
    }
  }

  /** What every followed subject is doing at `now`, by subject. */
  readings(now: number, settings: Settings = DEFAULT_SETTINGS): Reading[] {
    return [...this.effectiveReadings(now, settings).values()].sort((a, b) => (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0));
  }

  /** What one subject is doing at `now`; undefined for a subject the model does not follow. */
  readingOf(subject: Subject, now: number, settings: Settings = DEFAULT_SETTINGS): Reading | undefined {
    return this.effectiveReadings(now, settings).get(subject);
  }

  /**
   * The readings of every subject, with the condition of a child session bubbled to its nearest
   * live parent: a child is not alerted on its own, and the parent carries what holds it. A child
   * that has its own benign state keeps it; one that would be stuck or looping is read as its base
   * or held state. A child with no live parent is an orphan: what holds it is read as its own.
   */
  private effectiveReadings(now: number, settings: Settings): Map<Subject, Reading> {
    const children = new Map<Subject, Track[]>();
    const parents = new Map<Track, Subject | undefined>();
    for (const track of this.tracks.values()) {
      const parent = this.liveParentOf(track);
      parents.set(track, parent);
      if (parent === undefined) continue;
      const list = children.get(parent) ?? [];
      list.push(track);
      children.set(parent, list);
    }
    const own = new Map<Track, Reading>();
    for (const track of this.tracks.values()) {
      own.set(track, this.reading(track, now, settings));
    }
    const done = new Map<Track, { readonly condition?: Reading; readonly final: Reading }>();
    const visiting = new Set<Track>();
    const resolve = (track: Track): { readonly condition?: Reading; readonly final: Reading } => {
      const cached = done.get(track);
      if (cached !== undefined) return cached;
      const ownReading = own.get(track) ?? this.benignReading(track);
      if (visiting.has(track)) return { final: ownReading };
      visiting.add(track);
      let condition: Reading | undefined = ownReading.kind === undefined ? undefined : ownReading;
      for (const child of children.get(track.subject) ?? []) {
        const candidate = resolve(child).condition;
        if (candidate === undefined) continue;
        const bubbled: Reading = { ...candidate, subject: track.subject };
        if (condition === undefined || betterCondition(bubbled, condition)) condition = bubbled;
      }
      const final = parents.get(track) !== undefined ? (condition === undefined ? ownReading : this.benignReading(track)) : (condition ?? ownReading);
      const result = { ...(condition === undefined ? {} : { condition }), final };
      visiting.delete(track);
      done.set(track, result);
      return result;
    };
    const readings = new Map<Subject, Reading>();
    for (const track of this.tracks.values()) readings.set(track.subject, resolve(track).final);
    return readings;
  }

  /** A child's own state, without the stuck or looping condition that belongs to its parent. */
  private benignReading(track: Track): Reading {
    return { subject: track.subject, state: this.heldState(track) ?? track.base, since: track.since, last: track.last };
  }

  private reading(track: Track, now: number, settings: Settings): Reading {
    const shape = (state: Reading["state"], since: number, kind?: StuckKind): Reading => ({
      subject: track.subject,
      state,
      since,
      last: track.last,
      ...(kind === undefined ? {} : { kind }),
    });

    // A run whose cancel spared a shielded scope that is still open past the grace is not stopping.
    const spared = [...track.shields.values()].filter((at): at is number => at !== undefined && now - at >= settings.shieldGrace);
    if (spared.length > 0) return shape("stuck", Math.min(...spared), "shielded-cancel");

    const held = this.heldState(track);
    if (held !== undefined) return shape(held, track.since);
    if (track.base !== "working") return shape(track.base, track.since);

    const repeats = track.kind === "run" ? settings.loopRepeats : settings.sessionLoopRepeats;
    if (track.kind === "run") {
      if (track.streak !== undefined && track.streak.count >= repeats) return shape("looping", track.streak.from, "looping");
    } else {
      const from = track.cycle === undefined ? undefined : cycleLoopFrom(track.cycle, repeats);
      if (from !== undefined) return shape("looping", from, "looping");
    }

    const quiet = settings.silentAfter;
    const allowed = track.stuckAfter ?? quiet;
    // A silence the watch flagged lasts until a sign of life: it is not counted again from a later floor.
    // A flag bubbled from a child carries the child's last sign and condition start, so it is not this
    // track's own flag unless it is no earlier than this track could have been flagged by itself.
    const flagged = this.open.get(track.subject);
    const ownFlag =
      flagged !== undefined && flagged.kind === "silent" && flagged.last === track.last && flagged.since >= track.last + allowed
        ? flagged
        : undefined;
    // Time the watch was not looking does not count as quiet.
    const lastSign = Math.max(track.last, this.floor);
    const ownSince = lastSign + allowed;
    if (now - lastSign >= allowed) return shape("stuck", ownFlag === undefined ? ownSince : Math.min(ownSince, ownFlag.since), "silent");
    if (ownFlag !== undefined) return shape("stuck", ownFlag.since, "silent");
    return shape("working", track.since);
  }

  /** What holds a subject that would otherwise be working: a question to a person, a paused run, a sleep, a wait. */
  private heldState(track: Track): Reading["state"] | undefined {
    const reversed = track.reversed.size > 0;
    const asked = track.asked.size > 0 || reversed;
    const person = reversed || [...track.asked.values()].includes(true);
    if (track.kind === "session") {
      if (!asked || track.base === "unknown") return undefined;
      return person ? "waiting-human" : "waiting-event";
    }
    if (!track.started) return track.base === "idle" ? "idle" : undefined;
    // A deadline that was reached pauses the run from that moment; a pause someone asked for, when the run reaches a boundary.
    if (track.manual?.deadline === true) return "waiting-human";
    if (track.pause !== undefined) return "waiting-human";
    if (person) return "waiting-human";

    let hasWork = false;
    let hasEventWait = false;
    let hasSleep = false;
    for (const step of track.steps.values()) {
      if (step.kind === "work") hasWork = true;
      else if (step.kind === "wait-event") hasEventWait = true;
      else hasSleep = true;
    }

    if (track.manual !== undefined && !hasWork) return "waiting-human";
    if (hasWork) return undefined;
    if (asked || hasEventWait) return "waiting-event";
    if (hasSleep) return "sleeping";
    return undefined;
  }

  private create(subject: Subject, kind: Track["kind"], at: number): Track | undefined {
    if (this.gone.has(subject)) return undefined;
    const track: Track = {
      subject,
      kind,
      base: "idle",
      managed: false,
      shown: "idle",
      since: at,
      last: at,
      started: kind === "session",
      reversed: new Set(),
      asked: new Map(),
      steps: new Map(),
      shields: new Map(),
    };
    this.tracks.set(subject, track);
    return track;
  }

  /** The session a `parentSession` field names, when it names one. */
  private parentOf(value: unknown): Subject | undefined {
    if (value === undefined || value === null) return undefined;
    const parsed = SessionNamed.safeParse(value);
    return parsed.success ? sessionSubjectOf(parsed.data) : undefined;
  }

  /** Record the parent of a subject, keeping it after the parent ends so its children find a live ancestor. */
  private setParent(track: Track, parent: Subject | undefined): void {
    const previous = this.parentLinks.get(track.subject);
    track.parent = parent;
    if (parent === undefined) this.parentLinks.delete(track.subject);
    else this.parentLinks.set(track.subject, parent);
    if (previous !== undefined && previous !== parent && !this.tracks.has(previous)) this.pruneParentLinks();
  }

  /** The nearest ancestor of a subject that is still followed, if one is. */
  private liveParentOf(track: Track): Subject | undefined {
    const seen = new Set<Subject>([track.subject]);
    let parent = track.parent;
    while (parent !== undefined && !seen.has(parent)) {
      if (this.tracks.has(parent)) return parent;
      seen.add(parent);
      parent = this.parentLinks.get(parent);
    }
    return undefined;
  }

  /** The track of a subject that begins or begins again: a start or a new turn is a reason to follow it. */
  private revive(subject: Subject, kind: Track["kind"], at: number): Track {
    this.gone.delete(subject);
    const track = this.tracks.get(subject) ?? this.create(subject, kind, at);
    if (track === undefined) throw new Error(`the subject ${subject} could not be followed`);
    track.last = Math.max(track.last, at);
    return track;
  }

  private known(subject: Subject): Track | undefined {
    return this.tracks.get(subject);
  }

  /** The track of the run a record is about, unless another run wrote it. */
  private attemptOf(row: StoredRecord, run: string): Track | undefined {
    const track = this.tracks.get(runSubject(run));
    if (track === undefined) return undefined;
    const actorRun = actorRunId(row.actor);
    if (actorRun !== undefined && actorRun !== run) return undefined;
    return track;
  }

  /** Clear open steps and timers for a run attempt before starting fresh. */
  private release(track: Track): void {
    track.steps.clear();
    for (const [key, owner] of this.sleeps) if (owner === track.subject) this.sleeps.delete(key);
  }

  /** The run whose actor wrote a record, when one did. */
  private ofActor(row: StoredRecord): Track | undefined {
    const run = actorRunId(row.actor);
    return run === undefined ? undefined : this.tracks.get(runSubject(run));
  }

  private become(track: Track, base: Base, at: number): void {
    track.base = base;
    track.last = at;
  }

  /** Note one call of a tool in a session, and whether the recent calls repeat with a period of at most five. */
  private cycle(track: Track, key: string, at: number): void {
    const cycle =
      track.cycle ??
      { recent: [], same: Array<number>(MAX_CYCLE_PERIOD + 1).fill(0), startAt: Array<number>(MAX_CYCLE_PERIOD + 1).fill(0) };
    track.cycle = cycle;
    for (let period = 1; period <= MAX_CYCLE_PERIOD; period += 1) {
      const previous = cycle.recent[cycle.recent.length - period];
      if (previous !== undefined && previous.key === key) {
        if ((cycle.same[period] ?? 0) === 0) cycle.startAt[period] = previous.at;
        cycle.same[period] = (cycle.same[period] ?? 0) + 1;
      } else {
        cycle.same[period] = 0;
        cycle.startAt[period] = 0;
      }
    }
    cycle.recent.push({ key, at });
    if (cycle.recent.length > MAX_CYCLE_PERIOD) cycle.recent.shift();
  }

  private clearRepeat(track: Track): void {
    track.streak = undefined;
    track.cycle = undefined;
  }

  private repeat(track: Track, signature: string, at: number): void {
    const streak = track.streak;
    track.streak =
      streak !== undefined && streak.signature === signature
        ? { signature, count: streak.count + 1, from: streak.from }
        : { signature, count: 1, from: at };
  }

  private end(subject: Subject): void {
    this.tracks.delete(subject);
    this.gone.add(subject);
    for (const [key, owner] of this.requests) if (owner === subject) this.requests.delete(key);
    for (const [key, owner] of this.sleeps) if (owner === subject) this.sleeps.delete(key);
    this.pruneParentLinks();
  }

  /** Forget the links of ended subjects that no live descendant still walks through. */
  private pruneParentLinks(): void {
    const needed = new Set<Subject>();
    for (const track of this.tracks.values()) {
      const seen = new Set<Subject>([track.subject]);
      let parent = track.parent;
      while (parent !== undefined && !seen.has(parent)) {
        if (this.tracks.has(parent)) break;
        needed.add(parent);
        seen.add(parent);
        parent = this.parentLinks.get(parent);
      }
    }
    for (const subject of [...this.parentLinks.keys()]) {
      if (!needed.has(subject) && !this.tracks.has(subject)) this.parentLinks.delete(subject);
    }
  }
}

/**
 * The records to write so that the flags in the journal say what the readings say: close a flag whose
 * condition is over or changed, open one for a subject that is stuck or looping and has none.
 */
export function transitions(flags: ReadonlyMap<Subject, OpenFlag>, readings: readonly Reading[]): Transition[] {
  const wanted = new Map<Subject, Reading & { kind: StuckKind }>();
  for (const reading of readings) if (reading.kind !== undefined) wanted.set(reading.subject, { ...reading, kind: reading.kind });

  const closing: Transition[] = [];
  for (const [subject, flag] of flags) {
    const now = wanted.get(subject);
    if (now === undefined || now.kind !== flag.kind || now.since !== flag.since) {
      closing.push({ type: "recovered", data: { subject, since: flag.since, kind: flag.kind } });
    }
  }

  const opening: Transition[] = [];
  for (const [subject, reading] of wanted) {
    const flag = flags.get(subject);
    if (flag === undefined || flag.kind !== reading.kind || flag.since !== reading.since) {
      opening.push({ type: "stuck", data: { subject, since: reading.since, last: reading.last, kind: reading.kind } });
    }
  }
  return [...closing, ...opening];
}
