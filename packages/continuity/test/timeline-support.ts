/**
 * Deterministic timeline harness for the Continuity verification suite.
 *
 * Every scenario runs the real Continuity plugin inside a real Niwa host over `baseStack`
 * (`sessions` included, `openBoxes()` sandbox), with fixture sessions played by `actorHarness`
 * through `hybridHarnessRouter`, a `TimelineRunner` virtual clock, and a real registered Git root
 * plus managed worktree for scope verification. No production module is stubbed.
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { actionName } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import {
  Scoreboard,
  TimelineRunner,
  actorHarness,
  baseStack,
  createNiwa,
  git,
  hybridHarnessRouter,
  openBoxes,
  tempHome,
  testClock,
} from "@niwa-labs/niwa/testing";
import type {
  ActorFunction,
  ActorHarness,
  Host,
  HybridHarnessRouter,
  TestClock,
} from "@niwa-labs/niwa/testing";

import {
  canonicalFactKey,
  continuityPlugin,
  defaultDeterministicExtractor,
} from "../src/index.ts";
import type {
  ContinuityController,
  DistillExtractor,
  ExtractedCapsuleDraft,
} from "../src/index.ts";

export type ScenarioKind = "working" | "holdout";

export type TimelineHarnessBinding = HybridHarnessRouter["bindings"][number];
type RouterBinding = TimelineHarnessBinding;

export interface WorkdayScenarioOptions {
  /** Route the observer role to this binding instead of the deterministic observer actor. */
  readonly observerBinding?: TimelineHarnessBinding;
  /** Real live invocation marker; requires explicit NIWA_LIVE=1 and an injected observer binding. */
  readonly live?: boolean;
}

export interface ObserverSessionStart {
  readonly harness: string;
  readonly native: string;
  readonly effort: string | undefined;
}

export interface ScenarioSpec {
  readonly kind: ScenarioKind;
  readonly suite: "working" | "holdout";
  readonly start: number;
  readonly rootName: string;
  readonly title: string;
  readonly goal: string;
  readonly factLine: string;
  readonly conditionLine: string;
  readonly conflictFactLine: string;
  readonly resolutionFactLine: string;
  readonly postRestartMarker: string;
  readonly observerEffort: "low" | "high" | undefined;
  readonly expectedEffort: "low" | "high";
  readonly maxConcurrent: number;
  readonly afterMs: number;
  readonly concurrencyJobs: number;
  readonly concurrencyLimit: number;
  readonly expectedFact: {
    readonly subject: string;
    readonly key: string;
    readonly context: string;
    readonly value: string;
  };
  readonly observerCondition: Readonly<Record<string, unknown>>;
  readonly childPlan: readonly MainTurnPlan[];
  readonly pauseMinutes: number;
  readonly restartsBeforeFirstCapsule: boolean;
}

interface MainTurnPlan {
  readonly turn: number;
  readonly children: readonly ChildPlan[];
}

interface ChildPlan {
  readonly native: string;
  readonly kind: "coder" | "short";
  readonly prompt: string;
  readonly children?: readonly string[];
}

const MINUTE = 60_000;

export const SCENARIO_SPECS: Readonly<Record<ScenarioKind, ScenarioSpec>> = {
  working: {
    kind: "working",
    suite: "working",
    start: Date.UTC(2026, 11, 1, 9, 0, 0),
    rootName: "atlas-core",
    title: "Relay service rollout",
    goal: "Ship the relay service rollout with a verified snapshot ledger",
    factLine: "FACT[schema/version@prod]=v1 (reported)",
    conditionLine: "RETURN_IF[fact:parity/state@staging=passed]: Return when parity state on staging is passed.",
    conflictFactLine: "FACT[schema/version@prod]=v2 (verified)",
    resolutionFactLine: "FACT[parity/state@staging]=passed (verified)",
    postRestartMarker: "After restart: continue the rollout with the verified ledger",
    observerEffort: undefined,
    expectedEffort: "low",
    maxConcurrent: 2,
    afterMs: 240_000,
    concurrencyJobs: 4,
    concurrencyLimit: 2,
    expectedFact: { subject: "schema", key: "version", context: "prod", value: "v1" },
    observerCondition: {
      intent: "return",
      subject: "parity",
      key: "state",
      context: "staging",
      value: "passed",
      ambiguous: false,
      ownerVoiced: true,
    },
    childPlan: [
      {
        turn: 1,
        children: [
          { native: "coder-a", kind: "coder", prompt: "GOAL: Refactor storage engine internals. FACT[schema/version@prod]=v2 (verified)", children: ["short-3", "short-4"] },
          { native: "coder-b", kind: "coder", prompt: "GOAL: Execute staging checks. FACT[parity/state@staging]=passed (verified)", children: ["short-5"] },
          { native: "short-1", kind: "short", prompt: "Audit widget 1 layout in isolation." },
          { native: "short-2", kind: "short", prompt: "Audit widget 2 layout in isolation." },
        ],
      },
      {
        turn: 2,
        children: [
          { native: "short-6", kind: "short", prompt: "Audit widget 6 layout in isolation." },
          { native: "short-7", kind: "short", prompt: "Audit widget 7 layout in isolation." },
          { native: "short-8", kind: "short", prompt: "Audit widget 8 layout in isolation." },
        ],
      },
      { turn: 3, children: [] },
      {
        turn: 4,
        children: [
          { native: "short-9", kind: "short", prompt: "Audit widget 9 layout in isolation." },
          { native: "short-10", kind: "short", prompt: "Audit widget 10 layout in isolation." },
        ],
      },
    ],
    pauseMinutes: 10,
    restartsBeforeFirstCapsule: false,
  },
  holdout: {
    kind: "holdout",
    suite: "holdout",
    start: Date.UTC(2027, 0, 12, 14, 0, 0),
    rootName: "beacon-core",
    title: "Beacon staging cutover",
    goal: "Cut over the beacon staging pipeline with sealed artifacts",
    factLine: "FACT[release/mode@staging]=blue (reported)",
    conditionLine: "RETURN_IF[artifact:release/candidate=passed]: Return when the release candidate passes",
    conflictFactLine: "FACT[release/mode@staging]=green (verified)",
    resolutionFactLine: "ARTIFACT[release/candidate]=passed",
    postRestartMarker: "After restart: cut over the staging pipeline",
    observerEffort: "high",
    expectedEffort: "high",
    maxConcurrent: 3,
    afterMs: 240_000,
    concurrencyJobs: 6,
    concurrencyLimit: 3,
    expectedFact: { subject: "release", key: "mode", context: "staging", value: "blue" },
    observerCondition: {
      intent: "return",
      artifactRef: "release/candidate",
      artifactState: "passed",
      ambiguous: false,
      ownerVoiced: true,
    },
    childPlan: [
      {
        turn: 1,
        children: [
          {
            native: "coder-a",
            kind: "coder",
            prompt: "GOAL: Refactor storage engine internals. FACT[release/mode@staging]=green (verified)",
            children: ["short-3", "short-4", "short-5", "short-6"],
          },
          { native: "short-1", kind: "short", prompt: "Audit widget 1 layout in isolation." },
        ],
      },
      {
        turn: 2,
        children: [
          {
            native: "coder-b",
            kind: "coder",
            prompt: "GOAL: Execute staging checks. ARTIFACT[release/candidate]=passed",
            children: ["short-7", "short-8", "short-9", "short-10"],
          },
          { native: "short-2", kind: "short", prompt: "Audit widget 2 layout in isolation." },
        ],
      },
    ],
    pauseMinutes: 12,
    restartsBeforeFirstCapsule: true,
  },
};

function promptOf(text: string): never {
  return { sections: [{ id: "prompt", tier: "volatile", text }] } as never;
}

async function gitCommand(cwd: string, args: readonly string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`git ${args.join(" ")} failed with status ${String(code)}: ${stderr || stdout}`);
  }
  return stdout;
}

async function createFixtureRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "niwa-timeline-repo-"));
  await gitCommand(repo, ["init", "-b", "main"]);
  await gitCommand(repo, ["config", "user.name", "Timeline Fixture"]);
  await gitCommand(repo, ["config", "user.email", "fixture@example.invalid"]);
  await writeFile(join(repo, "README.md"), "timeline fixture\n", "utf8");
  await gitCommand(repo, ["add", "README.md"]);
  await gitCommand(repo, ["commit", "-m", "seed fixture"]);
  return repo;
}

async function hostAction<O>(host: Host, name: string, input: unknown): Promise<O> {
  return (await host.call(actionName(name), input as never)) as O;
}

