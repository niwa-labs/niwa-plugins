/**
 * The records of the triage plugin, and the typed references of its actions.
 *
 * Triage watches stuck sessions and paused workflow runs in shadow mode — reading facts, never
 * mutating the subject — and records a structured diagnosis (`triage.reported`). Tier 1 inspects
 * the journal deterministically at zero token cost; Tier 2 runs an ephemeral read-only diagnostic
 * session with only read-only Niwa MCP actions when the journal alone leaves a grey zone.
 */

import { z } from "zod";

import { actionRef, queryOf, record } from "@niwa-labs/core";
import type { TypeQuery } from "@niwa-labs/core";
import { Subject, subjectTarget } from "@niwa-labs/watch/records";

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
  escalationNote: z.string().optional(),
});
export type TriageReport = z.infer<typeof TriageReportSchema>;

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
  "session.recovery.inspect",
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
    "Diagnoses why a session or workflow run is stuck, failing, or paused without mutating it. Accepts a watch subject (`session:<harness> <native>` or `run:<id>`), a Niwa session id (`s-...`), or a run id (`run-...`). Runs deterministic journal analysis first (Tier 1) and escalates grey-zone cases to a read-only diagnostic agent with read-only Niwa MCP tools (Tier 2).",
  input: z.object({
    subject: z.string().min(1).describe("Watch subject (`session:<harness> <native>` or `run:<id>`), Niwa session id (`s-...`), or run id (`run-...`)."),
    mode: TriageMode.optional().describe("`auto` (Tier 1 then Tier 2 only for grey zones, default), `deterministic` (Tier 1 only, 0 tokens), or `agent` (force Tier 2 read-only agent)."),
    trigger: TriageTrigger.optional().describe("What initiated this diagnosis; defaults to `manual`."),
    harness: z.string().min(1).optional().describe("Harness override for Tier 2 diagnostic agent."),
    model: z.string().min(1).optional().describe("Model override for Tier 2 diagnostic agent."),
    maxToolCalls: z.number().int().positive().max(12).optional().describe("Maximum read-only tool calls the Tier 2 agent is instructed to make."),
    timeoutMs: z.number().int().positive().max(600_000).optional().describe("Timeout in milliseconds for the Tier 2 diagnostic turn."),
    reason: z.string().optional().describe("Optional trigger context (e.g. pause reason or stuck kind)."),
  }),
  output: TriageReportSchema,
  target: (input) => {
    const parsed = Subject.safeParse(input.subject);
    return parsed.success ? subjectTarget(parsed.data) : input.subject;
  },
});

export const triageList = actionRef("triage.list", {
  description: "Lists recorded shadow triage reports, most recent first, optionally filtered by subject, category, or tier.",
  input: z.object({
    subject: z.string().min(1).optional().describe("Filter by watch subject, Niwa session id, or run id."),
    category: TriageCategory.optional().describe("Filter by verdict category."),
    tier: TriageTier.optional().describe("Filter by diagnosis tier (`deterministic` or `agent`)."),
    limit: z.number().int().positive().max(200).optional().describe("Maximum number of reports to return (default 20)."),
  }),
  output: z.object({
    reports: z.array(TriageReportSchema),
  }),
});

export const triageGet = actionRef("triage.get", {
  description: "Returns a single triage report by its `triage-...` id.",
  input: z.object({
    id: TriageIdSchema,
  }),
  output: TriageReportSchema,
});
