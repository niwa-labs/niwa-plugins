import { expect, test } from "bun:test";
import { z } from "zod";

import { action, actionName, actionRef, grant, principalOf, record } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { sessionEnd, sessionStart, sessionTurnSubmit, sessionTurnWait } from "@niwa-labs/niwa/sessions/records";
import { actorHarness, baseStack, createNiwa, eventually, fakeHarness, openBoxes, sessions, tempHome, testClock } from "@niwa-labs/niwa/testing";
import type { TestClock } from "@niwa-labs/niwa/testing";
import { WatchStuck, runSubject, sessionSubject } from "@niwa-labs/niwa-watch/records";
import { RunPaused } from "@niwa-labs/niwa/workflow/records";

import {
  DiagnosticAgentError,
  TRIAGE_DIAGNOSTIC_ACTION,
  TRIAGE_READ_ONLY_ACTIONS,
  TriageReported,
  UnsafeTriageActions,
  disabledToolsForHarness,
  triage,
  triageAnalyze,
  triageGet,
  triageList,
} from "../src/index.ts";
import { DiagnosticToolCallGuard, normalizeToolCallArgs, parseVerdictValue } from "../src/agent.ts";
import type { TriageId, TriageVerdict } from "../src/index.ts";

const START = 1_700_000_000_000;
const TARGET_REF = "ncode-flash sess-001";
const TARGET_SUBJECT = sessionSubject("ncode-flash", "sess-001");
const TARGET_RUN = "run-abc123";
const TARGET_RUN_SUBJECT = runSubject(TARGET_RUN);

// Minimal fixture declarations of records written by sessions, requests, watch, and workflow.
const FixtureSessionStarted = record(
  "session.started",
  z.object({ session: z.string(), id: z.string(), cwd: z.string().optional(), run: z.string().optional(), mode: z.string().optional() }),
);
const FixtureTurnStarted = record("session.turn-started", z.object({ session: z.string(), turn: z.number() }));
const FixtureTurnEnded = record(
  "session.turn-ended",
  z.object({
    session: z.string(),
    turn: z.number(),
    how: z.string().optional(),
    diagnostic: z.string().optional(),
    failure: z.object({ kind: z.string(), detail: z.string().optional(), retryAfterMs: z.number().optional() }).optional(),
    hints: z.array(z.object({ kind: z.string(), path: z.string().optional(), host: z.string().optional(), detail: z.string().optional() })).optional(),
  }),
);
const FixtureActivity = record("session.activity", z.object({ session: z.string(), tool: z.string().optional() }));
const FixtureSessionEnded = record("session.ended", z.object({ session: z.string(), reason: z.string().optional() }));
const FixtureSessionMarked = record("session.marked", z.object({ session: z.string(), mark: z.string() }));
const FixtureRequestCreated = record(
  "request.created",
  z.object({
    id: z.string(),
    question: z.string(),
    to: z.object({ kind: z.string() }),
    from: z.object({ kind: z.string(), harness: z.string().optional(), id: z.string().optional() }).optional(),
  }),
);
const FixtureRequestAnswered = record("request.answered", z.object({ id: z.string(), answer: z.unknown() }));
const FixtureRunStarted = record("workflow.run.started", z.object({ run: z.string(), file: z.string().optional(), label: z.string().optional() }));
const FixtureStepStarted = record(
  "workflow.step.started",
  z.object({ run: z.string(), key: z.string(), attempt: z.number(), action: z.string(), inputHash: z.string(), operationId: z.string() }),
);
const FixtureStepSettled = record(
  "workflow.step.settled",
  z.object({
    run: z.string(),
    key: z.string(),
    attempt: z.number(),
    settledSeq: z.number(),
    outcome: z.object({ status: z.string(), error: z.string().optional(), reason: z.string().optional() }),
  }),
);
const FixtureStepResolved = record(
  "workflow.step.resolved",
  z.object({ run: z.string(), key: z.string().optional(), attempt: z.number(), choice: z.string() }),
);
const FixtureRunPauseRequested = record("workflow.run.pause-requested", z.object({ run: z.string(), kind: z.string().optional() }));
const FixtureRunFinished = record("workflow.run.finished", z.object({ run: z.string(), outcome: z.object({ status: z.string() }) }));

interface MockStartCall {
  readonly harness: string;
  readonly model?: string;
  readonly mode?: string;
  readonly tools?: unknown;
  readonly box?: unknown;
  readonly visible?: {
    readonly actions?: readonly (string | { readonly do: string; readonly ask?: boolean })[];
    readonly disabledTools?: readonly string[];
  };
  readonly schema?: unknown;
  readonly prompt: unknown;
}

interface MockSessionsHarness {
  readonly plugin: Plugin;
  readonly starts: MockStartCall[];
  readonly prompts: string[];
  readonly ended: string[];
  setResult(result: { status: "completed"; value: TriageVerdict } | { status: "timed-out" } | { status: "ended"; how: "failed"; diagnostic?: string }): void;
}