/** Let queued microtasks and real-time zero-delay timers drain without moving virtual time. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/**
 * Advance the virtual clock to `target`, jumping from due moment to due moment and letting the
 * event loop drain between callbacks so async actor and plugin continuations can schedule work.
 */
export async function drainTo(
  clock: TestClock,
  target: number,
  options?: { readonly maxSteps?: number },
): Promise<void> {
  const maxSteps = options?.maxSteps ?? 6_000;
  const failuresBefore = clock.failures().length;
  let steps = 0;
  for (;;) {
    await flush();
    const next = clock.nextDueAt();
    if (next === undefined || next > target) break;
    steps += 1;
    if (steps > maxSteps) {
      throw new Error(`drainTo exceeded ${String(maxSteps)} steps at virtual ${String(clock.now())} (target ${String(target)})`);
    }
    await clock.advance(Math.max(0, next - clock.now()));
  }
  await flush();
  if (clock.now() < target) await clock.advance(target - clock.now());
  await flush();
  const failures = clock.failures().slice(failuresBefore);
  if (failures.length > 0) throw failures[0]!;
}

// -------------------------------------------------------------------------------------------------
// Database row shapes used by the metric queries.
// -------------------------------------------------------------------------------------------------

interface SourceRow {
  readonly id: string;
  readonly scope: string;
  readonly installation: string;
  readonly nativeId: string;
  readonly incarnation: string;
  readonly origin: string;
  readonly kind: string;
  readonly protected: number;
  readonly humanTouched: number;
  readonly parentId: string | null;
  readonly generation: number;
  readonly head: number;
  readonly covered: number;
  readonly state: string;
  readonly prefixHash: string | null;
}

interface CapsuleRow {
  readonly id: string;
  readonly sourceId: string;
  readonly lo: number;
  readonly hi: number;
  readonly path: string;
  readonly quality: string;
  readonly extractor: string;
  readonly createdAt: number;
  readonly previousId: string | null;
  readonly handoffJson: string;
}

interface LinkRow {
  readonly streamId: string;
  readonly kind: string;
  readonly ref: string;
  readonly disposition: string;
}

interface WorkstreamRow {
  readonly id: string;
  readonly scope: string;
  readonly title: string;
  readonly goal: string;
  readonly state: string;
}

interface PointRow {
  readonly id: string;
  readonly capsuleId: string | null;
  readonly kind: string;
  readonly body: string;
  readonly factJson: string | null;
  readonly status: string;
}

interface SignalRow {
  readonly id: string;
  readonly detector: string;
  readonly subject: string;
  readonly state: string;
  readonly streamId: string;
  readonly viewJson: string;
}

interface TriggerRow {
  readonly id: string;
  readonly streamId: string;
  readonly intent: string;
  readonly state: string;
  readonly conditionJson: string;
}

interface SessionEntry {
  readonly ref: string;
  readonly installation: string;
  readonly nativeId: string;
  readonly parent: string | null;
  readonly isSubagent: boolean;
}

function parseSessionRef(ref: string): { installation: string; nativeId: string } {
  const at = ref.indexOf(" ");
  if (at <= 0) return { installation: "", nativeId: ref };
  return { installation: ref.slice(0, at), nativeId: ref.slice(at + 1) };
}

/**
 * Keep fixture actor sessions alive across a host restart: the sessions module disposes harness
 * control sides on host shutdown, but the harness process is the live counterpart of the host and
 * must survive a hard host restart in these scenarios.
 */
function keepActorSessionsAlive(binding: RouterBinding): RouterBinding {
  if (binding.control === undefined || binding.control.dispose === undefined) return binding;
  const { dispose: _dispose, ...control } = binding.control;
  return { ...binding, control };
}

/**
 * Capture committed `session.started` records for the observer role. This is host journal
 * evidence of which observer session was launched with which effort, independent of any actor
 * implementation, so it works for deterministic, injected offline, and live harness bindings.
 */
function timelineSessionRecorder(observerStarts: ObserverSessionStart[]) {
  return plugin("timeline-session-evidence", (api) => {
    api.onCommit((records) => {
      for (const rec of records) {
        if (rec.type !== "session.started") continue;
        const data = rec.data as {
          readonly session?: unknown;
          readonly effort?: unknown;
        };
        const session = data.session;
        if (typeof session !== "string") continue;
        const at = session.indexOf(" ");
        const harness = at > 0 ? session.slice(0, at) : session;
        const native = at > 0 ? session.slice(at + 1) : "";
        if (harness === "observer" && native.length > 0) {
          observerStarts.push({
            harness,
            native,
            effort: typeof data.effort === "string" ? data.effort : undefined,
          });
        }
      }
    });
  });
}

function readTable<T>(controller: ContinuityController, sql: string): T[] {
  return controller.db.sqlite.query(sql).all() as T[];
}

function readSources(controller: ContinuityController): SourceRow[] {
  return readTable<SourceRow>(
    controller,
    `SELECT id, scope, installation, native_id AS nativeId, incarnation, origin, kind, protected,
            human_touched AS humanTouched, parent_id AS parentId, generation, head, covered, state,
            prefix_hash AS prefixHash
       FROM continuity_sources ORDER BY id`,
  );
}

function readCapsules(controller: ContinuityController): CapsuleRow[] {
  return readTable<CapsuleRow>(
    controller,
    `SELECT id, source_id AS sourceId, lo, hi, path, quality, extractor, created_at AS createdAt,
            previous_id AS previousId, handoff_json AS handoffJson
       FROM continuity_capsules ORDER BY created_at, id`,
  );
}

function readLinks(controller: ContinuityController): LinkRow[] {
  return readTable<LinkRow>(
    controller,
    `SELECT stream_id AS streamId, kind, ref, disposition FROM continuity_workstream_links ORDER BY stream_id, kind, ref`,
  );
}

function readStreams(controller: ContinuityController): WorkstreamRow[] {
  return readTable<WorkstreamRow>(
    controller,
    `SELECT id, scope, title, goal, state FROM continuity_workstreams ORDER BY id`,
  );
}

function readPoints(controller: ContinuityController): PointRow[] {
  return readTable<PointRow>(
    controller,
    `SELECT id, capsule_id AS capsuleId, kind, body, fact_json AS factJson, status FROM continuity_points ORDER BY id`,
  );
}

function readSignals(controller: ContinuityController): SignalRow[] {
  return readTable<SignalRow>(
    controller,
    `SELECT id, detector, subject, state, stream_id AS streamId, view_json AS viewJson FROM continuity_signal_refs ORDER BY id`,
  );
}

function readTriggers(controller: ContinuityController): TriggerRow[] {
  return readTable<TriggerRow>(
    controller,
    `SELECT id, stream_id AS streamId, intent, state, condition_json AS conditionJson FROM continuity_return_triggers ORDER BY id`,
  );
}

// -------------------------------------------------------------------------------------------------
// Scenario acting.
// -------------------------------------------------------------------------------------------------

interface ObserverTracker {
  calls: number;
  readonly efforts: Array<string | undefined>;
  active: number;
  maxActive: number;
}

interface ActorRunState {
  mainTurnsStarted: number[];
  mainTurnsFinished: number[];
  childrenStarted: string[];
  childrenFinished: string[];
}

interface DigestLine {
  readonly idx: number;
  readonly role: "owner" | "assistant" | "tool" | "system";
  readonly text: string;
}

function parseDigestLines(promptText: string): DigestLine[] {
  const lines: DigestLine[] = [];
  const pattern = /^\[(\d+)\]\s+(owner|assistant|tool|system):\s*(.*)$/gm;
  for (const match of promptText.matchAll(pattern)) {
    lines.push({
      idx: Number(match[1]),
      role: match[2] as DigestLine["role"],
      text: (match[3] ?? "").trim(),
    });
  }
  return lines;
}

function parseFactText(text: string): { subject: string; key: string; context: string; value: string } | null {
  const match = text.match(/FACT\[([^/\]]+)\/([^@\]]+)@([^\]]+)\]\s*=\s*([^\n(]+?)(?:\s*\((?:owner|verified|reported|inferred)\))?(?:\s|$)/i);
  if (match === null) return null;
  return {
    subject: (match[1] ?? "").trim(),
    key: (match[2] ?? "").trim(),
    context: (match[3] ?? "").trim(),
    value: (match[4] ?? "").trim(),
  };
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

