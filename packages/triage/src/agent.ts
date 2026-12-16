/**
 * Tier 2 read-only diagnostic agent runner.
 *
 * Launches an ephemeral session restricted strictly to `tools: "niwa-only"` and read-only Niwa MCP
 * actions (`TRIAGE_READ_ONLY_ACTIONS`), passes Tier 1's evidence packet and a bounded tool-call
 * budget, validates the structured JSON verdict against `TriageVerdictSchema`, and always ends the
 * ephemeral session in `finally`.
 */

import { z } from "zod";

import type { ActionContext, JsonSchema } from "@niwa-labs/niwa/core";
import { sessionEnd, sessionStart, sessionTurnWait } from "@niwa-labs/niwa/sessions/records";

import type { EvidencePacket } from "./deterministic.ts";
import { TRIAGE_READ_ONLY_ACTIONS, TriageVerdictSchema } from "./records.ts";
import type { TriageVerdict } from "./records.ts";

/** Default maximum read-only tool calls instructed to the Tier 2 diagnostician. */
export const DEFAULT_MAX_TOOL_CALLS = 4;

/** Default timeout for a Tier 2 diagnostic turn (90 seconds). */
export const DEFAULT_AGENT_TIMEOUT_MS = 90_000;

/** Strict allowlist set of read-only Niwa actions permitted for diagnostic agents. */
const READ_ONLY_ALLOWLIST = new Set<string>(TRIAGE_READ_ONLY_ACTIONS);

/** Error thrown when a caller attempts to grant a non-read-only action to the diagnostic agent. */
export class UnsafeTriageActions extends Error {
  override name = "UnsafeTriageActions";
  constructor(readonly rejected: readonly string[]) {
    super(`triage agent may only use read-only Niwa actions; rejected: ${rejected.join(", ")}`);
  }
}

/** Error thrown when a Tier 2 diagnostic agent fails, times out, or returns an invalid verdict. */
export class DiagnosticAgentError extends Error {
  override name = "DiagnosticAgentError";
  constructor(message: string, readonly triageSession?: string) {
    super(message);
  }
}

/** Validate that every action requested for the diagnostic agent is strictly in the read-only allowlist. */
export function validateReadOnlyActions(actions?: readonly string[]): string[] {
  const list = actions === undefined ? [...TRIAGE_READ_ONLY_ACTIONS] : [...new Set(actions)];
  const rejected = list.filter((name) => !READ_ONLY_ALLOWLIST.has(name));
  if (rejected.length > 0) throw new UnsafeTriageActions(rejected);
  if (list.length === 0) throw new UnsafeTriageActions(["(empty action list)"]);
  return list;
}

/** Build the JSON Schema passed to `session.start` for structured verdict output. */
export function verdictJsonSchema(): JsonSchema {
  return z.toJSONSchema(TriageVerdictSchema, { io: "output", unrepresentable: "any" }) as JsonSchema;
}

/** Build a concise, bounded diagnostic prompt containing Tier 1's evidence packet and verdict JSON Schema. */
export function buildDiagnosticPrompt(packet: EvidencePacket, maxToolCalls: number): string {
  const targetHint =
    packet.kind === "session"
      ? `Target session: ${packet.sessionId ?? packet.sessionRef} (subject: ${packet.subject}).
Start by calling \`session_read\` with \`{ "session": ${JSON.stringify(packet.sessionId ?? packet.sessionRef)}, "window": { "limit": 15 } }\` to see the latest tool calls, errors, or assistant output. You may also call \`niwa_records_search\` or \`request_open\` if needed.`
      : `Target workflow run: ${packet.runId} (subject: ${packet.subject}).
Start by calling \`niwa_records_search\` (e.g. searching for ${JSON.stringify(packet.runId)}) or \`niwa_records_read\` to inspect the run's steps, access decisions, errors, and child sessions. If a child session failed or stalled, call \`session_read\` on it with \`{ "session": "<session-id>", "window": { "limit": 15 } }\`.`;

  const schemaJson = JSON.stringify(verdictJsonSchema());

  return [
    "You are Niwa's READ-ONLY shadow diagnostician.",
    "Your ONLY job is to diagnose why the target session or workflow run is stuck, failing, or paused.",
    "You have ONLY read-only Niwa inspection tools. Never attempt to mutate state, run shell commands, or edit files.",
    "",
    `HARD BUDGET: Make at most ${maxToolCalls} read-only tool calls total. Do NOT repeat the same tool call with identical arguments. As soon as the root cause is clear (or once you have made ${maxToolCalls} tool calls), stop calling tools immediately and return your final JSON verdict.`,
    "",
    targetHint,
    "",
    "Initial Tier 1 journal evidence:",
    "```json",
    JSON.stringify(packet, null, 2),
    "```",
    "",
    "Rules for the final JSON verdict:",
    "- Base every item in `evidence` on actual facts from the journal packet above or your read-only tool outputs.",
    "- Keep `summary` concise (1-3 sentences) and concrete.",
    "- Pick the most accurate `category` and `recommendedAction` from the schema enums.",
    "- Do NOT output narration before tool calls. End with ONLY a single raw JSON object matching this exact JSON Schema (no markdown fences, no trailing commentary):",
    schemaJson,
  ].join("\n");
}