function mockSessionsHarness(initialVerdict?: TriageVerdict, options: { emitMark?: boolean } = {}): MockSessionsHarness {
  const emitMark = options.emitMark ?? true;
  const starts: MockStartCall[] = [];
  const prompts: string[] = [];
  const ended: string[] = [];
  let counter = 0;
  let nextResult:
    | { status: "completed"; value: TriageVerdict }
    | { status: "timed-out" }
    | { status: "ended"; how: "failed"; diagnostic?: string } = {
    status: "completed",
    value: initialVerdict ?? {
      category: "silent-stall",
      confidence: "high",
      summary: "Inspected transcript via session_read: agent hung waiting on an unresponsive subprocess.",
      recommendedAction: "interrupt-and-steer",
      evidence: ["session_read tail showed last Bash call started 14m ago with no output"],
      suggestedFix: "Interrupt the turn and instruct the agent to run the command with a timeout.",
    },
  };

  const mockPlugin = plugin("mock-sessions", (api) => {
    api.declare(
      FixtureSessionStarted,
      FixtureTurnStarted,
      FixtureTurnEnded,
      FixtureActivity,
      FixtureSessionEnded,
      FixtureSessionMarked,
      FixtureRequestCreated,
      FixtureRequestAnswered,
      WatchStuck,
      FixtureRunStarted,
      FixtureStepStarted,
      FixtureStepSettled,
      FixtureStepResolved,
      RunPaused,
      FixtureRunPauseRequested,
      FixtureRunFinished,
    );

    api.action(
      action(sessionStart, {
        recovery: "repeat",
        effect: "write",
        world: "local",
        run: (input, ctx) => {
          // session.start also accepts profile-only calls. Tier 2 must supply its resolved installation.
          if (input.harness === undefined) throw new Error("Tier 2 must start an explicit diagnostic harness");
          counter += 1;
          starts.push({
            harness: input.harness,
            model: input.model,
            mode: input.mode,
            tools: input.tools,
            box: (input as { box?: unknown }).box,
            visible: input.visible as MockStartCall["visible"],
            schema: input.schema,
            prompt: input.prompt,
          });
          const id = `s-${String(counter).padStart(6, "0")}`;
          const ref = `${input.harness} diag-${counter}`;
          if (emitMark) ctx.emit(FixtureSessionMarked, { session: ref, mark: `mark-${counter}` });
          return {
            session: id as never,
            ref,
            operation: `op-${counter}`,
            handle: { session: id, operation: `op-${counter}`, turn: 1 },
          };
        },
      }),
    );

    api.action(
      action(sessionTurnSubmit, {
        recovery: "repeat",
        effect: "write",
        world: "local",
        run: (input) => {
          prompts.push(input.message);
          return { handle: { session: input.session as string, operation: input.operation, turn: 1 } };
        },
      }),
    );

    api.action(
      action(sessionTurnWait, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: () => nextResult,
      }),
    );

    api.action(
      action(sessionEnd, {
        recovery: "repeat",
        effect: "write",
        world: "local",
        run: (input) => {
          ended.push(typeof input.session === "string" ? input.session : `${input.session.harness} ${input.session.native}`);
          return { ended: true };
        },
      }),
    );
  });

  return {
    plugin: mockPlugin,
    starts,
    prompts,
    ended,
    setResult(result) {
      nextResult = result;
    },
  };
}

interface Rig {
  readonly niwa: ReturnType<typeof createNiwa>;
  readonly clock: TestClock;
  readonly mock: MockSessionsHarness;
}

async function withRig(
  triagePlugin: Plugin,
  fn: (rig: Rig) => Promise<void>,
  initialVerdict?: TriageVerdict,
  options: { emitMark?: boolean } = {},
): Promise<void> {
  const home = await tempHome();
  const clock = testClock(START);
  const mock = mockSessionsHarness(initialVerdict, options);
  const niwa = createNiwa({ home: home.path, clock });
  try {
    niwa.use(mock.plugin, triagePlugin);
    await niwa.serve();
    await fn({ niwa, clock, mock });
    expect(clock.failures()).toEqual([]);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
}

test("rejects any non-read-only action in triage configuration", () => {
  expect(() => triage({ readOnlyActions: ["session.read", "session.send"] })).toThrow(UnsafeTriageActions);
  expect(() => triage({ readOnlyActions: ["proc.run"] })).toThrow(UnsafeTriageActions);
  expect(() => triage({ readOnlyActions: [] })).toThrow(UnsafeTriageActions);
});

test("Tier 1 classifies open owner request at zero token cost", async () => {
  await withRig(triage({ harness: "ncode-flash", auto: false }), async ({ niwa, mock }) => {
    await niwa.emit(FixtureSessionStarted, { session: TARGET_REF, id: "s-aaaaaa" });
    await niwa.emit(FixtureTurnStarted, { session: TARGET_REF, turn: 1 });
    await niwa.emit(FixtureRequestCreated, {
      id: "req-111111",
      question: "permission",
      to: { kind: "owner" },
      from: { kind: "session", harness: "ncode-flash", id: "sess-001" },
    });

    // Also verifies resolving by Niwa session id (`s-aaaaaa`) and compact default receipt.
    const report = await niwa.call(triageAnalyze, { subject: "s-aaaaaa" });
    expect(report.tier).toBe("deterministic");
    expect(report.subject).toBe(TARGET_SUBJECT);
    expect(report.verdict.category).toBe("waiting-human");
    expect(report.verdict.confidence).toBe("high");
    expect(report.verdict.evidence).toBeUndefined();
    expect(report.verdict.recommendedAction).toBeUndefined();
    expect(mock.starts).toHaveLength(0);

    const listed = await niwa.call(triageList, { subject: "s-aaaaaa" });
    expect(listed.reports).toHaveLength(1);
    expect(listed.reports[0]?.id).toBe(report.id);
    expect(listed.reports[0]?.verdict.evidence).toBeUndefined();
    expect(listed.reports[0]?.verdict.suggestedFix).toBeUndefined();

    const fetched = await niwa.call(triageGet, { id: report.id });
    expect(fetched.id).toBe(report.id);
    expect(fetched.verdict.recommendedAction).toBe("wait-for-owner");
  });
});

test("Tier 1 classifies sandbox denial hints and box-refused failures", async () => {
  await withRig(triage({ harness: "ncode-flash", auto: false }), async ({ niwa, mock }) => {
    await niwa.emit(FixtureSessionStarted, { session: TARGET_REF, id: "s-bbbbbb" });
    await niwa.emit(FixtureTurnStarted, { session: TARGET_REF, turn: 1 });
    await niwa.emit(FixtureTurnEnded, {
      session: TARGET_REF,
      turn: 1,
      how: "failed",
      diagnostic: "EACCES reading /etc/secret-config",
      failure: { kind: "box-refused", detail: "sandbox blocked path" },
      hints: [{ kind: "path-denied", path: "/etc/secret-config" }],
    });

    const report = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, includeReport: true });
    expect(report.tier).toBe("deterministic");
    expect(report.verdict.category).toBe("box-denied");
    expect(report.verdict.recommendedAction).toBe("widen-box");
    expect(report.verdict.evidence?.join(" ")).toContain("/etc/secret-config");
    expect(mock.starts).toHaveLength(0);
  });
});