function buildObserverPayload(spec: ScenarioSpec, promptText: string): unknown {
  const lines = parseDigestLines(promptText);
  const firstOwner = lines.find((line) => line.role === "owner") ?? lines[0];
  const firstIdx = firstOwner?.idx ?? 0;
  const points: Array<Record<string, unknown>> = [];

  if (firstOwner !== undefined) {
    const goalMatch = firstOwner.text.match(/(?:GOAL|ЦЕЛЬ)\s*:\s*([^.\n]+)/i);
    points.push({
      kind: "intent",
      text: clip(goalMatch?.[1] ?? spec.goal, 240),
      actor: "owner",
      status: "open",
      evidenceIdx: firstIdx,
    });
  }

  const decisionLine = lines.find((line) => /Decided:/i.test(line.text));
  if (decisionLine !== undefined) {
    const match = decisionLine.text.match(/Decided:\s*([^.\n]+)/i);
    points.push({
      kind: "decision",
      text: clip(match?.[0] ?? decisionLine.text, 240),
      actor: decisionLine.role,
      status: "current",
      evidenceIdx: decisionLine.idx,
    });
  }

  for (const line of lines) {
    const fact = parseFactText(line.text);
    if (fact === null) continue;
    points.push({
      kind: "evidence",
      text: clip(line.text, 240),
      actor: line.role,
      status: "current",
      evidenceIdx: line.idx,
      fact: { ...fact, proof: "reported" },
    });
  }

  const conditionLine = lines.find((line) => /RETURN_IF\[/.test(line.text));
  if (conditionLine !== undefined) {
    points.push({
      kind: "condition",
      text: clip(conditionLine.text, 240),
      actor: conditionLine.role,
      status: "open",
      evidenceIdx: conditionLine.idx,
      condition: spec.observerCondition,
    });
  }

  const replies = lines.filter((line) => line.role === "assistant");
  const lastReply = replies.at(-1);
  if (lastReply !== undefined) {
    points.push({
      kind: "action",
      text: clip(lastReply.text, 240),
      actor: "assistant",
      status: "current",
      evidenceIdx: lastReply.idx,
    });
  }

  const markerLine = lines.find((line) => /After restart/i.test(line.text));
  const latestLine = markerLine ?? lastReply ?? firstOwner;
  const delta = clip(latestLine?.text ?? spec.goal, 140);
  return {
    title: spec.title,
    goal: spec.goal,
    delta,
    handoff: {
      goal: spec.goal,
      state: delta,
      verified: [],
      limits: [],
      remaining: conditionLine !== undefined ? [clip(conditionLine.text, 120)] : [],
      next: null,
    },
    points: points.slice(0, 12),
  };
}

function makeObserverActor(spec: ScenarioSpec, tracker: ObserverTracker): ActorFunction {
  return async (ctx) => {
    tracker.calls += 1;
    tracker.efforts.push(ctx.effort);
    tracker.active += 1;
    tracker.maxActive = Math.max(tracker.maxActive, tracker.active);
    try {
      // A grounded response is built strictly from digest lines the real observer prompt carries.
      return { text: JSON.stringify(buildObserverPayload(spec, ctx.promptText)) };
    } finally {
      tracker.active -= 1;
    }
  };
}

function makeMainTurnPrompt(spec: ScenarioSpec, turn: number): string {
  if (spec.kind === "working") {
    switch (turn) {
      case 1:
        return `GOAL: ${spec.goal}. Decided: keep the snapshot ledger on SQLite. ${spec.factLine} ${spec.conditionLine}`;
      case 2:
        return "Decided: stage the snapshot ledger for verification. Progress note: waiting for staging checks.";
      case 3:
        return "Action: reviewed the rollout checklist with no blockers.";
      case 4:
        return `${spec.postRestartMarker}. Decided: finish the rollout after verification.`;
      default:
        return "Action: no additional work.";
    }
  }
  switch (turn) {
    case 1:
      return `GOAL: ${spec.goal}. Decided: keep the release pipeline sealed. ${spec.factLine} ${spec.conditionLine}`;
    case 2:
      return `${spec.postRestartMarker}. Decided: verify the release candidate before cutover.`;
    default:
      return "Action: no additional work.";
  }
}

function makeBackupTurnPrompt(turn: number): string {
  return `Action: reviewed widget ${String(turn)} layout with no blockers.`;
}

function buildScenarioActors(
  spec: ScenarioSpec,
  state: ActorRunState,
  tracker: ObserverTracker,
): { readonly mainActor: ActorFunction; readonly observerActor: ActorFunction } {
  const shortActor =
    (label: string): ActorFunction =>
    async (ctx) => {
      state.childrenStarted.push(label);
      await ctx.sleep(500);
      state.childrenFinished.push(label);
      return { text: `Checked widget ${label}: no issues` };
    };

  const coderActor =
    (label: string, subLabels: readonly string[]): ActorFunction =>
    async (ctx) => {
      state.childrenStarted.push(label);
      for (const sub of subLabels) {
        await ctx.spawnSubagent({
          native: sub,
          role: "short",
          prompt: `Audit widget ${sub.replace("short-", "")} layout in isolation.`,
          actor: shortActor(sub),
        });
      }
      await ctx.sleep(2_000);
      state.childrenFinished.push(label);
      return { text: `Coder ${label} finished its module work` };
    };

  const mainActor: ActorFunction = async (ctx) => {
    const turn = ctx.turnIndex;
    state.mainTurnsStarted.push(turn);
    const plan = spec.childPlan.find((entry) => entry.turn === turn);
    if (plan === undefined) {
      await ctx.sleep(1_000);
      state.mainTurnsFinished.push(turn);
      return { text: `Main reply ${String(turn)}: ${makeBackupTurnPrompt(turn)}` };
    }
    for (const child of plan.children) {
      if (child.kind === "coder") {
        await ctx.spawnSubagent({
          native: child.native,
          role: "coder",
          prompt: child.prompt,
          actor: coderActor(child.native, child.children ?? []),
        });
      } else {
        await ctx.spawnSubagent({
          native: child.native,
          role: "short",
          prompt: child.prompt,
          actor: shortActor(child.native),
        });
      }
    }
    await ctx.sleep(1_000);
    state.mainTurnsFinished.push(turn);
    const reply =
      spec.kind === "working"
        ? turn === 4
          ? "Main reply 4: rollout finished after restart."
          : `Main reply ${String(turn)}: progress recorded.`
        : `Main reply ${String(turn)}: staging cutover recorded.`;
    return { text: reply };
  };

  return { mainActor, observerActor: makeObserverActor(spec, tracker) };
}

// -------------------------------------------------------------------------------------------------
// Workday scenario runner.
// -------------------------------------------------------------------------------------------------

export interface ScenarioObservation {
  readonly kind: ScenarioKind;
  readonly spec: ScenarioSpec;
  readonly sessions: readonly SessionEntry[];
  readonly sources: readonly SourceRow[];
  readonly capsules: readonly CapsuleRow[];
  readonly links: readonly LinkRow[];
  readonly streams: readonly WorkstreamRow[];
  readonly points: readonly PointRow[];
  readonly signals: readonly SignalRow[];
  readonly triggers: readonly TriggerRow[];
  readonly gitMatch: { readonly rootName: string | null; readonly worktree: string | null };
  readonly worktreePath: string;
  readonly worktreeBase: string;
  readonly events: readonly string[];
  readonly hostGeneration: number;
  readonly restartAt: number;
  readonly observerStarts: readonly ObserverSessionStart[];
  readonly observerSessionRefs: readonly string[];
  readonly quietStability: {
    readonly stable: boolean;
    readonly before: { readonly head: number; readonly covered: number; readonly generation: number; readonly rows: number } | null;
    readonly after: { readonly head: number; readonly covered: number; readonly generation: number; readonly rows: number } | null;
  };
  readonly mainTurns: number;
  readonly childCount: number;
}

interface MainSourceSnapshot {
  readonly head: number;
  readonly covered: number;
  readonly generation: number;
  readonly rows: number;
}

function snapshotMainSource(controller: ContinuityController, mainNative: string): MainSourceSnapshot | null {
  const rows = readSources(controller).filter((row) => row.installation === "main" && row.nativeId === mainNative);
  const active = rows.find((row) => row.state === "active") ?? rows[0];
  if (active === undefined) return null;
  return { head: active.head, covered: active.covered, generation: active.generation, rows: rows.length };
}

export async function runWorkdayScenario(
  kind: ScenarioKind,
  options: WorkdayScenarioOptions = {},
): Promise<ScenarioObservation> {
  if (options.live === true || options.observerBinding !== undefined) {
    if (options.observerBinding === undefined) {
      throw new Error(
        'missing injected observer binding for the live hybrid timeline: pass { observerBinding } built with a public harness factory (for example ncode({ id: "observer-live" }) from @niwa-labs/niwa) in a standalone driver outside the plugin, and run it with NIWA_LIVE=1; see packages/continuity/test/timeline/README.md',
      );
    }
    if (options.live === true && process.env.NIWA_LIVE !== "1") {
      throw new Error(
        "live hybrid timeline requires explicit opt-in: set NIWA_LIVE=1 when running the documented standalone driver; see packages/continuity/test/timeline/README.md",
      );
    }
  }
  return runWorkdayScenarioWith(kind, options.observerBinding, options.live === true);
}

async function runWorkdayScenarioWith(
  kind: ScenarioKind,
  injectedObserver: TimelineHarnessBinding | undefined,
  live: boolean,
): Promise<ScenarioObservation> {
  const spec = SCENARIO_SPECS[kind];
  const home = await tempHome();
  const repo = await createFixtureRepo();
  const clock = testClock(spec.start);
  const observerStarts: ObserverSessionStart[] = [];
  const tracker: ObserverTracker = { calls: 0, efforts: [], active: 0, maxActive: 0 };
  const actorState: ActorRunState = {
    mainTurnsStarted: [],
    mainTurnsFinished: [],
    childrenStarted: [],
    childrenFinished: [],
  };
  const actors = buildScenarioActors(spec, actorState, tracker);
  const mainHarness: ActorHarness = actorHarness({
    id: "main",
    role: "main",
    actor: actors.mainActor,
    clock,
    home: home.path,
  });
  const observerHarness: ActorHarness | undefined =
    injectedObserver === undefined
      ? actorHarness({
          id: "observer",
          role: "observer",
          actor: actors.observerActor,
          clock,
          home: home.path,
        })
      : undefined;
  const router: HybridHarnessRouter = hybridHarnessRouter({
    clock,
    home: home.path,
    roles: {
      main: mainHarness,
      ...(injectedObserver === undefined
        ? { observer: observerHarness! }
        : { observer: { live: injectedObserver } }),
    },
  });

  let host: Host | undefined;
  let controller: ContinuityController | undefined;
  const bootHost = async (): Promise<void> => {
    const next = createNiwa({ home: home.path, clock });
    next.use(
      ...baseStack({ harnesses: router.bindings.map(keepActorSessionsAlive), sandbox: openBoxes() }).plugins,
      git({ cleanup: false, roots: [{ local: repo, name: spec.rootName, base: "main" }] }),
      timelineSessionRecorder(observerStarts),
      continuityPlugin({
        defaultConfig: {
          enabled: true,
          maxConcurrent: spec.maxConcurrent,
          minQuietMs: 5_000,
          global: { ttlMs: null, afterMs: spec.afterMs, leadMs: 0 },
        },
        ...(spec.observerEffort === undefined ? {} : { observerEffort: spec.observerEffort }),
        ...(live ? { observerTimeoutMs: 300_000 } : {}),
        reconcileIntervalMs: 5 * MINUTE,
        observerHarness: "observer",
        onReady: (ready) => {
          controller = ready;
        },
      }),
    );
    await next.serve();
    host = next;
    if (controller === undefined) throw new Error("Continuity controller did not become ready");
  };

  const runner = new TimelineRunner({
    clock,
    restartHost: async () => {
      await host?.close();
      host = undefined;
      controller = undefined;
      await bootHost();
    },
  });

  try {
    await bootHost();
    if (host === undefined || controller === undefined) throw new Error("host did not boot");

    // Let the host's initial scan run on an empty world before the workday begins, so fixture
    // sessions are genuinely observed after startup rather than classified as historical baseline.
    await drainTo(clock, clock.now() + 6_000);

    // Real Git root plus managed worktree, so session cwd is a `wt-*` folder under the root.
    const worktree = await hostAction<{ readonly id: string; readonly path: string; readonly branch: string }>(
      host,
      "git.worktree.create",
      { repo, description: "Timeline workday checkout" },
    );
    const worktreePath = worktree.path;
    const worktreeBase = basename(worktreePath);
    const gitMatchRaw = await hostAction<{ readonly root: { readonly name: string } | null; readonly worktree: string | null }>(
      host,
      "git.root.match",
      { cwd: worktreePath },
    );
    const gitMatch = {
      rootName: gitMatchRaw.root?.name ?? null,
      worktree: gitMatchRaw.worktree ?? null,
    };

    const control = router.controlOf("main");
    const started = await control.start({ prompt: promptOf(makeMainTurnPrompt(spec, 1)), cwd: worktreePath });
    const mainSession = started.session;
    const mainNative = mainSession.native;

    const waitIdle = async (): Promise<void> => {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await flush();
        if ((await control.state(mainSession)) === "idle" && actorState.mainTurnsFinished.length >= actorState.mainTurnsStarted.length) {
          return;
        }
        await drainTo(clock, clock.now() + 1_000);
      }
      throw new Error("main fixture session did not return to idle");
    };

    const pause = spec.pauseMinutes * MINUTE;
    let restartAt = 0;
    let quietStability: ScenarioObservation["quietStability"] = { stable: false, before: null, after: null };

    if (!spec.restartsBeforeFirstCapsule) {
      // Working: pause after turn 1 gives capsules, then a quiet window proves no zombie rotation.
      const pauseOneEnd = clock.now() + pause;
      await drainTo(clock, pauseOneEnd);
      await waitIdle();
      runner.emit("workday.pause", { turn: 1 });

      const before = snapshotMainSource(controller, mainNative);
      const quietTarget = clock.now() + 7 * MINUTE;
      await drainTo(clock, quietTarget);
      await flush();
      const after = snapshotMainSource(controller, mainNative);
      quietStability = {
        stable:
          before !== null &&
          after !== null &&
          before.head === after.head &&
          before.covered === after.covered &&
          before.generation === after.generation &&
          before.rows === after.rows,
        before,
        after,
      };

      // Turn 2: more children, then a pause produces the second main capsule.
      runner.emit("workday.turn", { turn: 2 });
      await control.send(mainSession, makeMainTurnPrompt(spec, 2));
      await drainTo(clock, clock.now() + pause);
      await waitIdle();
      runner.emit("workday.pause", { turn: 2 });

      // Turn 3: schedule work and then restart the host before its pause can distill.
      runner.emit("workday.turn", { turn: 3 });
      await control.send(mainSession, makeMainTurnPrompt(spec, 3));
      await drainTo(clock, clock.now() + MINUTE);
      await waitIdle();

      // Hard host restart: new plugin service/controller on the same home and journal.
      restartAt = clock.now();
      await runner.restartHost();
      if (host === undefined || controller === undefined) throw new Error("host did not restart");
      runner.emit("workday.post-restart", { turn: 4 });

      // Turn 4 after restart: new entries plus the post-restart marker, then a pause.
      await drainTo(clock, clock.now() + 5_000);
      await control.send(mainSession, makeMainTurnPrompt(spec, 4));
      await drainTo(clock, clock.now() + pause);
      await waitIdle();
      runner.emit("workday.pause", { turn: 4 });

      // Another quiet window after the final capsule: reconciling must stay idempotent.
      const quietBefore = snapshotMainSource(controller, mainNative);
      await drainTo(clock, clock.now() + 6 * MINUTE);
      await flush();
      const quietAfter = snapshotMainSource(controller, mainNative);
      const secondQuietStable =
        quietBefore !== null &&
        quietAfter !== null &&
        quietBefore.head === quietAfter.head &&
        quietBefore.covered === quietAfter.covered &&
        quietBefore.generation === quietAfter.generation &&
        quietBefore.rows === quietAfter.rows;
      if (
        secondQuietStable
      ) {
        quietStability = { stable: quietStability.stable && secondQuietStable, before: quietBefore, after: quietAfter };
      } else {
        quietStability = { stable: false, before: quietBefore, after: quietAfter };
      }
    } else {
      // Holdout: let the first periodic reconcile ingest turn 1, then restart the host hard before
      // turn 2; the post-restart capsule must still pick up the new turn and its marker.
      await drainTo(clock, clock.now() + 5 * MINUTE);
      await waitIdle();
      restartAt = clock.now();
      await runner.restartHost();
      if (host === undefined || controller === undefined) throw new Error("host did not restart");
      runner.emit("workday.post-restart", { turn: 2 });

      await drainTo(clock, clock.now() + 6 * MINUTE);
      runner.emit("workday.pause", { turn: 1 });

      // Turn 2 after restart: second coder tree plus the post-restart marker.
      await control.send(mainSession, makeMainTurnPrompt(spec, 2));
      await drainTo(clock, clock.now() + pause);
      await waitIdle();
      runner.emit("workday.pause", { turn: 2 });

      const quietBefore = snapshotMainSource(controller, mainNative);
      await drainTo(clock, clock.now() + 6 * MINUTE);
      await flush();
      const quietAfter = snapshotMainSource(controller, mainNative);
      quietStability = {
        stable:
          quietBefore !== null &&
          quietAfter !== null &&
          quietBefore.head === quietAfter.head &&
          quietBefore.covered === quietAfter.covered &&
          quietBefore.generation === quietAfter.generation &&
          quietBefore.rows === quietAfter.rows,
        before: quietBefore,
        after: quietAfter,
      };
    }

    // Final collection from the live controller (and last host state).
    const list = await hostAction<{
      readonly sessions: Array<{ readonly ref?: string; readonly id?: string; readonly parent?: string; readonly isSubagent?: boolean }>;
    }>(host, "session.list", { managedOnly: false, limit: 500 });
    const sessions: SessionEntry[] = [];
    for (const entry of list.sessions) {
      const ref = entry.ref ?? entry.id ?? "";
      if (ref === "") continue;
      const { installation, nativeId } = parseSessionRef(ref);
      sessions.push({
        ref,
        installation,
        nativeId,
        parent: entry.parent ?? null,
        isSubagent: entry.isSubagent === true,
      });
    }
    sessions.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
    const observerSessionRefs = sessions.filter((entry) => entry.installation === "observer").map((entry) => entry.ref);

    const events = runner.events().map((event) => event.type);
    const observation: ScenarioObservation = {
      kind,
      spec,
      sessions,
      sources: readSources(controller),
      capsules: readCapsules(controller),
      links: readLinks(controller),
      streams: readStreams(controller),
      points: readPoints(controller),
      signals: readSignals(controller),
      triggers: readTriggers(controller),
      gitMatch,
      worktreePath,
      worktreeBase,
      events,
      hostGeneration: runner.hostGeneration(),
      restartAt,
      observerStarts: [...observerStarts],
      observerSessionRefs,
      quietStability,
      mainTurns: actorState.mainTurnsFinished.length,
      childCount: actorState.childrenFinished.length,
    };
    return observation;
  } finally {
    await host?.close();
    await router.dispose();
    await home.cleanup();
    await rm(repo, { recursive: true, force: true });
  }
}

