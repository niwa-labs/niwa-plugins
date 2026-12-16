/**
 * The records of the triage plugin, and the typed references of its actions.
 *
 * Triage watches stuck sessions and paused workflow runs in shadow mode — reading facts, never
 * mutating the subject — and records a structured diagnosis (`triage.reported`). Tier 1 inspects
 * the journal deterministically at zero token cost; Tier 2 runs an ephemeral read-only diagnostic
 * session with only read-only Niwa MCP actions when the journal alone leaves a grey zone.
 */

import { z } from "zod";

import { actionRef, queryOf, record } from "@niwa-labs/niwa/core";
import type { TypeQuery } from "@niwa-labs/niwa/core";
import { Subject, subjectTarget } from "@niwa-labs/niwa-watch/records";

/** Unique id of a triage report: `triage-<hex>`. */
export const TriageIdSchema = z
  .string()
  .regex(/^triage-[0-9a-f]{8,}$/, "a triage report id is triage-<hex>")
  .brand<"TriageId">();
export type TriageId = z.infer<typeof TriageIdSchema>;

/** Root-cause category assigned to a stuck session or paused run. */
export const TriageCategory = z.enum([
  "waiting-human",
  "box-denied",
  "rate-limited",
  "auth-or-quota",
  "context-limit",
  "looping",
  "silent-stall",
  "shielded-cancel",
  "workflow-error",
  "transient-error",
  "recovered",
  "unknown",
]);
export type TriageCategory = z.infer<typeof TriageCategory>;

/** Recommended next action for the owner or a downstream policy. Triage itself never executes it. */
export const TriageRecommendedAction = z.enum([
  "wait-for-owner",
  "retry",
  "resume",
  "widen-box",
  "interrupt-and-steer",
  "switch-harness-or-model",
  "cancel",
  "none",
  "inspect-manually",
]);
export type TriageRecommendedAction = z.infer<typeof TriageRecommendedAction>;

/** What initiated a triage run. */
export const TriageTrigger = z.enum(["watch.stuck", "workflow.run.paused", "manual"]);
export type TriageTrigger = z.infer<typeof TriageTrigger>;

/** Which tier produced the final verdict. */
export const TriageTier = z.enum(["deterministic", "agent"]);
export type TriageTier = z.infer<typeof TriageTier>;

/** Requested execution mode for `triage.analyze`. */
export const TriageMode = z.enum(["auto", "deterministic", "agent"]);
export type TriageMode = z.infer<typeof TriageMode>;

/** Confidence in the diagnosis. */
export const TriageConfidence = z.enum(["high", "medium", "low"]);
export type TriageConfidence = z.infer<typeof TriageConfidence>;

/**
 * Structured diagnosis verdict. Used both as the output of Tier 1 deterministic rules and as the
 * JSON Schema contract enforced on Tier 2 read-only diagnostician sessions.
 */
export const TriageVerdictSchema = z.object({
  category: TriageCategory.describe("Primary root-cause category."),
  confidence: TriageConfidence.describe("Confidence level based on observed evidence."),
  summary: z.string().min(1).max(1500).describe("Concise 1-3 sentence explanation of why the subject stalled, failed, or paused."),
  recommendedAction: TriageRecommendedAction.describe("Suggested next action for the owner; triage never mutates the subject."),
  evidence: z.array(z.string().min(1).max(400)).max(16).describe("Concrete journal facts, tool calls, or error snippets supporting the verdict."),
  suggestedFix: z.string().max(800).optional().describe("Specific next step (e.g. box path/host to allow, request id to answer, or steering hint)."),
});
export type TriageVerdict = z.infer<typeof TriageVerdictSchema>;

/** Complete triage report stored in the journal and returned by actions. */
export const TriageReportSchema = z.object({
  id: TriageIdSchema,
  subject: Subject,
  trigger: TriageTrigger,
  tier: TriageTier,
  verdict: TriageVerdictSchema,
  /** Niwa session id of the ephemeral Tier 2 diagnostician, when Tier 2 ran. */
  triageSession: z.string().min(1).optional(),
  /** Harness used for Tier 2, when Tier 2 ran. */
  harness: z.string().min(1).optional(),
  /** Wall-clock time taken to produce the report, in milliseconds. */
  durationMs: z.number().int().nonnegative(),
  /** Epoch milliseconds when the report was recorded. */
  at: z.number().int().nonnegative(),
  /** Note when Tier 2 was requested or needed but could not run (e.g. fallback to Tier 1). */
  escalationNote: z.string().min(1).optional(),
});
export type TriageReport = z.infer<typeof TriageReportSchema>;

/** Compact or full verdict returned by `triage.analyze` and `triage.list`. */
export const TriageVerdictViewSchema = z.object({
  category: TriageCategory,
  confidence: TriageConfidence,
  summary: z.string().min(1).max(1500),
  summaryTruncated: z.literal(true).optional(),
  recommendedAction: TriageRecommendedAction.optional(),
  evidence: z.array(z.string().min(1).max(400)).max(16).optional(),
  suggestedFix: z.string().max(800).optional(),
});
export type TriageVerdictView = z.infer<typeof TriageVerdictViewSchema>;

