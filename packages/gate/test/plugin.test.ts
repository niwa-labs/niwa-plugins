import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";

import { OptionIdSchema, action, owner } from "@niwa-labs/niwa/core";
import type { Answer, Question, StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { RequestAnswered, requestAsk, requestGet } from "@niwa-labs/niwa/requests/records";
import {
  REVERSE_QUESTION,
  SessionReverseAsked,
  SessionStarted,
  sessionAsk,
  sessionEnd,
  sessionRead,
  sessionStart,
} from "@niwa-labs/niwa/sessions/records";
import { createNiwa, eventually, requests, tempHome } from "@niwa-labs/niwa/testing";
import type { Host } from "@niwa-labs/niwa/testing";

import {
  GATE_DECISION_SPEC,
  GateEscalated,
  GateEvaluated,
  gate,
  gateEvaluate,
  gateStats,
} from "../src/index.ts";
import type { GateOptions } from "../src/index.ts";

const WORKTREE = "/work/demo-repo";
const ALLOW_ID = OptionIdSchema.parse("allow");
const REJECT_ID = OptionIdSchema.parse("reject");

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function shellPermission(command: string, includeReject = true): Extract<Question, { kind: "permission" }> {
  return {
    kind: "permission",
    title: `Run ${command}`,
    options: includeReject
      ? [
          { id: ALLOW_ID, label: "Allow", flavor: "allow_once" },
          { id: REJECT_ID, label: "Reject", flavor: "reject_once" },
        ]
      : [{ id: ALLOW_ID, label: "Allow", flavor: "allow_once" }],
    subject: {
      tool: "Bash",
      kind: "execute",
      target: command,
    },
  };
}

function filePermission(
  tool: "Read" | "Edit" | "Write",
  filePath: string,
): Extract<Question, { kind: "permission" }> {
  return {
    kind: "permission",
    title: `${tool} ${filePath}`,
    options: [
      { id: ALLOW_ID, label: "Allow", flavor: "allow_once" },
      { id: REJECT_ID, label: "Reject", flavor: "reject_once" },
    ],
    subject: {
      tool,
      kind: tool === "Read" ? "read" : "edit",
      target: filePath,
    },
  };
}

/**
 * Lightweight test harness plugin that mimics `@niwa-labs/niwa/sessions` reverse requests
 * and records `SessionStarted` + `SessionReverseAsked` -> `RequestCreated` (linked by cause).
 */
function makeMockSessionsPlugin(opts?: {
  readonly cwd?: string;
  readonly reviewerAnswer?: () => unknown;
  readonly reviewerCalls?: {
    starts: Array<Record<string, unknown>>;
    asks: Array<Record<string, unknown>>;
    ends: Array<Record<string, unknown>>;
  };
}): Plugin {
  let reqSeq = 0;
  let startedCount = 0;

  return plugin("sessions", (api) => {
    api.declare(SessionStarted, SessionReverseAsked);

    // Trigger helper: emits SessionReverseAsked, whose handler creates a linked RequestCreated.
    api.on(SessionReverseAsked, { id: "mock-reverse-ask", concurrency: Number.POSITIVE_INFINITY }, async (data, ctx) => {
      await ctx.call(requestAsk, {
        to: data.starter,
        question: REVERSE_QUESTION as never,
        input: data.question,
      });
    });

    api.action(
      action(sessionRead, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: () => ({
          digest: {
            view: {
              mode: "digest" as const,
              entries: [
                { kind: "user" as const, text: "Run the repository checks and verify everything." },
                {
                  kind: "tool" as const,
                  callId: "c-1",
                  category: "shell" as const,
                  name: "Bash",
                  args: "git status",
                  status: "done" as const,
                  result: "On branch feat/gate",
                },
              ],
            },
            next: null,
            upto: null,
            omitted: 0,
            restarted: false,
          },
        }),
      }),
    );

    api.action(
      action(sessionStart, {
        recovery: "repeat",
        effect: "write",
        world: "niwa",
        run: (input) => {
          startedCount += 1;
          opts?.reviewerCalls?.starts.push(input as unknown as Record<string, unknown>);
          const id = `s-${String(startedCount).padStart(6, "0")}`;
          return {
            session: id as never,
            ref: `reviewer ${id}`,
            cwd: input.cwd ?? opts?.cwd ?? WORKTREE,
          };
        },
      }),
    );

    api.action(
      action(sessionAsk, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          opts?.reviewerCalls?.asks.push(input as unknown as Record<string, unknown>);
          const value = opts?.reviewerAnswer ? opts.reviewerAnswer() : { decision: "ask", reason: "no mock", risk: "medium" };
          return { value };
        },
      }),
    );

    api.action(
      action(sessionEnd, {
        recovery: "repeat",
        effect: "write",
        world: "niwa",
        run: (input) => {
          opts?.reviewerCalls?.ends.push(input as unknown as Record<string, unknown>);
          return { ended: true };
        },
      }),
    );

    // Expose a test helper via `api.service`? No, emit directly via host action!
    api.action(
      action("test.reverse.emit", {
        description: "Emit a SessionStarted + SessionReverseAsked pair for tests",
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        input: z.any(),
        output: z.any(),
        run: async (input: unknown, ctx) => {
          const payload = input as {
            session?: string;
            cwd?: string;
            question: Question;
            raw?: { method: string; params: unknown };
          };
          reqSeq += 1;
          const session = (payload.session ?? "fake sess-1") as never;
          await ctx.emit(SessionStarted, {
            session,
            id: `s-10000${reqSeq}` as never,
            cwd: payload.cwd ?? opts?.cwd ?? WORKTREE,
          });
          await ctx.emit(SessionReverseAsked, {
            id: `rev_${reqSeq}` as never,
            session,
            route: "starter",
            starter: owner,
            question: payload.question,
            raw: payload.raw ?? { method: "canUseTool", params: { toolName: "Bash", input: { command: payload.question.kind === "permission" && "target" in payload.question.subject ? payload.question.subject.target : "" } } },
          });
          return { ok: true };
        },
      }),
    );
  });
}