// -------------------------------------------------------------------------------------------------
// Event-driven lifecycle probe.
// -------------------------------------------------------------------------------------------------

export interface EventDrivenObservation {
  readonly reconcileIntervalMs: number;
  readonly virtualDelayMs: number | null;
  readonly capsuleCount: number;
  readonly capsulesBeforeEnd: number;
  readonly lifecycleRecordTypes: readonly string[];
  readonly observerCalls: number;
  readonly observerEfforts: readonly (string | undefined)[];
  readonly capsulePath: string | null;
}

export async function runEventDrivenProbe(): Promise<EventDrivenObservation> {
  const START = Date.UTC(2026, 11, 2, 8, 0, 0);
  const reconcileIntervalMs = 60 * MINUTE;
  const home = await tempHome();
  const clock = testClock(START);
  const dir = join(home.path, "event-probe");
  await mkdir(dir, { recursive: true });
  const tracker: ObserverTracker = { calls: 0, efforts: [], active: 0, maxActive: 0 };
  const promptText =
    "GOAL: Event probe task. Decided: record lifecycle events. FACT[probe/stage@local]=armed (reported).";
  const observerActor = makeObserverActor(SCENARIO_SPECS.working, tracker);
  const mainActor: ActorFunction = async (ctx) => {
    await ctx.sleep(1_500);
    return { text: "Event probe reply recorded." };
  };
  const mainHarness: ActorHarness = actorHarness({
    id: "main",
    role: "main",
    actor: mainActor,
    clock,
    home: home.path,
  });
  const observerHarness: ActorHarness = actorHarness({
    id: "observer",
    role: "observer",
    actor: observerActor,
    clock,
    home: home.path,
  });
  const router = hybridHarnessRouter({
    clock,
    home: home.path,
    roles: { main: mainHarness, observer: observerHarness },
  });
  const host = createNiwa({ home: home.path, clock });
  let controller: ContinuityController | undefined;
  host.use(
    ...baseStack({ harnesses: router.bindings.map(keepActorSessionsAlive), sandbox: openBoxes() }).plugins,
    continuityPlugin({
      defaultConfig: {
        enabled: true,
        maxConcurrent: 2,
        minQuietMs: 5_000,
        global: { ttlMs: null, afterMs: 10 * MINUTE, leadMs: 0 },
      },
      reconcileIntervalMs,
      observerHarness: "observer",
      observerEffort: "low",
      onReady: (ready) => {
        controller = ready;
      },
    }),
  );
  try {
    await host.serve();
    if (controller === undefined) throw new Error("event probe controller did not become ready");
    await drainTo(clock, clock.now() + 6_000);

    const started = await hostAction<{ readonly session: string; readonly handle?: { readonly operation: string; readonly turn?: number } }>(
      host,
      "session.start",
      {
        harness: "main",
        cwd: dir,
        mode: "full",
        tools: "niwa-only",
        prompt: promptText,
      },
    );

    // Let the simulated turn and the lifecycle-triggered reconcile run without any manual
    // controller.reconcile()/tick() calls. The idle job is afterMs (10 min) away.
    await drainTo(clock, clock.now() + 3_000);
    const capsulesBeforeEnd = readCapsules(controller).length;
    const endRequestedAt = clock.now();
    await hostAction(host, "session.end", { session: started.session, reason: "event probe complete" });
    // The session.ended record schedules reconcile+tick at the current clock; give it a tiny window.
    await drainTo(clock, endRequestedAt + 2_000);

    const capsules = readCapsules(controller);
    let virtualDelayMs: number | null = null;
    let capsulePath: string | null = null;
    for (const capsule of capsules) {
      if (capsule.createdAt >= endRequestedAt) {
        const delay = capsule.createdAt - endRequestedAt;
        if (virtualDelayMs === null || delay < virtualDelayMs) {
          virtualDelayMs = delay;
          capsulePath = capsule.path;
        }
      }
    }
    return {
      reconcileIntervalMs,
      virtualDelayMs,
      capsuleCount: capsules.length,
      capsulesBeforeEnd,
      lifecycleRecordTypes: [],
      observerCalls: tracker.calls,
      observerEfforts: [...tracker.efforts],
      capsulePath,
    };
  } finally {
    await host.close();
    await router.dispose();
    await home.cleanup();
  }
}

