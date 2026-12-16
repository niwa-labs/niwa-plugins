/**
 * `@niwa-labs/niwa-gate` — standalone opt-in 3-tier command approval plugin for Niwa.
 *
 * Subscribes to reverse permission `RequestCreated` events (`question: "session.reverse"`,
 * `input.kind: "permission"`, not `answerPolicy: "owner-only"`) and cascades through:
 *
 *   1. Tier 1 — Deterministic Policy (`0 ms`, zero LLM cost) powered by a zero-dep POSIX shell parser
 *   2. Tier 2 — Local Decision Engine (gray zone only, one-shot, zero tools) via `@niwa-labs/niwa/decision`
 *   3. Tier 3 — Guaranteed Strong Reviewer (high-risk or Tier 2 escalation, read-only session)
 *
 * Always fails closed: whenever Tier 3 returns `"ask"`, errors, times out, or is unconfigured,
 * the original `RequestCreated` stays open for the human owner and `GateEscalated` is emitted.
 */

import path from "node:path";

import { action, optionOfFlavor } from "@niwa-labs/niwa/core";
import type { HandlerContext, Question, QuestionOption } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { RequestCreated, requestResolve } from "@niwa-labs/niwa/requests/records";
import { REVERSE_QUESTION, sessionRead } from "@niwa-labs/niwa/sessions/records";

import {
  buildReadHint,
  buildTier2Context,
  buildTier3Context,
  clipWithPointer,
  extractHistoryFromSessionRead,
} from "./context.ts";
import type { SessionHistorySnapshot } from "./context.ts";
import { evaluateTier2 } from "./decision.ts";
import type { GateDecisionOption } from "./decision.ts";
import { resolvePermissionRequest } from "./extract.ts";
import { evaluateFileToolTier1, evaluateShellCommandTier1 } from "./policy.ts";
import type { GatePolicyOptions, Tier1Result } from "./policy.ts";
import {
  GATE_TYPES,
  GateEscalated,
  GateEvaluated,
  gateEvaluate,
  gateStats,
} from "./records.ts";
import type { GateDecision, GateRisk, GateTier } from "./records.ts";
import { evaluateTier3 } from "./reviewer.ts";
import type { GateReviewerOption } from "./reviewer.ts";

export * from "./records.ts";
export * from "./parser/index.ts";
export * from "./policy.ts";
export * from "./context.ts";
export { DEFAULT_DECISION_MIN_CONFIDENCE, buildDecisionState, evaluateTier2 } from "./decision.ts";
export type { GateDecisionConfig, GateDecisionFn, GateDecisionOption, GateDecisionVerdict } from "./decision.ts";
export {
  DEFAULT_REVIEWER_TIMEOUT_MS,
  REVIEWER_VISIBLE_ACTIONS,
  buildReviewerPrompt,
  evaluateTier3,
  reviewerVerdictJsonSchema,
} from "./reviewer.ts";
export type { GateReviewerConfig, GateReviewerFn, GateReviewerOption, Tier3Outcome } from "./reviewer.ts";

export interface GateOptions {
  /** Deterministic Tier 1 policy customization (extra allowed roots, safe prefixes, secret patterns). */
  readonly policy?: GatePolicyOptions;
  /** Tier 2 Local Decision Engine config or custom evaluator function. */
  readonly decision?: GateDecisionOption;
  /** Tier 3 Guaranteed Strong Reviewer host config or custom evaluator function. */
  readonly reviewer?: GateReviewerOption;
  /** Optional default worktree boundary root when session metadata has no cwd/worktree. */
  readonly defaultWorktreeRoot?: string;
  /** Optional custom worktree root resolver for specialized host setups or tests. */
  readonly resolveWorktreeRoot?: (cwd: string) => string | undefined;
}

const ESCALATION_PREVIEW_MAX_CHARS = 300;

function findDenyOption(question: Extract<Question, { kind: "permission" }>): QuestionOption | undefined {
  return (
    optionOfFlavor(question, "reject_once") ??
    question.options.find((opt) => {
      const id = String(opt.id).toLowerCase();
      return id === "deny" || id === "reject" || id === "reject_once";
    })
  );
}

