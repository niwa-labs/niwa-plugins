import { expect, test } from "bun:test";
import { z } from "zod";

import { action, record } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import type { Plugin } from "@niwa-labs/plugin";
import { sessionEnd, sessionStart, sessionTurnWait } from "@niwa-labs/sessions/records";
import { createNiwa, eventually, tempHome, testClock } from "@niwa-labs/testing";
import type { TestClock } from "@niwa-labs/testing";
import { WatchStuck, runSubject, sessionSubject } from "@niwa-labs/watch/records";
import { RunPaused } from "@niwa-labs/workflow/records";

import {
  DiagnosticAgentError,
  TRIAGE_READ_ONLY_ACTIONS,
  TriageReported,
  UnsafeTriageActions,
  triage,
  triageAnalyze,
  triageGet,
  triageList,
} from "../src/index.ts";
import { parseVerdictValue } from "../src/agent.ts";
import type { TriageVerdict } from "../src/index.ts";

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
  readonly visible?: { readonly actions?: readonly string[] };
  readonly schema?: unknown;
  readonly prompt: unknown;
}

interface MockSessionsHarness {
  readonly plugin: Plugin;
  readonly starts: MockStartCall[];
  readonly ended: string[];
  setResult(result: { status: "completed"; value: TriageVerdict } | { status: "timed-out" } | { status: "ended"; how: "failed"; diagnostic?: string }): void;
}

function mockSessionsHarness(initialVerdict?: TriageVerdict): MockSessionsHarness {
  const starts: MockStartCall[] = [];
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
        run: (input) => {
          counter += 1;
          starts.push({
            harness: input.harness,
            model: input.model,
            mode: input.mode,
            tools: input.tools,
            visible: input.visible as { readonly actions?: readonly string[] } | undefined,
            schema: input.schema,
            prompt: input.prompt,
          });
          const id = `s-${String(counter).padStart(6, "0")}`;
          const ref = `${input.harness} diag-${counter}`;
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
): Promise<void> {
  const home = await tempHome();
  const clock = testClock(START);
  const mock = mockSessionsHarness(initialVerdict);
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

    // Also verifies resolving by Niwa session id (`s-aaaaaa`).
    const report = await niwa.call(triageAnalyze, { subject: "s-aaaaaa" });
    expect(report.tier).toBe("deterministic");
    expect(report.subject).toBe(TARGET_SUBJECT);
    expect(report.verdict.category).toBe("waiting-human");
    expect(report.verdict.recommendedAction).toBe("wait-for-owner");
    expect(report.verdict.confidence).toBe("high");
    expect(mock.starts).toHaveLength(0);

    const listed = await niwa.call(triageList, { subject: "s-aaaaaa" });
    expect(listed.reports).toHaveLength(1);
    expect(listed.reports[0]?.id).toBe(report.id);

    const fetched = await niwa.call(triageGet, { id: report.id });
    expect(fetched.id).toBe(report.id);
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

    const report = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT });
    expect(report.tier).toBe("deterministic");
    expect(report.verdict.category).toBe("box-denied");
    expect(report.verdict.recommendedAction).toBe("widen-box");
    expect(report.verdict.evidence.join(" ")).toContain("/etc/secret-config");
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

    const rate = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT });
    expect(rate.tier).toBe("deterministic");
    expect(rate.verdict.category).toBe("rate-limited");
    expect(rate.verdict.recommendedAction).toBe("retry");

    await niwa.emit(FixtureTurnEnded, {
      session: TARGET_REF,
      turn: 2,
      how: "failed",
      failure: { kind: "quota", detail: "plan quota exceeded" },
    });

    const quota = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT });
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

    const report = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, mode: "auto" });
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
    expect(launch.visible?.actions).toEqual([...TRIAGE_READ_ONLY_ACTIONS]);
    expect(launch.visible?.actions).not.toContain("session.send");
    expect(launch.visible?.actions).not.toContain("session.end");
    expect(launch.visible?.actions).not.toContain("workflow.cancel");
    const promptText = JSON.stringify(launch.prompt);
    expect(promptText).toContain("s-dddddd");
    expect(promptText).toContain("HARD BUDGET");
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

    const fallback = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, mode: "auto" });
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

    const deadlineReport = await niwa.call(triageAnalyze, { subject: TARGET_RUN });
    expect(deadlineReport.tier).toBe("deterministic");
    expect(deadlineReport.verdict.category).toBe("waiting-human");
    expect(deadlineReport.verdict.recommendedAction).toBe("wait-for-owner");

    await niwa.emit(WatchStuck, { subject: TARGET_RUN_SUBJECT, since: START + 60_000, last: START, kind: "shielded-cancel" });
    const shieldReport = await niwa.call(triageAnalyze, { subject: TARGET_RUN_SUBJECT });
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

    const report = await niwa.call(triageAnalyze, { subject: TARGET_SUBJECT, mode: "auto" });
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

    const pausedReport = await niwa.call(triageAnalyze, { subject: TARGET_RUN, mode: "deterministic" });
    expect(pausedReport.verdict.category).toBe("workflow-error");
    expect(pausedReport.verdict.evidence).toContain("step error: build: sandbox blocked path /etc/secret");

    await niwa.emit(FixtureStepResolved, { run: TARGET_RUN, key: "build", attempt: 1, choice: "retry" });
    const resumedReport = await niwa.call(triageAnalyze, { subject: TARGET_RUN, mode: "deterministic" });
    expect(resumedReport.verdict.category).toBe("unknown");
    expect(resumedReport.verdict.evidence).toContain("step build: proc.run");
    expect(resumedReport.verdict.evidence).toContain("pause resolved (retry)");
    expect(mock.starts).toHaveLength(0);
  });
});