test("Tier 1 classifies structured TurnFailure categories deterministically", async () => {
  await withRig(triage({ harness: "ncode-flash", auto: false }), async ({ niwa, mock }) => {
    await niwa.emit(FixtureSessionStarted, { session: TARGET_REF, id: "s-cccccc" });
    await niwa.emit(FixtureTurnEnded, {
      session: TARGET_REF,
      turn: 1,
      how: "failed",
      failure: { kind: "rate-limit", detail: "HTTP 429", retryAfterMs: 30_000 },
    });

    const rate = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, includeReport: true });
    expect(rate.tier).toBe("deterministic");
    expect(rate.verdict.category).toBe("rate-limited");
    expect(rate.verdict.recommendedAction).toBe("retry");

    await niwa.emit(FixtureTurnEnded, {
      session: TARGET_REF,
      turn: 2,
      how: "failed",
      failure: { kind: "quota", detail: "plan quota exceeded" },
    });

    const quota = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, includeReport: true });
    expect(quota.tier).toBe("deterministic");
    expect(quota.verdict.category).toBe("auth-or-quota");
    expect(quota.verdict.recommendedAction).toBe("switch-harness-or-model");
    expect(mock.starts).toHaveLength(0);
  });
});

test("Tier 2 escalates grey-zone silent stall with niwa-only read-only tools and always cleans up", async () => {
  await withRig(triage({ harness: "ncode-flash", model: "minimax/MiniMax-M3.1-Flash", auto: false }), async ({ niwa, mock }) => {
    await niwa.emit(FixtureSessionStarted, { session: TARGET_REF, id: "s-dddddd" });
    await niwa.emit(FixtureTurnStarted, { session: TARGET_REF, turn: 1 });
    await niwa.emit(FixtureActivity, { session: TARGET_REF, tool: "Bash" });
    await niwa.emit(WatchStuck, { subject: TARGET_SUBJECT, since: START + 600_000, last: START, kind: "silent" });

    const report = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, mode: "auto", includeReport: true });
    expect(report.tier).toBe("agent");
    expect(report.harness).toBe("ncode-flash");
    expect(report.triageSession).toBe("s-000001");
    expect(report.verdict.category).toBe("silent-stall");
    expect(report.verdict.recommendedAction).toBe("interrupt-and-steer");

    // Verify strict read-only sandbox & tool isolation on session.start.
    expect(mock.starts).toHaveLength(1);
    const launch = mock.starts[0]!;
    expect(launch.harness).toBe("ncode-flash");
    expect(launch.model).toBe("minimax/MiniMax-M3.1-Flash");
    expect(launch.mode).toBe("full");
    expect(launch.tools).toBe("niwa-only");
    expect(launch.box).toEqual({ only: [{ read: "." }] });
    const actionNames = (launch.visible?.actions ?? []).map((spec) => typeof spec === "string" ? spec : spec.do);
    expect(actionNames).toEqual([TRIAGE_DIAGNOSTIC_ACTION]);
    for (const raw of TRIAGE_READ_ONLY_ACTIONS) expect(actionNames).not.toContain(raw);
    expect(actionNames).not.toContain("session.send");
    expect(actionNames).not.toContain("session.end");
    expect(actionNames).not.toContain("workflow.cancel");
    // ncode does not support disabledTools; the read-only box still confines the session.
    expect(launch.visible?.disabledTools).toBeUndefined();
    expect(JSON.stringify(launch.prompt)).not.toContain("READ-ONLY");
    const promptText = JSON.stringify(mock.prompts.at(-1) ?? "");
    expect(promptText).toContain("s-dddddd");
    expect(promptText).toContain("triage_diagnostic_call");
    expect(promptText).not.toContain("HARD BUDGET");
    expect(promptText).not.toContain("Make at most");
    expect(promptText).toContain("recommendedAction");

    // Verify ephemeral triage session was ended in finally.
    expect(mock.ended).toEqual(["s-000001"]);
  });
});

test("Tier 2 failure falls back gracefully in auto mode, throws in agent mode, and still ends session", async () => {
  await withRig(triage({ harness: "ncode-flash", auto: false }), async ({ niwa, mock }) => {
    await niwa.emit(FixtureSessionStarted, { session: TARGET_REF, id: "s-eeeeee" });
    await niwa.emit(FixtureTurnStarted, { session: TARGET_REF, turn: 1 });
    mock.setResult({ status: "timed-out" });

    const fallback = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, mode: "auto", includeReport: true });
    expect(fallback.tier).toBe("deterministic");
    expect(fallback.verdict.category).toBe("silent-stall");
    expect(fallback.escalationNote).toContain("timed-out");
    expect(mock.ended).toEqual(["s-000001"]);

    await expect(niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, mode: "agent" })).rejects.toThrow(DiagnosticAgentError);
    expect(mock.ended).toEqual(["s-000001", "s-000002"]);
  });
});