async function readSessionHistory(
  session: string | undefined,
  ctx: HandlerContext,
): Promise<SessionHistorySnapshot> {
  if (!session) return { steps: [] };
  try {
    const outcome = await ctx.outcome(sessionRead, {
      session,
      mode: "digest",
      sources: true,
    });
    if (outcome.status !== "completed") {
      return { steps: [], unavailableReason: `session.read ${outcome.status}` };
    }
    return extractHistoryFromSessionRead(outcome.value);
  } catch (error) {
    return {
      steps: [],
      unavailableReason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Create the opt-in `@niwa-labs/niwa-gate` command approval plugin.
 *
 * Works out of the box with zero mandatory configuration: safe worktree commands
 * approve instantly in Tier 1, gray commands consult Tier 2 if bound, and high-risk
 * or uncertain requests go to the configured Tier 3 strong reviewer (or fail closed
 * to the human owner when no reviewer is configured).
 */
export function gate(options: GateOptions = {}): Plugin {
  const policyOptions: GatePolicyOptions = options.policy ?? {};

  return plugin("gate", (api) => {
    api.declare(...GATE_TYPES);

    // Track in-flight request ids and active Tier 3 reviewer sessions (anti-recursion).
    const inFlight = new Set<string>();
    const ownReviewerSessions = new Set<string>();

    // In-memory ledger mirroring emitted records for fast stats even when journal is absent.
    const memoryStats = {
      total: 0,
      byTier: { tier1: 0, tier2: 0, tier3: 0 },
      byDecision: { allow: 0, deny: 0, escalate: 0 },
      escalated: 0,
    };

    const recordLedger = (tier: GateTier, decision: GateDecision, escalated: boolean): void => {
      memoryStats.total += 1;
      memoryStats.byTier[tier] += 1;
      memoryStats.byDecision[decision] += 1;
      if (escalated) memoryStats.escalated += 1;
    };

    api.action(
      action(gateEvaluate, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const cwd = input.cwd ?? input.worktreeRoot ?? options.defaultWorktreeRoot ?? process.cwd();
          const worktreeRoot = input.worktreeRoot ?? cwd;
          const mergedPolicy: GatePolicyOptions = {
            ...policyOptions,
            ...(input.extraAllowedRoots === undefined
              ? {}
              : {
                  extraAllowedRoots: [
                    ...(policyOptions.extraAllowedRoots ?? []),
                    ...input.extraAllowedRoots,
                  ],
                }),
          };
          const res = evaluateShellCommandTier1(input.command, { cwd, worktreeRoot }, mergedPolicy);
          const segments = (res.analysis?.segments ?? []).map((seg) => ({
            executable: seg.executable,
            args: [...seg.args],
            canonical: seg.canonical,
            effectiveCwd: seg.effectiveCwd,
            cwdUncertain: seg.cwdUncertain,
            writeTargets: seg.writeTargets.map((t) => t.resolved ?? t.raw),
            readTargets: seg.readTargets.map((t) => t.resolved ?? t.raw),
            unparseable: seg.unparseable,
            reasons: [...seg.reasons],
          }));
          return {
            decision: res.decision,
            reasons: [...res.reasons],
            canonicalCommands: [...res.canonicalCommands],
            worktreeRoot: res.worktreeRoot,
            unparseable: res.analysis?.unparseable ?? false,
            segments,
          };
        },
      }),
    );

    api.action(
      action(gateStats, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: () => {
          const journal = api.journal?.();
          if (journal === undefined) {
            return {
              total: memoryStats.total,
              byTier: { ...memoryStats.byTier },
              byDecision: { ...memoryStats.byDecision },
              escalated: memoryStats.escalated,
            };
          }
          const byTier = { tier1: 0, tier2: 0, tier3: 0 };
          const byDecision = { allow: 0, deny: 0, escalate: 0 };
          let total = 0;
          for (const row of journal.find({ type: GateEvaluated.name })) {
            const parsed = GateEvaluated.schema.safeParse(row.data);
            if (!parsed.success) continue;
            total += 1;
            byTier[parsed.data.tier] += 1;
            byDecision[parsed.data.decision] += 1;
          }
          const escalated = journal.find({ type: GateEscalated.name }).length;
          return { total, byTier, byDecision, escalated };
        },
      }),
    );

    api.on(
      RequestCreated,
      { id: "gate-approve", concurrency: Number.POSITIVE_INFINITY },
      async (created, ctx, stored) => {
        // Strict filter: only non-owner-only reverse permission requests with `allow_once`.
        if (created.question !== REVERSE_QUESTION) return;
        if (created.input.kind !== "permission") return;
        if (created.answerPolicy === "owner-only") return;
        const allowOnce = optionOfFlavor(created.input, "allow_once");
        if (allowOnce === undefined) return;

        // Idempotency / deduplication guard.
        if (inFlight.has(created.id)) return;
        const journal = api.journal?.();
        if (
          journal !== undefined &&
          journal.find({ type: GateEvaluated.name, field: "requestId", equals: created.id }).length > 0
        ) {
          return;
        }

        inFlight.add(created.id);
        try {
          const extracted = await resolvePermissionRequest(created, stored, journal, ctx, {
            ...(options.defaultWorktreeRoot === undefined
              ? {}
              : { defaultWorktreeRoot: options.defaultWorktreeRoot }),
            ...(options.resolveWorktreeRoot === undefined
              ? {}
              : { resolveWorktreeRoot: options.resolveWorktreeRoot }),
          });
          if (extracted === undefined) return;

          // Never recursively evaluate requests from our own Tier 3 reviewer sessions.
          if (
            (extracted.session !== undefined && ownReviewerSessions.has(extracted.session)) ||
            (extracted.sessionId !== undefined && ownReviewerSessions.has(extracted.sessionId))
          ) {
            return;
          }

          // -----------------------------------------------------------------
          // Tier 1: Deterministic Policy (0 ms, zero LLM cost)
          // -----------------------------------------------------------------
          const tier1 = runTier1Evaluation(extracted, policyOptions);

          if (tier1.decision === "allow") {
            const reason =
              tier1.reasons[0] ?? "approved by Tier 1 deterministic policy inside worktree";
            await ctx.outcome(requestResolve, {
              id: created.id,
              answer: { ids: [allowOnce.id] },
              info: { how: "gate-tier1", source: "tier1-policy" },
            });
            await emitEvaluated(ctx, {
              requestId: created.id,
              session: extracted.session,
              tier: "tier1",
              decision: "allow",
              reason,
              canonicalCommands: tier1.canonicalCommands,
              worktreeRoot: tier1.worktreeRoot,
            });
            recordLedger("tier1", "allow", false);
            return;
          }

          // Pull session history once for Tier 2 and/or Tier 3 context building.
          const historyTarget = extracted.sessionId ?? extracted.session;
          const history = await readSessionHistory(historyTarget, ctx);

          // -----------------------------------------------------------------
          // Tier 2: Local Decision Engine (gray zone only, zero tools)
          // -----------------------------------------------------------------
          let tier2Note: string | undefined;
          if (tier1.decision === "gray") {
            const tier2Context = buildTier2Context({
              requestId: created.id,
              ...(extracted.session === undefined ? {} : { session: extracted.session }),
              tool: extracted.tool,
              kind: extracted.kind,
              command: extracted.commandDisplay,
              cwd: extracted.cwd,
              worktreeRoot: tier1.worktreeRoot,
              tier1Reasons: tier1.reasons,
              canonicalCommands: tier1.canonicalCommands,
              history,
            });

            const tier2 = await evaluateTier2(tier2Context, ctx, options.decision);
            if (tier2.decision === "allow") {
              await ctx.outcome(requestResolve, {
                id: created.id,
                answer: { ids: [allowOnce.id] },
                info: { how: "gate-decision", source: tier2.source },
              });
              await emitEvaluated(ctx, {
                requestId: created.id,
                session: extracted.session,
                tier: "tier2",
                decision: "allow",
                reason: tier2.reason,
                canonicalCommands: tier1.canonicalCommands,
                worktreeRoot: tier1.worktreeRoot,
              });
              recordLedger("tier2", "allow", false);
              return;
            }
            tier2Note = tier2.reason;
          }

          // -----------------------------------------------------------------
          // Tier 3: Guaranteed Strong Reviewer (high-risk or Tier 2 escalation)
          // -----------------------------------------------------------------
          const tier3Context = buildTier3Context({
            requestId: created.id,
            ...(extracted.session === undefined ? {} : { session: extracted.session }),
            tool: extracted.tool,
            kind: extracted.kind,
            command: extracted.commandDisplay,
            cwd: extracted.cwd,
            worktreeRoot: tier1.worktreeRoot,
            tier1Decision: tier1.decision,
            tier1Reasons: tier1.reasons,
            ...(tier2Note === undefined ? {} : { tier2Note }),
            canonicalCommands: tier1.canonicalCommands,
            history,
          });

          const tier3 = await evaluateTier3(tier3Context, ctx, options.reviewer, ownReviewerSessions);

          if (tier3.ok && tier3.verdict.decision === "allow") {
            await ctx.outcome(requestResolve, {
              id: created.id,
              answer: { ids: [allowOnce.id] },
              info: { how: "gate-reviewer", source: tier3.source },
            });
            await emitEvaluated(ctx, {
              requestId: created.id,
              session: extracted.session,
              tier: "tier3",
              decision: "allow",
              reason: tier3.verdict.reason,
              canonicalCommands: tier1.canonicalCommands,
              worktreeRoot: tier1.worktreeRoot,
            });
            recordLedger("tier3", "allow", false);
            return;
          }

          if (tier3.ok && tier3.verdict.decision === "deny") {
            const denyOption = findDenyOption(created.input);
            if (denyOption !== undefined) {
              await ctx.outcome(requestResolve, {
                id: created.id,
                answer: { ids: [denyOption.id] },
                info: { how: "gate-reviewer", source: tier3.source },
              });
              await emitEvaluated(ctx, {
                requestId: created.id,
                session: extracted.session,
                tier: "tier3",
                decision: "deny",
                reason: tier3.verdict.reason,
                canonicalCommands: tier1.canonicalCommands,
                worktreeRoot: tier1.worktreeRoot,
              });
              recordLedger("tier3", "deny", false);
              return;
            }
          }

          // -----------------------------------------------------------------
          // Fail-Closed Escalation to Human Owner / Attention App
          // -----------------------------------------------------------------
          const risk: GateRisk = tier3.ok
            ? tier3.verdict.risk
            : tier1.decision === "high-risk"
              ? "high"
              : "medium";
          const escalationReason = tier3.ok
            ? tier3.verdict.decision === "deny"
              ? `${tier3.verdict.reason} (no deny option offered; escalating to human)`
              : tier3.verdict.reason
            : tier3.reason;

          const hint = buildReadHint({
            ...(extracted.session === undefined ? {} : { session: extracted.session }),
            requestId: created.id,
          });
          const preview = clipWithPointer(
            extracted.commandDisplay,
            ESCALATION_PREVIEW_MAX_CHARS,
            hint,
          );

          await emitEvaluated(ctx, {
            requestId: created.id,
            session: extracted.session,
            tier: "tier3",
            decision: "escalate",
            reason: escalationReason,
            canonicalCommands: tier1.canonicalCommands,
            worktreeRoot: tier1.worktreeRoot,
          });
          await ctx.emit(
            GateEscalated,
            {
              requestId: created.id,
              ...(extracted.session === undefined ? {} : { session: extracted.session }),
              tier: "tier3",
              risk,
              reason: escalationReason,
              commandPreview: preview.text,
              totalChars: preview.totalChars,
              ...(preview.readHint === undefined ? {} : { readHint: preview.readHint }),
            },
            { id: `gate-esc:${created.id}` },
          );
          recordLedger("tier3", "escalate", true);
        } finally {
          inFlight.delete(created.id);
        }
      },
    );
  });
}