function makeDecisionPlugin(
  handler: (state: unknown) => { choice: "allow" | "escalate"; confidence: number } | { abstain: true },
): Plugin {
  return plugin("mock-decision", (api) => {
    api.action(
      action(GATE_DECISION_SPEC.ref, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const verdict = handler(input.state);
          const meta = {
            specHash: GATE_DECISION_SPEC.hash,
            engineId: "local-qwen",
            model: "qwen3-4b",
            revision: "rev-1",
            provider: "scripted" as const,
            elapsedMs: 12,
            dispatch: "batch" as const,
            requests: 1,
          };
          if ("abstain" in verdict) {
            return {
              meta,
              kind: "abstain" as const,
              reason: "request" as const,
              diag: { ms: 12, code: "timeout" as const },
            };
          }
          const pTop = (1 + verdict.confidence) / 2;
          const pOther = 1 - pTop;
          const probabilities =
            verdict.choice === "allow"
              ? { allow: pTop, escalate: pOther }
              : { allow: pOther, escalate: pTop };
          return {
            meta,
            kind: "scored" as const,
            answers: {
              verdict: {
                type: "choice" as const,
                choice: verdict.choice,
                probabilities,
                confidence: verdict.confidence,
              },
            },
            diagnostics: {
              verdict: { ms: 12, evidence: { kind: "scripted" as const } },
            },
          };
        },
      }),
    );
  });
}

