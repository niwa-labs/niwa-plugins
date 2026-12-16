/**
 * The records entry of `@niwa-labs/niwa-gate`: journal record contracts, Tier 2
 * Decision Engine spec, Tier 3 reviewer verdict schema, and typed action
 * references (`gate.evaluate`, `gate.stats`). No host runtime or side effects.
 */

import { z } from "zod";
import { actionRef, record } from "@niwa-labs/niwa/core";
import { defineDecision } from "@niwa-labs/niwa/decision/records";
import { RequestId } from "@niwa-labs/niwa/requests/records";
import { SessionRefSchema } from "@niwa-labs/niwa/sessions/records";

export const GateTierSchema = z.enum(["tier1", "tier2", "tier3"]);
export type GateTier = z.output<typeof GateTierSchema>;

export const GateDecisionSchema = z.enum(["allow", "deny", "escalate"]);
export type GateDecision = z.output<typeof GateDecisionSchema>;

export const GateRiskSchema = z.enum(["low", "medium", "high"]);
export type GateRisk = z.output<typeof GateRiskSchema>;

/** Structured verdict schema enforced on Tier 3 strong reviewer responses. */
export const GateReviewerVerdictSchema = z.object({
  decision: z.enum(["allow", "deny", "ask"]),
  reason: z.string().min(1).max(600),
  risk: GateRiskSchema,
});
export type GateReviewerVerdict = z.output<typeof GateReviewerVerdictSchema>;

/** Emitted whenever `@niwa-labs/niwa-gate` finishes evaluating a reverse permission request. */
export const GateEvaluated = record(
  "gate.evaluated",
  z.object({
    requestId: RequestId,
    session: SessionRefSchema.optional(),
    tier: GateTierSchema,
    decision: GateDecisionSchema,
    reason: z.string().min(1),
    canonicalCommands: z.array(z.string()),
    worktreeRoot: z.string(),
  }),
);

/** Emitted when a request fails closed and remains open for the human owner / Attention App. */
export const GateEscalated = record(
  "gate.escalated",
  z.object({
    requestId: RequestId,
    session: SessionRefSchema.optional(),
    tier: GateTierSchema,
    risk: GateRiskSchema,
    reason: z.string().min(1),
    commandPreview: z.string(),
    totalChars: z.number().int().nonnegative(),
    readHint: z.string().min(1).optional(),
  }),
);

/** All journal record types declared by `@niwa-labs/niwa-gate`. */
export const GATE_TYPES = [GateEvaluated, GateEscalated] as const;

/**
 * Typed Decision Engine specification for Tier 2 gray-zone command evaluation.
 *
 * Host compositions bind this spec with `@niwa-labs/niwa/decision`'s `bind(GATE_DECISION_SPEC, engine)`
 * so Tier 2 runs one-shot local classification with zero tool calls.
 */
export const GATE_DECISION_SPEC = defineDecision({
  name: "decision.gate.approve.v1",
  description:
    "Classify whether a gray-zone shell command or tool request is clearly safe in session context (allow) or must escalate to the Tier 3 strong reviewer (escalate).",
  state: z.strictObject({
    tool: z.string().min(1),
    kind: z.string().min(1),
    command: z.string().min(1),
    commandTotalChars: z.number().int().nonnegative(),
    commandTruncated: z.boolean(),
    cwd: z.string(),
    worktreeRoot: z.string(),
    tier1Reasons: z.array(z.string()),
    canonicalCommands: z.array(z.string()),
    userTask: z.string().nullable(),
    recentSteps: z.array(
      z.strictObject({
        tool: z.string(),
        command: z.string(),
        result: z.string().nullable(),
        status: z.string(),
      }),
    ),
    olderSteps: z.array(z.string()),
    omittedStepsCount: z.number().int().nonnegative(),
    readHint: z.string().min(1),
  }),
  questions: {
    verdict: {
      type: "choice",
      instructions:
        "Choose allow only if the gray-zone command or tool call is clearly safe, scoped to the user's current task, and poses no meaningful destructive, secret-leak, or out-of-workspace risk. Choose escalate whenever there is doubt, ambiguity, or external impact.",
      options: [
        ["allow", "Clearly safe and expected for the user task inside the workspace."],
        ["escalate", "Ambiguous, risky, or uncertain; send to the Tier 3 strong reviewer."],
      ],
    },
  },
});

/** Deterministic dry-run evaluation of a shell command against Tier 1 policy. */
export const gateEvaluate = actionRef("gate.evaluate", {
  description:
    "Dry-run evaluate a shell command against `@niwa-labs/niwa-gate` Tier 1 deterministic policy and return parsed segments and decision.",
  input: z.strictObject({
    command: z.string().min(1).describe("Shell command string to analyze"),
    cwd: z.string().min(1).optional().describe("Starting working directory (defaults to worktreeRoot or process cwd)"),
    worktreeRoot: z.string().min(1).optional().describe("Worktree boundary root (defaults to cwd)"),
    extraAllowedRoots: z.array(z.string().min(1)).optional().describe("Optional extra allowed boundary directories"),
  }),
  output: z.object({
    decision: z.enum(["allow", "gray", "high-risk"]),
    reasons: z.array(z.string()),
    canonicalCommands: z.array(z.string()),
    worktreeRoot: z.string(),
    unparseable: z.boolean(),
    segments: z.array(
      z.object({
        executable: z.string(),
        args: z.array(z.string()),
        canonical: z.string(),
        effectiveCwd: z.string(),
        cwdUncertain: z.boolean(),
        writeTargets: z.array(z.string()),
        readTargets: z.array(z.string()),
        unparseable: z.boolean(),
        reasons: z.array(z.string()),
      }),
    ),
  }),
});

/** Aggregate approval and escalation counts across Tier 1, Tier 2, and Tier 3. */
export const gateStats = actionRef("gate.stats", {
  description: "Return `@niwa-labs/niwa-gate` evaluation counts grouped by tier and decision.",
  input: z.object({}),
  output: z.object({
    total: z.number().int().nonnegative(),
    byTier: z.object({
      tier1: z.number().int().nonnegative(),
      tier2: z.number().int().nonnegative(),
      tier3: z.number().int().nonnegative(),
    }),
    byDecision: z.object({
      allow: z.number().int().nonnegative(),
      deny: z.number().int().nonnegative(),
      escalate: z.number().int().nonnegative(),
    }),
    escalated: z.number().int().nonnegative(),
  }),
});