test("auto shadow subscriptions handle watch.stuck, workflow.run.paused, cooldown, and anti-recursion", async () => {
  await withRig(
    triage({ harness: "ncode-flash", auto: true, cooldownMs: 60_000 }),
    async ({ niwa, clock, mock }) => {
      await niwa.emit(FixtureSessionStarted, { session: TARGET_REF, id: "s-ffffff" });
      await niwa.emit(FixtureTurnStarted, { session: TARGET_REF, turn: 1 });

      // 1. watch.stuck triggers automatic shadow triage.
      await niwa.emit(WatchStuck, { subject: TARGET_SUBJECT, since: START + 600_000, last: START, kind: "silent" });
      await eventually(async () => (await niwa.call(triageList, { subject: TARGET_SUBJECT })).reports.length === 1);
      const first = (await niwa.call(triageList, { subject: TARGET_SUBJECT })).reports[0];
      expect(first?.trigger).toBe("watch.stuck");
      expect(first?.tier).toBe("agent");

      // 2. watch.stuck on triage's OWN ephemeral session (`ncode-flash diag-1`) MUST be ignored!
      const ownSubject = sessionSubject("ncode-flash", "diag-1");
      await niwa.emit(WatchStuck, { subject: ownSubject, since: START + 600_000, last: START, kind: "silent" });
      await clock.advance(1_000);
      const ownReports = await niwa.call(triageList, { subject: ownSubject });
      expect(ownReports.reports).toHaveLength(0);

      // 3. Duplicate watch.stuck within cooldownMs is suppressed.
      await niwa.emit(WatchStuck, { subject: TARGET_SUBJECT, since: START + 601_000, last: START, kind: "silent" });
      await clock.advance(5_000);
      expect((await niwa.call(triageList, { subject: TARGET_SUBJECT })).reports).toHaveLength(1);

      // 4. After cooldownMs elapses, another watch.stuck is triaged.
      await clock.advance(60_000);
      await niwa.emit(WatchStuck, { subject: TARGET_SUBJECT, since: START + 700_000, last: START, kind: "silent" });
      await eventually(async () => (await niwa.call(triageList, { subject: TARGET_SUBJECT })).reports.length === 2);

      // 5. workflow.run.paused triggers automatic shadow triage on the run.
      await niwa.emit(FixtureRunStarted, { run: TARGET_RUN, file: "demo.ts", label: "demo" });
      await niwa.emit(RunPaused, { run: TARGET_RUN as never, reason: "step failed with HTTP 429 rate limit", key: "step-1" });
      await eventually(async () => (await niwa.call(triageList, { subject: TARGET_RUN })).reports.length === 1);
      const pausedReport = (await niwa.call(triageList, { subject: TARGET_RUN })).reports[0];
      expect(pausedReport?.subject).toBe(TARGET_RUN_SUBJECT);
      expect(pausedReport?.trigger).toBe("workflow.run.paused");
      expect(pausedReport?.tier).toBe("deterministic");
      expect(pausedReport?.verdict.category).toBe("rate-limited");

      // Confirm only the two silent-stall session triages launched Tier 2 agents (not the own session or rate-limited run).
      expect(mock.starts).toHaveLength(2);
      expect(mock.ended).toHaveLength(2);

      // Verify triage.reported records exist in journal.
      const rows = (await niwa.records.read()).filter((r) => r.type === TriageReported.name);
      expect(rows).toHaveLength(3);
    },
  );
});

test("Tier 1 classifies paused workflow run with deadline and shielded-cancel", async () => {
  await withRig(triage({ harness: "ncode-flash", auto: false }), async ({ niwa, mock }) => {
    await niwa.emit(FixtureRunStarted, { run: TARGET_RUN, file: "deploy.ts" });
    await niwa.emit(FixtureRunPauseRequested, { run: TARGET_RUN, kind: "deadline" });

    const deadlineReport = await niwa.call(triageAnalyze, { subject: TARGET_RUN, includeReport: true });
    expect(deadlineReport.tier).toBe("deterministic");
    expect(deadlineReport.verdict.category).toBe("waiting-human");
    expect(deadlineReport.verdict.recommendedAction).toBe("wait-for-owner");

    await niwa.emit(WatchStuck, { subject: TARGET_RUN_SUBJECT, since: START + 60_000, last: START, kind: "shielded-cancel" });
    const shieldReport = await niwa.call(triageAnalyze, { subject: TARGET_RUN_SUBJECT, includeReport: true });
    expect(shieldReport.tier).toBe("deterministic");
    expect(shieldReport.verdict.category).toBe("shielded-cancel");
    expect(shieldReport.verdict.recommendedAction).toBe("cancel");
    expect(mock.starts).toHaveLength(0);
  });
});

test("parseVerdictValue extracts JSON verdict after multi-step tool narration", () => {
  const mixed = [
    "I'll inspect the run's recorded state to confirm the pause details.",
    "Checking {step: call-1~auth} in journal records...",
    JSON.stringify({
      category: "workflow-error",
      confidence: "high",
      summary: "Authorization denied for session.start.codex-sol.",
      recommendedAction: "retry",
      evidence: ["niwa.access.decided denied call:session.start.codex-sol"],
    }),
  ].join("\n");

  const parsed = parseVerdictValue(mixed);
  expect(parsed.category).toBe("workflow-error");
  expect(parsed.confidence).toBe("high");
  expect(parsed.recommendedAction).toBe("retry");
});