async function setupHost(opts: {
  gateOptions?: GateOptions;
  extraPlugins?: readonly Plugin[];
  reviewerAnswer?: () => unknown;
  reviewerCalls?: {
    starts: Array<Record<string, unknown>>;
    asks: Array<Record<string, unknown>>;
    ends: Array<Record<string, unknown>>;
  };
} = {}): Promise<{
  host: Host;
  records: (type: string) => Promise<StoredRecord[]>;
  emitReverse: (question: Question, raw?: { method: string; params: unknown }) => Promise<string>;
}> {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  cleanups.push(() => home.cleanup());
  cleanups.push(() => host.close());

  host.use(
    requests({ bind: () => owner }),
    makeMockSessionsPlugin({
      cwd: WORKTREE,
      reviewerAnswer: opts.reviewerAnswer,
      reviewerCalls: opts.reviewerCalls,
    }),
    ...(opts.extraPlugins ?? []),
    gate({ defaultWorktreeRoot: WORKTREE, ...opts.gateOptions }),
  );
  await host.serve();

  const records = async (type: string) => (await host.records.read()).filter((r) => r.type === type);

  const emitReverse = async (question: Question, raw?: { method: string; params: unknown }): Promise<string> => {
    const before = (await records("request.created")).length;
    await host.call("test.reverse.emit" as never, { question, raw } as never);
    let createdId: string | undefined;
    await eventually(async () => {
      const created = await records("request.created");
      if (created.length > before) {
        createdId = (created[created.length - 1]!.data as { id: string }).id;
        return true;
      }
      return false;
    });
    return createdId!;
  };

  return { host, records, emitReverse };
}

