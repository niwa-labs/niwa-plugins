/**
 * Tier 2 Local Decision Engine runner for gray-zone permission requests.
 *
 * Uses `@niwa-labs/niwa/decision`'s typed `GATE_DECISION_SPEC` action (zero tools,
 * one-shot local classification) or an optional custom `GateDecisionFn`.
 * Never fails open: any abstain, low confidence, missing engine, or error
 * escalates cleanly to Tier 3.
 */

import type { HandlerContext } from "@niwa-labs/niwa/core";

import type { Tier2Context } from "./context.ts";
import { GATE_DECISION_SPEC } from "./records.ts";

/** Default minimum choice confidence (`p1 - p2`, i.e. `p(allow) >= 0.80`). */
export const DEFAULT_DECISION_MIN_CONFIDENCE = 0.6;

export interface GateDecisionConfig {
  /** Enable or disable Tier 2 local decision evaluation. Default: `true`. */
  readonly enabled?: boolean;
  /** Minimum choice confidence (`p1 - p2` in `[0, 1]`) required to auto-approve. Default: `0.6`. */
  readonly minConfidence?: number;
}

export interface GateDecisionVerdict {
  readonly decision: "allow" | "escalate";
  readonly confidence?: number;
  readonly reason?: string;
  readonly source?: string;
}

export type GateDecisionFn = (
  context: Tier2Context,
  ctx: HandlerContext,
) => Promise<GateDecisionVerdict> | GateDecisionVerdict;

export type GateDecisionOption = GateDecisionConfig | GateDecisionFn;

export interface Tier2EvaluationOutcome {
  readonly decision: "allow" | "escalate";
  readonly reason: string;
  readonly source: string;
}

/** Convert a telescopic `Tier2Context` into the strict `GATE_DECISION_SPEC` input state. */
export function buildDecisionState(context: Tier2Context) {
  return GATE_DECISION_SPEC.input({
    tool: context.tool,
    kind: context.kind,
    command: context.command.text.length > 0 ? context.command.text : context.tool,
    commandTotalChars: context.command.totalChars,
    commandTruncated: context.command.truncated,
    cwd: context.cwd,
    worktreeRoot: context.worktreeRoot,
    tier1Reasons: [...context.tier1Reasons],
    canonicalCommands: [...context.canonicalCommands],
    userTask: context.userTask ? context.userTask.text : null,
    recentSteps: context.recentSteps.map((step) => ({
      tool: step.tool,
      command: step.command,
      result: step.result,
      status: step.status,
    })),
    olderSteps: context.olderSteps.map((s) => s.text),
    omittedStepsCount: context.omittedStepsCount,
    readHint: context.readHint,
  });
}

/** Run Tier 2 evaluation for a gray-zone permission request. Never fails open. */
export async function evaluateTier2(
  context: Tier2Context,
  ctx: HandlerContext,
  option?: GateDecisionOption,
): Promise<Tier2EvaluationOutcome> {
  if (typeof option === "function") {
    try {
      const verdict = await option(context, ctx);
      const source = verdict.source ?? "gate-decision-custom";
      if (verdict.decision === "allow") {
        if (verdict.confidence !== undefined && verdict.confidence < DEFAULT_DECISION_MIN_CONFIDENCE) {
          return {
            decision: "escalate",
            reason: `Tier 2 confidence ${verdict.confidence.toFixed(2)} below threshold ${DEFAULT_DECISION_MIN_CONFIDENCE.toFixed(2)}`,
            source,
          };
        }
        return {
          decision: "allow",
          reason: verdict.reason ?? "approved by local decision engine",
          source,
        };
      }
      return {
        decision: "escalate",
        reason: verdict.reason ?? "local decision engine requested escalation",
        source,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        decision: "escalate",
        reason: `Tier 2 decision runner error: ${msg}`,
        source: "gate-decision-error",
      };
    }
  }

  if (option?.enabled === false) {
    return {
      decision: "escalate",
      reason: "Tier 2 decision engine disabled",
      source: "gate-decision-disabled",
    };
  }

  const minConfidence = option?.minConfidence ?? DEFAULT_DECISION_MIN_CONFIDENCE;

  try {
    const input = buildDecisionState(context);
    const outcome = await ctx.outcome(GATE_DECISION_SPEC.ref, input);
    if (outcome.status !== "completed") {
      return {
        decision: "escalate",
        reason: `Tier 2 decision engine unavailable (${outcome.status})`,
        source: GATE_DECISION_SPEC.name,
      };
    }

    const result = outcome.value;
    const source = result.meta.engineId || GATE_DECISION_SPEC.name;

    if (result.kind !== "scored") {
      const diagCode = result.reason === "request" ? result.diag.code : "branches";
      return {
        decision: "escalate",
        reason: `Tier 2 decision engine abstained (${diagCode})`,
        source,
      };
    }

    const answer = result.answers.verdict;
    if (answer.choice === "allow" && answer.confidence >= minConfidence) {
      return {
        decision: "allow",
        reason: `approved by local decision engine (confidence ${answer.confidence.toFixed(2)})`,
        source,
      };
    }

    if (answer.choice === "allow") {
      return {
        decision: "escalate",
        reason: `Tier 2 allow confidence ${answer.confidence.toFixed(2)} below threshold ${minConfidence.toFixed(2)}`,
        source,
      };
    }

    return {
      decision: "escalate",
      reason: `Tier 2 decision engine escalated (confidence ${answer.confidence.toFixed(2)})`,
      source,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      decision: "escalate",
      reason: `Tier 2 decision engine threw: ${msg}`,
      source: GATE_DECISION_SPEC.name,
    };
  }
}