/** Receipt returned by `triage.analyze` (compact by default, full when `includeReport: true`). */
export const TriageAnalyzeOutputSchema = z.object({
  id: TriageIdSchema,
  subject: Subject,
  tier: TriageTier,
  at: z.number().int().nonnegative(),
  verdict: TriageVerdictViewSchema,
  trigger: TriageTrigger.optional(),
  triageSession: z.string().min(1).optional(),
  harness: z.string().min(1).optional(),
  durationMs: z.number().int().nonnegative().optional(),
  escalationNote: z.string().min(1).optional(),
});
export type TriageAnalyzeOutput = z.infer<typeof TriageAnalyzeOutputSchema>;

/** Card returned by `triage.list` (summary by default, full report when `detail: "full"`). */
export const TriageListItemSchema = z.object({
  id: TriageIdSchema,
  subject: Subject,
  trigger: TriageTrigger,
  tier: TriageTier,
  at: z.number().int().nonnegative(),
  verdict: TriageVerdictViewSchema,
  triageSession: z.string().min(1).optional(),
  harness: z.string().min(1).optional(),
  durationMs: z.number().int().nonnegative().optional(),
  escalationNote: z.string().min(1).optional(),
});
export type TriageListItem = z.infer<typeof TriageListItemSchema>;

/** A shadow triage diagnosis was produced for a session or workflow run. */
export const TriageReported = record("triage.reported", TriageReportSchema);

/** Query helper for `triage.reported` records, optionally filtered by subject or category. */
export function triageReported(subject?: string, category?: TriageCategory): TypeQuery<TriageReport> {
  const filter: Record<string, unknown> = {};
  if (subject !== undefined) filter.subject = Subject.parse(subject);
  if (category !== undefined) filter["verdict.category"] = TriageCategory.parse(category);
  return queryOf(TriageReported, filter);
}

/** Record types declared by the triage plugin. */
export const TRIAGE_TYPES = [TriageReported] as const;

/**
 * Strict read-only Niwa actions exposed to Tier 2 diagnostic agents via MCP (`tools: "niwa-only"`).
 * Every action here is strictly `effect: "read"` so the diagnostician can inspect sessions,
 * transcripts, workflow state, open requests, and journal records without mutating anything.
 */
export const TRIAGE_READ_ONLY_ACTIONS = [
  "session.list",
  "session.get",
  "session.read",
  "session.search",
  "session.running",
  "session.open-questions",
  "session.box-profiles",
  "harness.list",
  "harness.get",
  "workflow.inspect",
  "workflow.runs",
  "workflow.get",
  "request.open",
  "request.list",
  "request.get",
  "watch.list",
  "watch.get",
  "niwa.records.read",
  "niwa.records.search",
  "niwa.trace",
  "niwa.causes",
  "niwa.host.status",
] as const;

export const triageAnalyze = actionRef("triage.analyze", {
  description:
    "Diagnose why a session or workflow run is stuck, paused, or failing without mutating it (Tier-1 journal rules, escalating to read-only Tier-2 agent).",
  input: z.object({
    subject: z.string().min(1).describe("Watch subject, session id (s-...), or run id (run-...)"),
    mode: TriageMode.optional().describe("Diagnosis tier (\"auto\" default, \"deterministic\", or \"agent\")"),
    trigger: TriageTrigger.optional().describe("Trigger source (\"manual\" default, \"watch.stuck\", \"workflow.run.paused\")"),
    harness: z.string().min(1).optional().describe("Harness override for Tier-2 diagnostic agent"),
    model: z.string().min(1).optional().describe("Model override for Tier-2 diagnostic agent"),
    maxToolCalls: z.number().int().min(1).max(12).optional().describe("Max read-only tool calls for Tier-2 agent (max 12)"),
    timeoutMs: z.number().int().min(1).max(600_000).optional().describe("Tier-2 diagnostic timeout in ms (max 600000)"),
    reason: z.string().optional().describe("Optional pause or stall context note"),
    includeReport: z.boolean().optional().describe("Include full evidence and suggestedFix in receipt"),
  }),
  output: TriageAnalyzeOutputSchema,
  target: (input) => {
    const parsed = Subject.safeParse(input.subject);
    return parsed.success ? subjectTarget(parsed.data) : input.subject;
  },
});

export const triageList = actionRef("triage.list", {
  description:
    "List triage diagnosis summaries, most recent first (default limit 10). Use triage.get for full evidence and suggestedFix.",
  input: z.object({
    subject: z.string().min(1).optional().describe("Filter by watch subject, session id, or run id"),
    category: TriageCategory.optional().describe("Filter by verdict category (e.g. \"box-denied\", \"looping\", \"workflow-error\")"),
    tier: TriageTier.optional().describe("Filter by tier (\"deterministic\" or \"agent\")"),
    trigger: TriageTrigger.optional().describe("Filter by trigger source"),
    since: z.number().int().nonnegative().optional().describe("Only reports created at or after epoch ms"),
    detail: z.enum(["summary", "full"]).optional().describe("Response detail level (\"summary\" default or \"full\")"),
    limit: z.number().int().min(1).max(100).optional().describe("Max report summaries per page (default 10, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    reports: z.array(TriageListItemSchema),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const triageGet = actionRef("triage.get", {
  description: "Read a full triage diagnosis report, evidence items, and suggested fix by triage-... id.",
  input: z.object({
    id: TriageIdSchema.describe("Triage report id (triage-...) from triage.list or triage.analyze"),
  }),
  output: TriageReportSchema,
});