describe("@niwa-labs/gate plugin end-to-end", () => {
  test("Tier 1 instantly auto-approves safe commands and worktree file edits with zero LLM calls", async () => {
    let tier2Called = false;
    let tier3Called = false;
    const { host, records, emitReverse } = await setupHost({
      gateOptions: {
        decision: () => {
          tier2Called = true;
          return { decision: "escalate" };
        },
        reviewer: () => {
          tier3Called = true;
          return { decision: "ask", reason: "should not run", risk: "low" };
        },
      },
    });

    const req1 = await emitReverse(shellPermission("git status && bun test packages/gate"));
    const req2 = await emitReverse(filePermission("Edit", `${WORKTREE}/src/index.ts`), {
      method: "canUseTool",
      params: { toolName: "Edit", input: { file_path: `${WORKTREE}/src/index.ts` } },
    });

    await eventually(async () => (await records(GateEvaluated.name)).length === 2);

    const got1 = await host.call(requestGet, { id: req1 });
    const got2 = await host.call(requestGet, { id: req2 });
    expect(got1.status).toBe("answered");
    expect(got1.answer).toEqual({ ids: [ALLOW_ID] } satisfies Answer);
    expect(got2.status).toBe("answered");
    expect(got2.answer).toEqual({ ids: [ALLOW_ID] } satisfies Answer);
    expect(tier2Called).toBe(false);
    expect(tier3Called).toBe(false);

    const answered = await records(RequestAnswered.name);
    expect((answered[0]!.data as { how?: string }).how).toBe("gate-tier1");

    const stats = await host.call(gateStats, {});
    expect(stats).toEqual({
      total: 2,
      byTier: { tier1: 2, tier2: 0, tier3: 0 },
      byDecision: { allow: 2, deny: 0, escalate: 0 },
      escalated: 0,
    });
  });

  test("Tier 2 Decision Engine approves confident gray-zone command and escalates low confidence / abstain to Tier 3", async () => {
    const tier3Seen: string[] = [];
    let mode: "allow" | "low-confidence" | "abstain" = "allow";

    const { host, records, emitReverse } = await setupHost({
      extraPlugins: [
        makeDecisionPlugin(() => {
          if (mode === "allow") return { choice: "allow", confidence: 0.85 };
          if (mode === "low-confidence") return { choice: "allow", confidence: 0.2 };
          return { abstain: true };
        }),
      ],
      gateOptions: {
        reviewer: (ctx) => {
          tier3Seen.push(ctx.command.text);
          return { decision: "allow", reason: "strong reviewer verified script", risk: "low" };
        },
      },
    });

    // 1. Confident Tier 2 allow.
    mode = "allow";
    const reqAllow = await emitReverse(shellPermission("npm run custom-lint"));
    await eventually(async () => (await records(GateEvaluated.name)).length === 1);
    const gotAllow = await host.call(requestGet, { id: reqAllow });
    expect(gotAllow.status).toBe("answered");
    expect(tier3Seen).toHaveLength(0);
    expect((await records(GateEvaluated.name))[0]!.data).toMatchObject({
      requestId: reqAllow,
      tier: "tier2",
      decision: "allow",
    });

    // 2. Low-confidence Tier 2 -> escalates to Tier 3 (never fail-open!).
    mode = "low-confidence";
    const reqLow = await emitReverse(shellPermission("npm run custom-build"));
    await eventually(async () => (await records(GateEvaluated.name)).length === 2);
    expect(tier3Seen).toEqual(["npm run custom-build"]);
    expect((await host.call(requestGet, { id: reqLow })).status).toBe("answered");

    // 3. Abstaining Tier 2 -> escalates to Tier 3.
    mode = "abstain";
    const reqAbstain = await emitReverse(shellPermission("bun run custom-check"));
    await eventually(async () => (await records(GateEvaluated.name)).length === 3);
    expect(tier3Seen).toEqual(["npm run custom-build", "bun run custom-check"]);
    expect((await host.call(requestGet, { id: reqAbstain })).status).toBe("answered");
  });

  test("Tier 3 host reviewer session runs read-only, handles allow/deny/ask, and always calls session.end", async () => {
    const reviewerCalls = {
      starts: [] as Array<Record<string, unknown>>,
      asks: [] as Array<Record<string, unknown>>,
      ends: [] as Array<Record<string, unknown>>,
    };
    let nextVerdict: unknown = { decision: "allow", reason: "safe cleanup in worktree", risk: "medium" };
    let tier2Called = false;

    const { host, records, emitReverse } = await setupHost({
      reviewerCalls,
      reviewerAnswer: () => nextVerdict,
      gateOptions: {
        decision: () => {
          tier2Called = true;
          return { decision: "allow" };
        },
        reviewer: { profile: "strong-reviewer", timeoutMs: 5000 },
      },
    });

    // High-risk command skips Tier 2 completely and goes straight to Tier 3!
    const reqAllow = await emitReverse(shellPermission("rm -rf dist"));
    await eventually(async () => (await records(GateEvaluated.name)).length === 1);
    expect(tier2Called).toBe(false);
    expect((await host.call(requestGet, { id: reqAllow })).answer).toEqual({ ids: [ALLOW_ID] });

    // Verify strict read-only launch posture and guaranteed session.end.
    expect(reviewerCalls.starts).toHaveLength(1);
    expect(reviewerCalls.starts[0]).toMatchObject({
      profile: "strong-reviewer",
      tools: "niwa-only",
      visible: { actions: ["session.read", "session.get"] },
    });
    expect(reviewerCalls.starts[0]!.model).toBeUndefined();
    expect(reviewerCalls.starts[0]!.effort).toBeUndefined();
    expect(reviewerCalls.ends).toHaveLength(1);

    // Tier 3 deny -> resolves with reject_once option.
    nextVerdict = { decision: "deny", reason: "attempts to read private key", risk: "high" };
    const reqDeny = await emitReverse(shellPermission("cat ~/.ssh/id_ed25519"));
    await eventually(async () => (await records(GateEvaluated.name)).length === 2);
    expect((await host.call(requestGet, { id: reqDeny })).answer).toEqual({ ids: [REJECT_ID] });
    expect(reviewerCalls.ends).toHaveLength(2);

    // Tier 3 ask -> FAILS CLOSED: leaves RequestCreated open + emits GateEscalated!
    nextVerdict = { decision: "ask", reason: "force push requires human approval", risk: "high" };
    const reqAsk = await emitReverse(shellPermission("git push --force origin feat/x"));
    await eventually(async () => (await records(GateEscalated.name)).length === 1);
    expect((await host.call(requestGet, { id: reqAsk })).status).toBe("open");
    const escalated = (await records(GateEscalated.name))[0]!.data as {
      requestId: string;
      tier: string;
      risk: string;
      totalChars: number;
    };
    expect(escalated.requestId).toBe(reqAsk);
    expect(escalated.tier).toBe("tier3");
    expect(escalated.risk).toBe("high");
    expect(escalated.totalChars).toBe("git push --force origin feat/x".length);
    expect(reviewerCalls.ends).toHaveLength(3);
  });

  test("fails closed when reviewer is unconfigured or throws, leaving request open for human owner", async () => {
    const { host, records, emitReverse } = await setupHost({
      // Zero reviewer configured!
      gateOptions: {},
    });

    const reqId = await emitReverse(shellPermission("rm -rf /tmp/something"));
    await eventually(async () => (await records(GateEscalated.name)).length === 1);
    expect((await host.call(requestGet, { id: reqId })).status).toBe("open");

    const { host: hostErr, records: recordsErr, emitReverse: emitErr } = await setupHost({
      gateOptions: {
        reviewer: () => {
          throw new Error("upstream reviewer crashed");
        },
      },
    });
    const reqErr = await emitErr(shellPermission("sudo whoami"));
    await eventually(async () => (await recordsErr(GateEscalated.name)).length === 1);
    expect((await hostErr.call(requestGet, { id: reqErr })).status).toBe("open");
  });

  test("strictly ignores owner-only, non-permission, and non-session.reverse requests", async () => {
    const { host, records } = await setupHost({ gateOptions: {} });

    // 1. owner-only session.reverse permission -> MUST NOT be touched even if command is `git status`.
    const ownerOnly = (await host.call(requestAsk, {
      to: owner,
      answerPolicy: "owner-only",
      question: REVERSE_QUESTION as never,
      input: shellPermission("git status"),
    })) as { id: string };

    // 2. Non-permission session.reverse (e.g. choice question) -> ignored.
    const choiceReq = (await host.call(requestAsk, {
      to: owner,
      question: REVERSE_QUESTION as never,
      input: {
        kind: "choice",
        title: "Pick an option",
        options: [
          { id: OptionIdSchema.parse("a"), label: "A", flavor: "plain" },
          { id: OptionIdSchema.parse("b"), label: "B", flavor: "plain" },
        ],
        allowOther: false,
      },
    })) as { id: string };

    // 3. Permission request for a different question name -> ignored.
    const otherQuestion = (await host.call(requestAsk, {
      to: owner,
      question: "deploy.permission" as never,
      input: shellPermission("git status"),
    })) as { id: string };

    // Give handlers a moment to settle.
    await Bun.sleep(60);

    expect((await host.call(requestGet, { id: ownerOnly.id })).status).toBe("open");
    expect((await host.call(requestGet, { id: choiceReq.id })).status).toBe("open");
    expect((await host.call(requestGet, { id: otherQuestion.id })).status).toBe("open");
    expect(await records(GateEvaluated.name)).toHaveLength(0);
    expect(await records(GateEscalated.name)).toHaveLength(0);
  });

  test("gate.evaluate dry-run action analyzes commands and returns structured segments", async () => {
    const { host } = await setupHost();
    const res = await host.call(gateEvaluate, {
      command: "(cd sub && env -u NIWA_ID bun test) && git status",
      cwd: WORKTREE,
      worktreeRoot: WORKTREE,
    });
    expect(res.decision).toBe("allow");
    expect(res.unparseable).toBe(false);
    expect(res.segments.map((s) => s.executable)).toEqual(["cd", "bun", "git"]);
    expect(res.segments[1]!.effectiveCwd).toBe(`${WORKTREE}/sub`);
    expect(res.segments[2]!.effectiveCwd).toBe(WORKTREE);
  });
});