function runTier1Evaluation(
  extracted: Awaited<ReturnType<typeof resolvePermissionRequest>> & {},
  policyOptions: GatePolicyOptions,
): Tier1Result {
  if (extracted.isExtraPermissions) {
    return {
      decision: "high-risk",
      reasons: ["extra sandbox/network permission expansion requires strong review"],
      canonicalCommands: [extracted.tool],
      worktreeRoot: extracted.worktreeRoot,
    };
  }
  if (extracted.isShell) {
    if (!extracted.command) {
      return {
        decision: "high-risk",
        reasons: ["missing shell command text in permission request"],
        canonicalCommands: [extracted.tool],
        worktreeRoot: extracted.worktreeRoot,
      };
    }
    return evaluateShellCommandTier1(
      extracted.command,
      { cwd: extracted.cwd, worktreeRoot: extracted.worktreeRoot },
      policyOptions,
    );
  }
  const kind =
    extracted.kind === "read" || extracted.kind === "search" || extracted.kind === "edit"
      ? extracted.kind
      : "other";
  return evaluateFileToolTier1({
    tool: extracted.tool,
    kind,
    paths: extracted.filePaths,
    cwd: extracted.cwd,
    worktreeRoot: extracted.worktreeRoot,
    policy: policyOptions,
  });
}

async function emitEvaluated(
  ctx: HandlerContext,
  data: {
    readonly requestId: typeof GateEvaluated.schema._output.requestId;
    readonly session?: typeof GateEvaluated.schema._output.session;
    readonly tier: GateTier;
    readonly decision: GateDecision;
    readonly reason: string;
    readonly canonicalCommands: readonly string[];
    readonly worktreeRoot: string;
  },
): Promise<void> {
  await ctx.emit(
    GateEvaluated,
    {
      requestId: data.requestId,
      ...(data.session === undefined ? {} : { session: data.session }),
      tier: data.tier,
      decision: data.decision,
      reason: data.reason,
      canonicalCommands: [...data.canonicalCommands],
      worktreeRoot: path.resolve(data.worktreeRoot),
    },
    { id: `gate-eval:${data.requestId}` },
  );
}