test("Tier 1 clears stale watch.stuck flag once session.ended is recorded", async () => {
  await withRig(triage({ harness: "ncode-flash", auto: false }), async ({ niwa, mock }) => {
    await niwa.emit(FixtureSessionStarted, { session: TARGET_REF, id: "s-999999" });
    await niwa.emit(FixtureTurnStarted, { session: TARGET_REF, turn: 1 });
    await niwa.emit(WatchStuck, { subject: TARGET_SUBJECT, since: START + 600_000, last: START, kind: "silent" });
    await niwa.emit(FixtureSessionEnded, { session: TARGET_REF, reason: "manual stop" });

    const report = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, mode: "auto", includeReport: true });
    expect(report.tier).toBe("deterministic");
    expect(report.verdict.category).toBe("recovered");
    expect(report.verdict.recommendedAction).toBe("none");
    expect(mock.starts).toHaveLength(0);
  });
});

test("Tier 1 reads workflow.step.* errors for paused runs and clears pause after workflow.step.resolved", async () => {
  await withRig(triage({ harness: "ncode-flash", auto: false }), async ({ niwa, mock }) => {
    await niwa.emit(FixtureRunStarted, { run: TARGET_RUN, file: "deploy.ts" });
    await niwa.emit(FixtureStepStarted, {
      run: TARGET_RUN,
      key: "build",
      attempt: 1,
      action: "proc.run",
      inputHash: "h1",
      operationId: "op1",
    });
    await niwa.emit(FixtureStepSettled, {
      run: TARGET_RUN,
      key: "build",
      attempt: 1,
      settledSeq: 1,
      outcome: { status: "failed", error: "sandbox blocked path /etc/secret" },
    });
    await niwa.emit(RunPaused, { run: TARGET_RUN as never, reason: "step failed", key: "build", choices: ["retry", "skip", "cancel"] });

    const pausedReport = await niwa.call(triageAnalyze, { subject: TARGET_RUN, mode: "deterministic", includeReport: true });
    expect(pausedReport.verdict.category).toBe("workflow-error");
    expect(pausedReport.verdict.evidence).toContain("step error: build: sandbox blocked path /etc/secret");

    await niwa.emit(FixtureStepResolved, { run: TARGET_RUN, key: "build", attempt: 1, choice: "retry" });
    const resumedReport = await niwa.call(triageAnalyze, { subject: TARGET_RUN, mode: "deterministic", includeReport: true });
    expect(resumedReport.verdict.category).toBe("unknown");
    expect(resumedReport.verdict.evidence).toContain("step build: proc.run");
    expect(resumedReport.verdict.evidence).toContain("pause resolved (retry)");
    expect(mock.starts).toHaveLength(0);
  });
});

test("triage.list supports newest-first cursor pagination, summary truncation, trigger/since filters, and strict limits", async () => {
  const longSummary = "A".repeat(320);
  await withRig(
    triage({ harness: "ncode-flash", auto: false }),
    async ({ niwa, clock }) => {
      await niwa.emit(FixtureSessionStarted, { session: TARGET_REF, id: "s-page01" });
      await niwa.emit(FixtureTurnStarted, { session: TARGET_REF, turn: 1 });

      const ids: TriageId[] = [];
      for (let i = 0; i < 12; i += 1) {
        await clock.advance(1_000);
        const receipt = await niwa.call(triageAnalyze, {
          subject: TARGET_SUBJECT,
          mode: i === 11 ? "agent" : "deterministic",
          trigger: i % 2 === 0 ? "manual" : "watch.stuck",
        });
        ids.push(receipt.id);
      }

      // Default limit is 10, newest-first (at DESC, id DESC).
      const page1 = await niwa.call(triageList, {});
      expect(page1.reports).toHaveLength(10);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeDefined();
      expect(page1.reports[0]?.id).toBe(ids[11]);
      expect(page1.reports[0]?.verdict.summaryTruncated).toBe(true);
      expect(Array.from(page1.reports[0]!.verdict.summary).length).toBeLessThanOrEqual(240);
      expect(page1.reports[0]?.verdict.evidence).toBeUndefined();

      const page2 = await niwa.call(triageList, { cursor: page1.nextCursor });
      expect(page2.reports).toHaveLength(2);
      expect(page2.hasMore).toBeUndefined();
      expect(page2.nextCursor).toBeUndefined();
      expect([...page1.reports, ...page2.reports].map((r) => r.id)).toEqual([...ids].reverse());

      // detail: "full" returns full verdict and evidence.
      const fullPage = await niwa.call(triageList, { detail: "full", limit: 1 });
      expect(fullPage.reports).toHaveLength(1);
      expect(fullPage.reports[0]?.verdict.summary).toBe(longSummary);
      expect(fullPage.reports[0]?.verdict.evidence).toEqual(["long evidence"]);

      // trigger & since filters.
      const stuckOnly = await niwa.call(triageList, { trigger: "watch.stuck" });
      expect(stuckOnly.reports).toHaveLength(6);
      expect(stuckOnly.reports.every((r) => r.trigger === "watch.stuck")).toBe(true);

      const recentOnly = await niwa.call(triageList, { since: START + 10_000 });
      expect(recentOnly.reports).toHaveLength(3);

      // Mismatched cursor filter or corrupted cursor is rejected.
      await expect(niwa.call(triageList, { cursor: page1.nextCursor, trigger: "manual" })).rejects.toThrow();
      await expect(niwa.call(triageList, { cursor: "not-a-valid-cursor!!!" })).rejects.toThrow();

      // Strict integer limits (1..100).
      await expect(niwa.call(triageList, { limit: 0 })).rejects.toThrow();
      await expect(niwa.call(triageList, { limit: -1 })).rejects.toThrow();
      await expect(niwa.call(triageList, { limit: 1.5 })).rejects.toThrow();
      await expect(niwa.call(triageList, { limit: 101 })).rejects.toThrow();
    },
    {
      category: "silent-stall",
      confidence: "high",
      summary: longSummary,
      recommendedAction: "interrupt-and-steer",
      evidence: ["long evidence"],
      suggestedFix: "restart",
    },
  );
});