// -------------------------------------------------------------------------------------------------
// Bounded concurrency probe.
// -------------------------------------------------------------------------------------------------

export interface ConcurrencyObservation {
  readonly jobs: number;
  readonly limit: number;
  readonly maxActive: number;
  readonly calls: number;
  readonly capsules: number;
  readonly timedOutWaits: number;
}

export async function runConcurrencyProbe(jobs: number, limit: number): Promise<ConcurrencyObservation> {
  const START = Date.UTC(2026, 11, 3, 10, 0, 0);
  const home = await tempHome();
  const clock = testClock(START);
  const actor: ActorFunction = async (ctx) => {
    await ctx.sleep(1_000);
    return { text: `Task ${ctx.nativeId} reply recorded.` };
  };
  const mainHarness: ActorHarness = actorHarness({
    id: "main",
    role: "main",
    actor,
    clock,
    home: home.path,
  });
  const router = hybridHarnessRouter({ clock, home: home.path, roles: { main: mainHarness } });
  const host = createNiwa({ home: home.path, clock });

  let active = 0;
  let maxActive = 0;
  let calls = 0;
  let timedOutWaits = 0;
  let waiters: Array<() => void> = [];
  const gate = async (): Promise<void> => {
    active += 1;
    calls += 1;
    maxActive = Math.max(maxActive, active);
    try {
      if (active < limit) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = (): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            timedOutWaits += 1;
            finish();
          }, 120);
          waiters.push(finish);
        });
      } else {
        const pending = waiters;
        waiters = [];
        for (const release of pending) release();
      }
    } finally {
      active -= 1;
    }
  };
  const extractor: DistillExtractor = {
    version: "timeline-concurrency-probe-v1",
    async extract(ctx): Promise<ExtractedCapsuleDraft> {
      await gate();
      return defaultDeterministicExtractor.extract(ctx);
    },
  };

  let controller: ContinuityController | undefined;
  host.use(
    ...baseStack({ harnesses: router.bindings.map(keepActorSessionsAlive), sandbox: openBoxes() }).plugins,
    continuityPlugin({
      defaultConfig: {
        enabled: true,
        maxConcurrent: limit,
        minQuietMs: 1_000,
        global: { ttlMs: null, afterMs: 60_000, leadMs: 0 },
      },
      extractor,
      reconcileIntervalMs: 5_000,
      onReady: (ready) => {
        controller = ready;
      },
    }),
  );
  try {
    await host.serve();
    if (controller === undefined) throw new Error("concurrency probe controller did not become ready");
    const control = router.controlOf("main");
    const cwd = join(home.path, "concurrency-probe");
    await mkdir(cwd, { recursive: true });
    for (let i = 1; i <= jobs; i += 1) {
      await control.start({ prompt: promptOf(`GOAL: Concurrent task ${String(i)}. Decided: run in parallel.`), cwd });
    }
    // Turn sleeps end at +1s; initial reconcile runs at +2.5s; idle jobs are due at +61s.
    await drainTo(clock, START + 120_000, { maxSteps: 2_000 });
    await flush();
    const capsules = readCapsules(controller).length;
    return { jobs, limit, maxActive, calls, capsules, timedOutWaits };
  } finally {
    await host.close();
    await router.dispose();
    await home.cleanup();
  }
}