/** Extract all balanced top-level `{ ... }` JSON object substrings from a string, ignoring braces inside string literals. */
function extractJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          candidates.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return candidates;
}

/** Parse a raw value returned by `session.turn-wait` into a validated `TriageVerdict`. */
export function parseVerdictValue(value: unknown): TriageVerdict {
  const direct = TriageVerdictSchema.safeParse(value);
  if (direct.success) return direct.data;

  if (typeof value === "string") {
    const trimmed = value.trim();
    const fence = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
    const directCandidates = fence?.[1] ? [fence[1].trim(), trimmed] : [trimmed];
    for (const candidate of directCandidates) {
      try {
        return TriageVerdictSchema.parse(JSON.parse(candidate));
      } catch {
        // Fall through to balanced JSON object scan (handles multi-step tool narration before final JSON).
      }
    }

    const objects = extractJsonObjects(trimmed);
    for (let i = objects.length - 1; i >= 0; i -= 1) {
      try {
        return TriageVerdictSchema.parse(JSON.parse(objects[i]!));
      } catch {
        // Try earlier candidate object if any.
      }
    }
  }

  throw new Error("diagnostic agent answer did not match TriageVerdictSchema");
}

export interface RunDiagnosticAgentInput {
  readonly ctx: ActionContext;
  readonly packet: EvidencePacket;
  readonly harness: string;
  readonly model?: string;
  readonly cwd: string;
  readonly actions: readonly string[];
  readonly maxToolCalls: number;
  readonly timeoutMs: number;
  readonly onSessionStarted: (info: { id: string; ref: string }) => void;
}

export interface RunDiagnosticAgentResult {
  readonly verdict: TriageVerdict;
  readonly triageSession: string;
  readonly harness: string;
}

/** Run an ephemeral Tier 2 read-only diagnostic session and guarantee cleanup. */
export async function runDiagnosticAgent(input: RunDiagnosticAgentInput): Promise<RunDiagnosticAgentResult> {
  const actions = validateReadOnlyActions(input.actions);
  const prompt = buildDiagnosticPrompt(input.packet, input.maxToolCalls);

  // Omit `schema` on `session.start` so multi-step tool narration before the final JSON verdict
  // is not discarded as `invalid-answer` by whole-turn JSON.parse; `parseVerdictValue` enforces
  // `TriageVerdictSchema` strictly on the final JSON object returned by the turn.
  const started = await input.ctx.step(sessionStart, {
    harness: input.harness,
    ...(input.model === undefined ? {} : { model: input.model }),
    cwd: input.cwd,
    mode: "full",
    tools: "niwa-only",
    visible: { actions },
    prompt,
  });

  // Register immediately so watch.stuck can never trigger recursive triage on this session.
  input.onSessionStarted({ id: started.session, ref: started.ref });

  try {
    if (started.handle === undefined) {
      throw new DiagnosticAgentError("diagnostic session started without a tracked turn handle", started.session);
    }

    const settled = await input.ctx.step(sessionTurnWait, {
      session: started.session,
      operation: started.handle.operation,
      ...(started.handle.turn === undefined ? {} : { turn: started.handle.turn }),
      timeoutMs: input.timeoutMs,
    });

    if (settled.status !== "completed") {
      const detail =
        settled.status === "ended"
          ? `${settled.how}${settled.diagnostic ? `: ${settled.diagnostic}` : ""}`
          : settled.status;
      throw new DiagnosticAgentError(`diagnostic turn did not complete (${detail})`, started.session);
    }

    try {
      const verdict = parseVerdictValue(settled.value);
      return { verdict, triageSession: started.session, harness: input.harness };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new DiagnosticAgentError(`invalid diagnostic verdict: ${message}`, started.session);
    }
  } finally {
    try {
      await input.ctx.step(sessionEnd, {
        session: started.session,
        reason: "shadow triage completed",
      });
    } catch {
      // Best-effort cleanup: session may have already ended.
    }
  }
}