test("triage plugin declares its summary", () => {
  expect(triage().summary).toBe("Diagnose stuck or failing runs and sessions");
});



test("Tier 2 disables mutating harness tools only on supporting harnesses", async () => {
  await withRig(triage({ harness: "ncode-flash", auto: false }), async ({ niwa, mock }) => {
    await niwa.emit(FixtureSessionStarted, { session: TARGET_REF, id: "s-eeeeee" });
    await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, mode: "agent", harness: "zcode-flash" });
    await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, mode: "agent", harness: "ncode-flash" });
    expect(mock.starts).toHaveLength(2);
    expect(mock.starts[0]?.visible?.disabledTools).toContain("Bash");
    expect(mock.starts[0]?.box).toEqual({ only: [{ read: "." }] });
    expect(mock.starts[1]?.visible?.disabledTools).toBeUndefined();
    expect(mock.starts[1]?.box).toEqual({ only: [{ read: "." }] });
  });
});

test("disabledToolsForHarness uses an authoritative kind and falls back to the installation name", () => {
  expect(disabledToolsForHarness("ncode", "codex-ncode")).toBeUndefined();
  expect(disabledToolsForHarness("codex", "ncode")).toEqual(["shell", "web_search"]);
  expect(disabledToolsForHarness("claude-code", "plain")).toContain("Bash");
  expect(disabledToolsForHarness(undefined, "zcode-flash")).toContain("Bash");
  expect(disabledToolsForHarness(undefined, "ncode-flash")).toBeUndefined();
});

test("DiagnosticToolCallGuard normalizes arguments and mechanically enforces allowlist, budget, and repeats", () => {
  expect(normalizeToolCallArgs({ b: 2, a: { d: 4, c: 3 } })).toBe(
    normalizeToolCallArgs({ a: { c: 3, d: 4 }, b: 2 }),
  );
  const guard = new DiagnosticToolCallGuard(2, ["session.read", "session.list"]);
  const disallowed = guard.decide("session.send", {});
  expect(disallowed.allowed).toBe(false);
  if (!disallowed.allowed) expect(disallowed.reason).toBe("action-not-allowed");
  expect(guard.callCount).toBe(0);
  expect(guard.decide("session.read", { b: 1, a: 2 }).allowed).toBe(true);
  const repeated = guard.decide("session.read", { a: 2, b: 1 });
  expect(repeated.allowed).toBe(false);
  if (!repeated.allowed) expect(repeated.reason).toBe("duplicate-call");
  expect(guard.callCount).toBe(1);
  expect(guard.decide("session.read", { a: 3 }).allowed).toBe(true);
  const exhausted = guard.decide("session.list", {});
  expect(exhausted.allowed).toBe(false);
  if (!exhausted.allowed) expect(exhausted.reason).toBe("budget-exhausted");
  expect(guard.remaining).toBe(0);
});

test("Tier 2 mechanically denies repeated and over-budget tool calls through the bound proxy", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const outcomes: Array<{ tool: string; ok: boolean; message?: string }> = [];
  const actor = actorHarness({
    id: "actor-harness",
    host,
    actor: async (ctx) => {
      const call = async (tool: string, input: Record<string, unknown>) => {
        try {
          await ctx.callTool(tool, input);
          outcomes.push({ tool, ok: true });
        } catch (error) {
          outcomes.push({ tool, ok: false, message: error instanceof Error ? error.message : String(error) });
        }
      };
      await call("session.running", { limit: 1 });
      const proxy = (action: string, input: Record<string, unknown>) =>
        call(TRIAGE_DIAGNOSTIC_ACTION, { action, input });
      await proxy("session.running", { limit: 1 });
      await proxy("session.running", { limit: 1 });
      await proxy("session.list", { limit: 1 });
      await proxy("harness.list", { limit: 1 });
      await proxy("session.send", { session: "s-any", message: "nope" });
      await proxy("session.running", {});
      return {
        text: JSON.stringify({
          category: "unknown",
          confidence: "low",
          summary: "Mechanical call guard exercised.",
          recommendedAction: "none",
          evidence: ["Tier 2 ask rules exercised the guard"],
        }),
      };
    },
  });
  const stack = baseStack({ harnesses: [actor.binding], sandbox: openBoxes() });
  host.use(
    ...stack.plugins.filter((plugin) => plugin.name !== "sessions"),
    sessions({
      harnesses: [actor.binding],
      sandbox: openBoxes(),
      niwaMcp: { command: "echo", args: [] },
    }),
    triage({ harness: "actor-harness", auto: false, maxToolCalls: 2 }),
  );
  await host.serve();
  try {
    const report = await host.call(triageAnalyze, {
      subject: "session:actor-harness target",
      mode: "agent",
      maxToolCalls: 2,
    });
    expect(report.tier).toBe("agent");
    expect(outcomes).toHaveLength(7);
    // Raw read-only tools are hidden; only the scoped proxy action is callable.
    expect(outcomes[0]?.ok).toBe(false);
    expect(outcomes[1]?.ok).toBe(true);
    expect(outcomes[2]?.ok).toBe(false);
    expect(outcomes[2]?.message ?? "").toMatch(/duplicate|denied|refused/i);
    expect(outcomes[3]?.ok).toBe(true);
    expect(outcomes[4]?.ok).toBe(false);
    expect(outcomes[4]?.message ?? "").toMatch(/budget|denied|refused/i);
    expect(outcomes[5]?.ok).toBe(false);
    expect(outcomes[5]?.message ?? "").toMatch(/allowlist|not allowed|denied|refused/i);
    expect(outcomes[6]?.ok).toBe(false);
  } finally {
    await actor.dispose();
    await host.close();
    await home.cleanup();
  }
});