// -------------------------------------------------------------------------------------------------
// Hybrid observer route: an injectable HarnessBinding drives the observer role.
// -------------------------------------------------------------------------------------------------

export interface OfflineObserverBinding {
  readonly binding: TimelineHarnessBinding;
  readonly harness: ActorHarness;
  readonly tracker: ObserverTracker;
}

/** An offline HarnessBinding that plays the observer actor under its own installation id. */
export function createOfflineObserverBinding(kind: ScenarioKind = "working", id = "offline-observer-src"): OfflineObserverBinding {
  const spec = SCENARIO_SPECS[kind];
  const tracker: ObserverTracker = { calls: 0, efforts: [], active: 0, maxActive: 0 };
  const harness = actorHarness({
    id,
    role: "offline-observer",
    actor: makeObserverActor(spec, tracker),
    clock: testClock(spec.start),
  });
  return { binding: harness.binding, harness, tracker };
}

export interface HybridObserverProbeObservation {
  readonly capsulePath: string | null;
  readonly capsuleQuality: string | null;
  readonly capsuleExtractor: string | null;
  readonly capsuleHi: number;
  readonly capsuleCount: number;
  readonly mainSourceRows: number;
  readonly supersededRows: number;
  readonly observerSourceRows: number;
  readonly observerSessionRefs: readonly string[];
  readonly mainHead: number;
  readonly mainCovered: number;
}

/**
 * Run a short hybrid timeline where the observer role is bound to an injected live HarnessBinding
 * (offline test binding or a real public harness factory binding from a standalone driver).
 * A missing binding is always an actionable error; there is no silent fallback.
 */
export async function runHybridObserverProbe(
  options: { readonly observerBinding?: TimelineHarnessBinding } = {},
): Promise<HybridObserverProbeObservation> {
  if (options.observerBinding === undefined) {
    throw new Error(
      'missing injected observer binding for the live hybrid timeline: pass { observerBinding } built with a public harness factory (for example ncode({ id: "observer-live" }) from @niwa-labs/niwa) in a standalone driver outside the plugin; see packages/continuity/test/timeline/README.md',
    );
  }
  const spec = SCENARIO_SPECS.working;
  const START = spec.start;
  const home = await tempHome();
  const clock = testClock(START);
  const dir = join(home.path, "hybrid-observer-probe");
  await mkdir(dir, { recursive: true });
  const mainActor: ActorFunction = async (ctx) => {
    await ctx.sleep(1_000);
    return { text: "Hybrid probe reply recorded." };
  };
  const mainHarness: ActorHarness = actorHarness({
    id: "main",
    role: "main",
    actor: mainActor,
    clock,
    home: home.path,
  });
  const router = hybridHarnessRouter({
    clock,
    home: home.path,
    roles: { main: mainHarness, observer: { live: options.observerBinding } },
  });
  const host = createNiwa({ home: home.path, clock });
  let controller: ContinuityController | undefined;
  host.use(
    ...baseStack({ harnesses: router.bindings.map(keepActorSessionsAlive), sandbox: openBoxes() }).plugins,
    continuityPlugin({
      defaultConfig: {
        enabled: true,
        maxConcurrent: 2,
        minQuietMs: 5_000,
        global: { ttlMs: null, afterMs: 60_000, leadMs: 0 },
      },
      reconcileIntervalMs: 5_000,
      observerHarness: "observer",
      observerEffort: "low",
      onReady: (ready) => {
        controller = ready;
      },
    }),
  );
  try {
    await host.serve();
    if (controller === undefined) throw new Error("hybrid probe controller did not become ready");
    const prompt = `GOAL: ${spec.goal}. Decided: keep the ledger verified. ${spec.factLine} ${spec.conditionLine}`;
    await router.controlOf("main").start({ prompt: promptOf(prompt), cwd: dir });
    await drainTo(clock, START + 3 * MINUTE);
    await flush();

    const sources = readSources(controller);
    const mainSources = sources.filter((row) => row.installation === "main" && row.nativeId === "main-session-1");
    const activeMain = mainSources.find((row) => row.state === "active") ?? mainSources[0];
    const capsules =
      activeMain === undefined ? [] : readCapsules(controller).filter((capsule) => capsule.sourceId === activeMain.id);
    const latest = capsules.at(-1);
    const list = await hostAction<{ readonly sessions: ReadonlyArray<{ readonly ref?: string; readonly id?: string }> }>(
      host,
      "session.list",
      { managedOnly: false, limit: 500 },
    );
    const observerSessionRefs = list.sessions
      .map((entry) => entry.ref ?? entry.id ?? "")
      .filter((ref) => parseSessionRef(ref).installation === "observer");
    return {
      capsulePath: latest?.path ?? null,
      capsuleQuality: latest?.quality ?? null,
      capsuleExtractor: latest?.extractor ?? null,
      capsuleHi: latest?.hi ?? 0,
      capsuleCount: capsules.length,
      mainSourceRows: mainSources.length,
      supersededRows: sources.filter((row) => row.state !== "active").length,
      observerSourceRows: sources.filter((row) => row.installation === "observer").length,
      observerSessionRefs,
      mainHead: activeMain?.head ?? 0,
      mainCovered: activeMain?.covered ?? 0,
    };
  } finally {
    await host.close();
    await router.dispose();
    await home.cleanup();
  }
}

/** Evaluate the hybrid observer probe invariants (also usable by the standalone live driver). */
export function evaluateHybridProbeChecks(obs: HybridObserverProbeObservation): TimelineCheck[] {
  const capsOk =
    obs.capsuleCount >= 1 &&
    obs.capsulePath === "observer" &&
    obs.capsuleQuality === "verified" &&
    obs.capsuleExtractor !== null &&
    obs.capsuleExtractor.startsWith("continuity-niwa-observer-v1:");
  return [
    check(
      "hybrid-observer-capsule",
      capsOk,
      `path=${obs.capsulePath ?? "(none)"} quality=${obs.capsuleQuality ?? "(none)"} extractor=${obs.capsuleExtractor ?? "(none)"} hi=${String(obs.capsuleHi)}`,
    ),
    check(
      "hybrid-observer-sessions",
      obs.observerSessionRefs.length >= 1 && obs.observerSourceRows === 0,
      `observerSessions=${String(obs.observerSessionRefs.length)} observerSourceRows=${String(obs.observerSourceRows)}`,
    ),
    check(
      "hybrid-main-source",
      obs.mainSourceRows === 1 && obs.supersededRows === 0 && obs.mainCovered === obs.capsuleHi && obs.mainCovered <= obs.mainHead,
      `mainSourceRows=${String(obs.mainSourceRows)} superseded=${String(obs.supersededRows)} covered=${String(obs.mainCovered)} head=${String(obs.mainHead)}`,
    ),
  ];
}

// -------------------------------------------------------------------------------------------------
// Evaluation and scoreboard.
// -------------------------------------------------------------------------------------------------

export interface TimelineCheck {
  readonly id: string;
  readonly passed: boolean;
  readonly detail: string;
}

function check(id: string, passed: boolean, detail: string): TimelineCheck {
  return { id, passed, detail };
}

function sourceByRef(sources: readonly SourceRow[], ref: string): SourceRow | undefined {
  const { installation, nativeId } = parseSessionRef(ref);
  return sources.find((row) => row.installation === installation && row.nativeId === nativeId && row.state === "active");
}

function streamsForSource(
  sourceId: string,
  links: readonly LinkRow[],
  points: readonly PointRow[],
  capsules: readonly CapsuleRow[],
): Set<string> {
  const streams = new Set<string>();
  for (const link of links) {
    if (link.disposition === "excluded") continue;
    if (link.kind === "session" && link.ref === sourceId) streams.add(link.streamId);
  }
  const capsuleIds = new Set(capsules.filter((capsule) => capsule.sourceId === sourceId).map((capsule) => capsule.id));
  const pointIds = new Set(points.filter((point) => point.capsuleId !== null && capsuleIds.has(point.capsuleId)).map((point) => point.id));
  for (const link of links) {
    if (link.disposition === "excluded") continue;
    if (link.kind === "point" && pointIds.has(link.ref)) streams.add(link.streamId);
  }
  return streams;
}

