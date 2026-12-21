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
import { sessionEnd, sessionOverview, sessionStart, sessionTurnWait } from "@niwa-labs/niwa/sessions/records";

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

/** Harness kinds that can refuse a mutating built-in tool through `visible.disabledTools`. */
const READ_ONLY_HARNESS_TOOLS = [
  "Bash",
  "bash",
  "shell",
  "Edit",
  "edit",
  "Write",
  "write",
  "MultiEdit",
  "NotebookEdit",
  "apply_patch",
  "Task",
  "TodoWrite",
];

/**
 * Canonical argument representation for duplicate-call detection: object keys are sorted
 * recursively, arrays keep their order, and omitted arguments compare as `{}`.
 */
export function normalizeToolCallArgs(input: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) {
        const child = record[key];
        if (child !== undefined) out[key] = canonical(child);
      }
      return out;
    }
    return value;
  };
  try {
    return JSON.stringify(canonical(input === undefined ? {} : input));
  } catch {
    return String(input);
  }
}

export type ToolCallGuardDecision =
  | { readonly allowed: true; readonly callNumber: number }
  | { readonly allowed: false; readonly reason: "duplicate-call" | "budget-exhausted"; readonly message: string };

/** Mechanically enforce the Tier 2 tool-call budget and ban identical repeated calls. */
export class DiagnosticToolCallGuard {
  readonly maxCalls: number;
  readonly #seen = new Set<string>();
  readonly principalIds = new Set<string>();
  #calls = 0;

  constructor(maxCalls: number) {
    if (!Number.isSafeInteger(maxCalls) || maxCalls < 1) {
      throw new RangeError(`triage maxToolCalls must be a positive integer, got ${String(maxCalls)}`);
    }
    this.maxCalls = maxCalls;
  }

  get callCount(): number {
    return this.#calls;
  }

  get remaining(): number {
    return Math.max(0, this.maxCalls - this.#calls);
  }

  /** Decide one tool call; only an allowed call consumes budget and is remembered. */
  decide(name: string, input: unknown): ToolCallGuardDecision {
    const key = `${name}:${normalizeToolCallArgs(input)}`;
    if (this.#seen.has(key)) {
      return {
        allowed: false,
        reason: "duplicate-call",
        message: `duplicate read-only tool call rejected: ${name} with identical arguments`,
      };
    }
    if (this.#calls >= this.maxCalls) {
      return {
        allowed: false,
        reason: "budget-exhausted",
        message: `Tier 2 tool-call budget exhausted (${this.maxCalls} calls)`,
      };
    }
    this.#seen.add(key);
    this.#calls += 1;
    return { allowed: true, callNumber: this.#calls };
  }

  /** Convenience boolean form of {@link decide}. */
  allow(name: string, input: unknown): boolean {
    return this.decide(name, input).allowed;
  }
}

/** Return the harness tools to disable for a harness kind/name, or undefined when unsupported. */
export function disabledToolsForHarness(
  kind: string | undefined,
  name: string | undefined,
): string[] | undefined {
  const labels = [kind, name]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map((value) => value.toLowerCase());
  const is = (...prefixes: string[]): boolean =>
    labels.some((label) =>
      prefixes.some((prefix) => label === prefix || label.startsWith(`${prefix}-`) || label.startsWith(`${prefix}_`)),
    );
  if (is("codex")) return ["shell", "web_search"];
  if (is("zcode", "claude-code", "claude-sdk", "claude", "pi")) return [...READ_ONLY_HARNESS_TOOLS];
  return undefined;
}

/** Build the JSON Schema passed to `session.start` for structured verdict output. */
export function verdictJsonSchema(): JsonSchema {
  return z.toJSONSchema(TriageVerdictSchema, { io: "output", unrepresentable: "any" }) as JsonSchema;
}

/**
 * Build a concise, bounded diagnostic prompt containing Tier 1's evidence packet and verdict JSON
 * Schema. The Tier 2 call budget and repeat ban are enforced mechanically through ask rules, so
 * the prompt carries no redundant budget rule.
 */
export function buildDiagnosticPrompt(packet: EvidencePacket, _maxToolCalls?: number): string {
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
  const prompt = buildDiagnosticPrompt(input.packet);

  let harnessKind: string | undefined;
  try {
    const overview = await input.ctx.step(sessionOverview, {});
    const selected = overview.harnesses?.find((entry) => entry.name === input.harness) as
      | { kind?: string; control?: { tools?: string[] } }
      | undefined;
    harnessKind = selected?.kind;
    // niwa-only tools are what keep the provider inside the host-enforced ask-rule guard. When a
    // harness advertises its control capabilities without that mode, fail closed before starting.
    if (
      selected?.control !== undefined &&
      !(Array.isArray(selected.control.tools) && selected.control.tools.includes("niwa-only"))
    ) {
      throw new DiagnosticAgentError(
        `harness "${input.harness}" does not support niwa-only tools; the Tier 2 mechanical guard cannot be enforced`,
      );
    }
  } catch (error) {
    if (error instanceof DiagnosticAgentError) throw error;
    // Hosts without session.overview (mock rigs) fall back to the harness name heuristic.
  }
  const disabledTools = disabledToolsForHarness(harnessKind, input.harness);

  // Omit `schema` on `session.start` so multi-step tool narration before the final JSON verdict
  // is not discarded as `invalid-answer` by whole-turn JSON.parse; `parseVerdictValue` enforces
  // `TriageVerdictSchema` strictly on the final JSON object returned by the turn.
  const started = await input.ctx.step(sessionStart, {
    harness: input.harness,
    ...(input.model === undefined ? {} : { model: input.model }),
    cwd: input.cwd,
    mode: "full",
    tools: "niwa-only",
    box: { only: [{ read: "." }] },
    // Ask rules route every Tier 2 read-only call through triage's mechanical budget/repeat guard.
    visible: {
      actions: actions.map((name) => ({ do: name, ask: true as const })),
      ...(disabledTools === undefined ? {} : { disabledTools }),
    },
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