test("Tier 2 fails closed when a harness cannot enforce the niwa-only guard", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const fake = fakeHarness({ id: "unsupported" });
  const stack = baseStack();
  host.use(
    ...stack.plugins.filter((plugin) => plugin.name !== "sessions"),
    sessions({
      harnesses: [fake.binding],
      sandbox: openBoxes(),
      niwaMcp: { command: "echo", args: [] },
    }),
    triage({ harness: "unsupported", auto: false }),
  );
  await host.serve();
  try {
    await expect(
      host.call(triageAnalyze, {
        subject: "session:unsupported target",
        mode: "agent",
      }),
    ).rejects.toThrow(/niwa-only|guard cannot be enforced/i);
    expect(fake.control.sent).toHaveLength(0);
  } finally {
    await host.close();
    await home.cleanup();
  }
});


const demoDanger = actionRef("demo.danger", {
  description: "Test action with an owner ask rule",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

test("concurrent diagnostics keep ownership askers intact and dispatch proxied tools", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  let askerCalls = 0;
  let diagEntered = 0;
  let resolveBothDiags: () => void = () => undefined;
  const bothDiags = new Promise<void>((resolve) => { resolveBothDiags = resolve; });
  let resolveBystander: () => void = () => undefined;
  const bystanderSettled = new Promise<void>((resolve) => { resolveBystander = resolve; });
  const diagOutcomes: Array<{ ok: boolean; message?: string }> = [];
  let bystanderOutcome: { ok: boolean; message?: string } | undefined;

  const actor = actorHarness({
    id: "actor-harness",
    host,
    actor: async (ctx) => {
      if (ctx.promptText.includes("READ-ONLY shadow diagnostician")) {
        diagEntered += 1;
        if (diagEntered === 2) resolveBothDiags();
        try {
          await ctx.callTool(TRIAGE_DIAGNOSTIC_ACTION, { action: "session.running", input: { limit: 1 } });
          diagOutcomes.push({ ok: true });
        } catch (error) {
          diagOutcomes.push({ ok: false, message: error instanceof Error ? error.message : String(error) });
        }
        await bystanderSettled;
        return {
          text: JSON.stringify({
            category: "unknown",
            confidence: "low",
            summary: "Concurrent diagnostic proxied a real read-only action.",
            recommendedAction: "none",
            evidence: ["session.running succeeded through the bound diagnostic proxy"],
          }),
        };
      }
      await bothDiags;
      try {
        await ctx.callTool("demo.danger", {});
        bystanderOutcome = { ok: true };
      } catch (error) {
        bystanderOutcome = { ok: false, message: error instanceof Error ? error.message : String(error) };
      } finally {
        resolveBystander();
      }
      return { text: "bystander complete" };
    },
  });

  const demoAsker = plugin("demo-asker", (api) => {
    api.asker(async () => {
      askerCalls += 1;
      return "refused";
    });
    api.action(
      action(demoDanger, {
        recovery: "repeat",
        effect: "write",
        world: "local",
        run: () => ({ ok: true }),
      }),
    );
  });

  const stack = baseStack({ harnesses: [actor.binding], sandbox: openBoxes() });
  host.use(
    ...stack.plugins.filter((plugin) => plugin.name !== "sessions"),
    sessions({
      harnesses: [actor.binding],
      sandbox: openBoxes(),
      niwaMcp: { command: "echo", args: [] },
    }),
    demoAsker,
    triage({ harness: "actor-harness", auto: false }),
  );
  await host.serve();
  try {
    await host.call(sessionStart, {
      harness: "actor-harness",
      prompt: "bystander turn",
      cwd: home.path,
      visible: { actions: [{ do: "demo.danger", ask: true }] },
    });
    const [one, two] = await Promise.all([
      host.call(triageAnalyze, { subject: "session:actor-harness one", mode: "agent" }),
      host.call(triageAnalyze, { subject: "session:actor-harness two", mode: "agent" }),
    ]);
    expect(one.tier).toBe("agent");
    expect(two.tier).toBe("agent");
    expect(diagOutcomes).toEqual([{ ok: true }, { ok: true }]);
    expect(bystanderOutcome?.ok).toBe(false);
    expect(bystanderOutcome?.message ?? "").toMatch(/refused by the owner/);
    expect(askerCalls).toBe(1);
  } finally {
    await actor.dispose();
    await host.close();
    await home.cleanup();
  }
});


test("Tier 2 fails closed when the diagnostic session mark cannot be bound and still cleans up", async () => {
  await withRig(
    triage({ harness: "ncode-flash", auto: false }),
    async ({ niwa, mock }) => {
      await expect(
        niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, mode: "agent" }),
      ).rejects.toThrow(/session\.marked|unguarded|guard/i);
      expect(mock.ended).toHaveLength(1);
    },
    undefined,
    { emitMark: false },
  );
});