function readSessionIds(obs: ScenarioObservation): { readonly main: SessionEntry | undefined; readonly children: readonly SessionEntry[] } {
  const scoped = obs.sessions.filter((entry) => entry.installation === "main");
  const main = scoped.find((entry) => !entry.isSubagent && entry.parent === null) ?? scoped.find((entry) => !entry.isSubagent);
  const children = scoped.filter((entry) => entry.isSubagent || entry.parent !== null);
  return { main, children };
}

export function evaluateScenarioChecks(obs: ScenarioObservation): TimelineCheck[] {
  const spec = obs.spec;
  const checks: TimelineCheck[] = [];
  const scopedSources = obs.sources.filter((row) => row.installation === "main");
  const { main, children } = readSessionIds(obs);
  const expectedChildren = spec.childPlan.reduce((sum, plan) => sum + plan.children.length + plan.children.reduce((nested, child) => nested + (child.children?.length ?? 0), 0), 0);

  // 1. 0 zombie sources + quiet reconciliation stability.
  {
    const observerRows = obs.sources.filter((row) => row.installation === "observer").length;
    const byNative = new Map<string, SourceRow[]>();
    for (const row of scopedSources) {
      const list = byNative.get(row.nativeId) ?? [];
      list.push(row);
      byNative.set(row.nativeId, list);
    }
    const nonActive = scopedSources.filter((row) => row.state !== "active").length;
    const duplicates = [...byNative.values()].filter((rows) => rows.length !== 1).length;
    const missing = [...byNative.keys()].length === 0 ? 1 : 0;
    const maxGeneration = scopedSources.reduce((max, row) => Math.max(max, row.generation), 0);
    const expectedNativeCount = children.length + (main === undefined ? 0 : 1);
    const scopedCountOk = scopedSources.length === expectedNativeCount && byNative.size === expectedNativeCount;
    const quietOk = obs.quietStability.stable;
    checks.push(
      check(
        "sources-no-zombie",
        scopedCountOk && nonActive === 0 && duplicates === 0 && missing === 0 && observerRows === 0 && maxGeneration <= 20 && quietOk,
        `sources=${String(scopedSources.length)} expected=${String(expectedNativeCount)} nonActive=${String(nonActive)} duplicateIds=${String(duplicates)} observerRows=${String(observerRows)} maxGen=${String(maxGeneration)} quietStable=${String(quietOk)}`,
      ),
    );
  }

  // 2. 0 standalone subagent micro-workstreams.
  {
    const streamIds = new Set(obs.streams.map((ws) => ws.id));
    const sourcesByStream = new Map<string, Set<string>>();
    for (const stream of obs.streams) sourcesByStream.set(stream.id, new Set());
    const capsuleById = new Map(obs.capsules.map((capsule) => [capsule.id, capsule]));
    const pointToStream = new Map<string, string[]>();
    for (const link of obs.links) {
      if (link.disposition === "excluded" || !streamIds.has(link.streamId)) continue;
      if (link.kind === "session") {
        sourcesByStream.get(link.streamId)!.add(link.ref);
      } else if (link.kind === "point") {
        const list = pointToStream.get(link.ref) ?? [];
        list.push(link.streamId);
        pointToStream.set(link.ref, list);
      }
    }
    for (const point of obs.points) {
      if (point.capsuleId === null) continue;
      const capsule = capsuleById.get(point.capsuleId);
      if (capsule === undefined) continue;
      for (const streamId of pointToStream.get(point.id) ?? []) {
        sourcesByStream.get(streamId)?.add(capsule.sourceId);
      }
    }
    const sourceById = new Map(obs.sources.map((row) => [row.id, row]));
    let standaloneSubagent = 0;
    for (const stream of obs.streams) {
      const ids = [...(sourcesByStream.get(stream.id) ?? [])];
      if (ids.length === 0) continue;
      const allSubagent = ids.every((sourceId) => {
        const kind = sourceById.get(sourceId)?.kind;
        return kind === "subagent" || kind === "ephemeral";
      });
      if (allSubagent) standaloneSubagent += 1;
    }
    checks.push(
      check(
        "subagent-micro-workstreams",
        obs.streams.length >= 1 && standaloneSubagent === 0,
        `workstreams=${String(obs.streams.length)} standaloneSubagent=${String(standaloneSubagent)}`,
      ),
    );
  }

  // 3. 100% child-to-parent attachment, including direct parent metadata and capsules.
  {
    const childSources = scopedSources.filter((row) => row.kind === "subagent" && row.parentId !== null);
    const childEntries = children;
    let attached = 0;
    let withCapsule = 0;
    let metadataOk = 0;
    const childStreamIds: string[] = [];
    for (const entry of childEntries) {
      const source = sourceByRef(scopedSources, `${entry.installation} ${entry.nativeId}`);
      if (source === undefined || source.kind !== "subagent" || source.parentId === null) continue;
      const parent = sourceByRef(scopedSources, source.parentId);
      if (parent === undefined) continue;
      if (entry.parent === source.parentId) metadataOk += 1;
      const childStreams = streamsForSource(source.id, obs.links, obs.points, obs.capsules);
      const parentStreams = streamsForSource(parent.id, obs.links, obs.points, obs.capsules);
      childStreamIds.push([...childStreams].join(","));
      const shared = [...childStreams].some((streamId) => parentStreams.has(streamId));
      if (shared) attached += 1;
      if (obs.capsules.some((capsule) => capsule.sourceId === source.id)) withCapsule += 1;
    }
    const expectedTotal = expectedChildren;
    checks.push(
      check(
        "child-parent-attachment",
        childEntries.length === expectedTotal &&
          childSources.length === expectedTotal &&
          attached === expectedTotal &&
          withCapsule === expectedTotal &&
          metadataOk === expectedTotal,
        `children=${String(childEntries.length)} childSources=${String(childSources.length)} attached=${String(attached)}/${String(expectedTotal)} capsules=${String(withCapsule)}/${String(expectedTotal)} parentRefs=${String(metadataOk)}/${String(expectedTotal)}`,
      ),
    );
  }

  // 4. Verified Git-root scope (never wt-* worktree basename).
  {
    const worktreeLooksManaged = obs.worktreeBase.startsWith("wt-") && obs.worktreeBase !== spec.rootName;
    const gitMatched = obs.gitMatch.rootName === spec.rootName && obs.gitMatch.worktree === obs.worktreeBase;
    const sourceScopes = new Set(scopedSources.map((row) => row.scope));
    const streamScopes = new Set(obs.streams.map((ws) => ws.scope));
    const allRootScope =
      sourceScopes.size === 1 &&
      sourceScopes.has(spec.rootName) &&
      [...streamScopes].every((scope) => scope === spec.rootName);
    checks.push(
      check(
        "git-root-scope",
        worktreeLooksManaged && gitMatched && allRootScope,
        `scope=${[...new Set([...sourceScopes, ...streamScopes])].join(",") || "(none)"} root=${obs.gitMatch.rootName ?? "(null)"} worktreeIsManaged=${String(worktreeLooksManaged)}`,
      ),
    );
  }

  // 5. Structured observer output: verified observer capsule with real fact and condition points.
  {
    const mainSource = main === undefined ? undefined : sourceByRef(scopedSources, `${main.installation} ${main.nativeId}`);
    const mainCapsules = mainSource === undefined ? [] : obs.capsules.filter((capsule) => capsule.sourceId === mainSource.id);
    const observerCapsules = mainCapsules.filter((capsule) => capsule.path === "observer");
    const verifiedObserver = observerCapsules.filter((capsule) => capsule.quality === "verified");
    const fallbackObserver = mainCapsules.filter(
      (capsule) => capsule.path !== "observer" || !capsule.extractor.startsWith("continuity-niwa-observer-v1:"),
    );
    const observerCapsuleIds = new Set(observerCapsules.map((capsule) => capsule.id));
    const observerPoints = obs.points.filter((point) => point.capsuleId !== null && observerCapsuleIds.has(point.capsuleId));
    const factPoints = observerPoints.filter((point) => point.factJson !== null);
    const expectedFactKey = canonicalFactKey(spec.expectedFact.subject, spec.expectedFact.key, spec.expectedFact.context);
    const factMatches = factPoints.some((point) => {
      try {
        const fact = JSON.parse(point.factJson!) as { readonly subject?: string; readonly key?: string; readonly context?: string; readonly value?: unknown };
        return fact.subject === spec.expectedFact.subject && fact.key === spec.expectedFact.key && fact.context === spec.expectedFact.context && String(fact.value) === spec.expectedFact.value;
      } catch {
        return false;
      }
    });
    const hasCondition = observerPoints.some((point) => point.kind === "condition");
    // Runtime evidence only: committed session.started records plus listed observer sessions and
    // capsule extractor identity. No actor-side counters can make this check pass.
    const startsOk = obs.observerStarts.length > 0 && obs.observerStarts.length >= observerCapsules.length;
    const sessionsOk = obs.observerSessionRefs.length > 0;
    checks.push(
      check(
        "observer-structured-output",
        startsOk &&
          sessionsOk &&
          observerCapsules.length >= 1 &&
          verifiedObserver.length >= 1 &&
          fallbackObserver.length === 0 &&
          factPoints.length >= 1 &&
          factMatches &&
          hasCondition,
        `observerStarts=${String(obs.observerStarts.length)} observerSessions=${String(obs.observerSessionRefs.length)} observerCapsules=${String(observerCapsules.length)} verified=${String(verifiedObserver.length)} fallback=${String(fallbackObserver.length)} factPoints=${String(factPoints.length)} factMatch=${String(factMatches)} condition=${String(hasCondition)} key=${expectedFactKey}`,
      ),
    );
  }

  // 6. Emitted Continuity signals from structured facts and conditions.
  {
    const contradictionSubject = canonicalFactKey(spec.expectedFact.subject, spec.expectedFact.key, spec.expectedFact.context);
    const visible = obs.signals.filter((signal) => signal.state === "visible");
    const contradiction = visible.find((signal) => signal.detector === "contradiction" && signal.subject === contradictionSubject);
    const returns = visible.find((signal) => signal.detector === "return");
    const firedTrigger = obs.triggers.find((trigger) => trigger.state === "fired");
    const refsOk = [...visible].every((signal) => {
      try {
        const view = JSON.parse(signal.viewJson) as { readonly refs?: unknown };
        return Array.isArray(view.refs) && view.refs.length > 0;
      } catch {
        return false;
      }
    });
    checks.push(
      check(
        "continuity-signals",
        contradiction !== undefined && returns !== undefined && firedTrigger !== undefined && refsOk,
        `visible=${String(visible.length)} contradiction=${String(contradiction !== undefined)} return=${String(returns !== undefined)} firedTrigger=${String(firedTrigger !== undefined)} refsOk=${String(refsOk)}`,
      ),
    );
  }

  // 7. Observer effort plumbing: default low (working) and explicit high (holdout).
  {
    const efforts = obs.observerStarts.map((start) => start.effort);
    const effortsOk = obs.observerStarts.length > 0 && efforts.every((effort) => effort === spec.expectedEffort);
    checks.push(
      check(
        "observer-effort",
        effortsOk,
        `observerStarts=${String(obs.observerStarts.length)} efforts=${efforts.map((effort) => effort ?? "none").join(",") || "(none)"} expected=${spec.expectedEffort}`,
      ),
    );
  }

  // 8. Capsule freshness across pauses and hard host restart.
  {
    const mainSource = main === undefined ? undefined : sourceByRef(scopedSources, `${main.installation} ${main.nativeId}`);
    const mainCapsules = (mainSource === undefined ? [] : obs.capsules.filter((capsule) => capsule.sourceId === mainSource.id)).slice().sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    const minCapsules = spec.kind === "working" ? 3 : 2;
    const latest = mainCapsules.at(-1);
    const first = mainCapsules[0];
    let contiguous = mainCapsules.length > 0 && mainCapsules[0]!.lo === 0;
    let monotonic = true;
    for (let i = 1; i < mainCapsules.length; i += 1) {
      const previous = mainCapsules[i - 1]!;
      const current = mainCapsules[i]!;
      if (current.hi <= previous.hi) monotonic = false;
      if (current.lo > previous.hi) contiguous = false;
    }
    const freshAfterRestart =
      latest !== undefined && obs.restartAt > 0 && latest.createdAt > obs.restartAt && latest.handoffJson.includes(spec.postRestartMarker);
    const coversHead =
      mainSource !== undefined &&
      latest !== undefined &&
      mainSource.state === "active" &&
      latest.hi === mainSource.covered &&
      mainSource.covered <= mainSource.head;
    const hostRestarted = obs.hostGeneration === 1 && obs.events.includes("host.restart");
    checks.push(
      check(
        "capsule-freshness",
        mainCapsules.length >= minCapsules &&
          first !== undefined &&
          latest !== undefined &&
          latest.hi > first.hi &&
          contiguous &&
          monotonic &&
          freshAfterRestart &&
          coversHead &&
          hostRestarted,
        `capsules=${String(mainCapsules.length)} firstHi=${String(first?.hi ?? -1)} latestHi=${String(latest?.hi ?? -1)} covered=${String(mainSource?.covered ?? -1)} head=${String(mainSource?.head ?? -1)} freshAfterRestart=${String(freshAfterRestart)} contiguous=${String(contiguous)} hostRestarted=${String(hostRestarted)}`,
      ),
    );
  }

  return checks;
}