test("restricted callers cannot escalate read-only actions through the diagnostic proxy", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const outcomes: Array<{ tool: string; ok: boolean; message?: string }> = [];
  const actor = actorHarness({
    id: "actor-harness",
    host,
    actor: async (ctx) => {
      for (const action of ["session.running", "session.list"]) {
        try {
          await ctx.callTool(TRIAGE_DIAGNOSTIC_ACTION, { action, input: { limit: 1 } });
          outcomes.push({ tool: action, ok: true });
        } catch (error) {
          outcomes.push({ tool: action, ok: false, message: error instanceof Error ? error.message : String(error) });
        }
      }
      return {
        text: JSON.stringify({
          category: "unknown",
          confidence: "low",
          summary: "Restricted caller diagnostic.",
          recommendedAction: "none",
          evidence: ["restricted caller probe"],
        }),
      };
    },
  });
  const stack = baseStack({ harnesses: [actor.binding], sandbox: openBoxes() });
  host.use(
    ...stack.plugins.filter((plugin) => plugin.name !== "sessions"),
    sessions({
      harnesses: [actor.binding],
      sandbox: openBoxes(),
      niwaMcp: { command: "echo", args: [] },
    }),
    triage({ harness: "actor-harness", auto: false }),
  );
  await host.serve();
  try {
    const restrictedRules = [
      "triage.analyze",
      "triage.diagnostic.call",
      "session.start@actor-harness",
      "session.turn-wait",
      "session.end",
      "session.overview",
    ];
    const restrictedPrincipal = principalOf("client", "restricted-roles-reviewer");
    host.issueToken(restrictedPrincipal, { grant: grant(restrictedRules) });
    const restricted = host.scope(restrictedPrincipal, () => grant(restrictedRules));
    await expect(restricted.call(actionName("session.list"), { limit: 1 })).rejects.toThrow(/not in the grant|denied/i);
    await expect(
      restricted.call(triageAnalyze, { subject: "session:actor-harness restricted", mode: "agent" }),
    ).rejects.toThrow(/triage diagnostics require at least one permitted read-only action|denied|no permitted/i);
    expect(outcomes).toHaveLength(0);

    const readerRules = [
      "triage.analyze",
      "triage.diagnostic.call",
      "session.start@actor-harness",
      "session.turn-wait",
      "session.end",
      "session.overview",
      "session.running",
    ];
    const readerPrincipal = principalOf("client", "restricted-roles-reader");
    host.issueToken(readerPrincipal, { grant: grant(readerRules) });
    const reader = host.scope(readerPrincipal, () => grant(readerRules));
    const report = await reader.call(triageAnalyze, { subject: "session:actor-harness reader", mode: "agent" });
    expect(report.tier).toBe("agent");
    expect(outcomes.find((o) => o.tool === "session.running")?.ok).toBe(true);
    expect(outcomes.find((o) => o.tool === "session.list")?.ok).toBe(false);
    expect(outcomes.find((o) => o.tool === "session.list")?.message ?? "").toMatch(/allowlist|not allowed|denied|refused/i);
  } finally {
    await actor.dispose();
    await host.close();
    await home.cleanup();
  }
});


test("Tier 2 counts invalid proxied dispatches against the hard budget", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const outcomes: Array<{ ok: boolean; message?: string }> = [];
  const actor = actorHarness({
    id: "actor-harness",
    host,
    actor: async (ctx) => {
      const call = async (input: unknown) => {
        try {
          await ctx.callTool(TRIAGE_DIAGNOSTIC_ACTION, { action: "session.running", input });
          outcomes.push({ ok: true });
        } catch (error) {
          outcomes.push({ ok: false, message: error instanceof Error ? error.message : String(error) });
        }
      };
      await call({ limit: 0 });
      await call({ limit: 0 });
      await call({ limit: 1 });
      return {
        text: JSON.stringify({
          category: "unknown",
          confidence: "low",
          summary: "Invalid and repeated dispatch budget check.",
          recommendedAction: "none",
          evidence: ["invalid proxied input consumed the single call"],
        }),
      };
    },
  });
  const stack = baseStack({ harnesses: [actor.binding], sandbox: openBoxes() });
  host.use(
    ...stack.plugins.filter((plugin) => plugin.name !== "sessions"),
    sessions({
      harnesses: [actor.binding],
      sandbox: openBoxes(),
      niwaMcp: { command: "echo", args: [] },
    }),
    triage({ harness: "actor-harness", auto: false, maxToolCalls: 1 }),
  );
  await host.serve();
  try {
    const report = await host.call(triageAnalyze, {
      subject: "session:actor-harness budget",
      mode: "agent",
      maxToolCalls: 1,
    });
    expect(report.tier).toBe("agent");
    expect(outcomes).toHaveLength(3);
    expect(outcomes[0]?.ok).toBe(false);
    expect(outcomes[0]?.message ?? "").not.toMatch(/duplicate|budget/i);
    expect(outcomes[1]?.ok).toBe(false);
    expect(outcomes[1]?.message ?? "").toMatch(/duplicate|denied|refused/i);
    expect(outcomes[2]?.ok).toBe(false);
    expect(outcomes[2]?.message ?? "").toMatch(/budget|denied|refused/i);
  } finally {
    await actor.dispose();
    await host.close();
    await home.cleanup();
  }
});