export function evaluateConcurrencyCheck(obs: ConcurrencyObservation): TimelineCheck {
  const passed =
    obs.calls === obs.jobs &&
    obs.capsules === obs.jobs &&
    obs.maxActive === obs.limit &&
    obs.maxActive <= obs.limit;
  return check(
    "bounded-concurrent-distillation",
    passed,
    `limit=${String(obs.limit)} maxActive=${String(obs.maxActive)} calls=${String(obs.calls)}/${String(obs.jobs)} capsules=${String(obs.capsules)}/${String(obs.jobs)} waitsTimedOut=${String(obs.timedOutWaits)}`,
  );
}

export function evaluateEventDrivenCheck(obs: EventDrivenObservation): TimelineCheck {
  const passed =
    obs.capsuleCount >= 1 &&
    obs.capsulesBeforeEnd === 0 &&
    obs.virtualDelayMs !== null &&
    obs.virtualDelayMs < obs.reconcileIntervalMs &&
    obs.virtualDelayMs <= 2_000;
  return check(
    "event-driven-distillation",
    passed,
    `capsules=${String(obs.capsuleCount)} beforeEnd=${String(obs.capsulesBeforeEnd)} delayMs=${String(obs.virtualDelayMs)} reconcileMs=${String(obs.reconcileIntervalMs)} observerCalls=${String(obs.observerCalls)} path=${obs.capsulePath ?? "(none)"}`,
  );
}

export interface SuiteRun {
  readonly suite: "working" | "holdout";
  readonly mode: "deterministic" | "hybrid";
  readonly scoreboard: Scoreboard;
  readonly observation: ScenarioObservation;
  readonly concurrency: ConcurrencyObservation;
  readonly eventDriven: EventDrivenObservation;
  readonly checks: readonly TimelineCheck[];
}

export async function runTimelineSuite(
  suite: "working" | "holdout",
  options: WorkdayScenarioOptions = {},
): Promise<SuiteRun> {
  const spec = SCENARIO_SPECS[suite];
  const mode: SuiteRun["mode"] = options.observerBinding === undefined ? "deterministic" : "hybrid";
  const observation = await runWorkdayScenario(suite, options);
  const concurrency = await runConcurrencyProbe(spec.concurrencyJobs, spec.concurrencyLimit);
  const eventDriven = await runEventDrivenProbe();
  const checks: TimelineCheck[] = [
    ...evaluateScenarioChecks(observation),
    evaluateConcurrencyCheck(concurrency),
    evaluateEventDrivenCheck(eventDriven),
  ];
  const scoreboard = new Scoreboard({ label: `continuity-timeline-${suite}${mode === "hybrid" ? "-hybrid" : ""}` });
  for (const item of checks) scoreboard.record(item.id, suite, item.passed, item.detail);
  return { suite, mode, scoreboard, observation, concurrency, eventDriven, checks };
}

export const TIMELINE_CHECK_IDS: readonly string[] = [
  "sources-no-zombie",
  "subagent-micro-workstreams",
  "child-parent-attachment",
  "git-root-scope",
  "observer-structured-output",
  "continuity-signals",
  "observer-effort",
  "capsule-freshness",
  "bounded-concurrent-distillation",
  "event-driven-distillation",
];

export function failingChecks(run: SuiteRun): readonly TimelineCheck[] {
  return run.checks.filter((item) => !item.passed);
}

export function describeChecks(checks: readonly TimelineCheck[]): string {
  return checks.map((item) => `${item.id}: ${item.passed ? "pass" : "FAIL"} (${item.detail})`).join("\n");
}
