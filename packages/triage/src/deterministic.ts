/**
 * Tier 1 deterministic journal analyzer: reads facts already in Niwa's journal at zero token cost
 * and classifies clear failure/wait/recovery cases immediately, while building a bounded evidence
 * packet for Tier 2 whenever a grey-zone case needs transcript or workflow inspection.
 */

import { z } from "zod";

import { resolveQuery } from "@niwa-labs/niwa/core";
import type { JournalReader, StoredRecord } from "@niwa-labs/niwa/core";
import { Subject, runSubject, tryRunSubject, trySessionSubject } from "@niwa-labs/niwa-watch/records";

import type { TriageTrigger, TriageVerdict } from "./records.ts";

/** Journal record types read during deterministic triage. */
export const TRIAGE_SOURCES: readonly string[] = [
  "session.*",
  "request.*",
  "watch.*",
  "workflow.run.*",
  "workflow.scope.*",
  "workflow.phase.*",
  "workflow.step.*",
];

/** Error thrown when a caller passes a subject that cannot be resolved to a session or run. */
export class UnknownTriageSubject extends Error {
  override name = "UnknownTriageSubject";
  constructor(readonly raw: string) {
    super(`cannot resolve triage subject ${JSON.stringify(raw)}: expected session:<harness> <native>, run:<id>, s-<id>, or run-<id>`);
  }
}

/** Parsed target identity. */
export type ResolvedSubject =
  | { readonly kind: "session"; readonly subject: Subject; readonly ref: string; readonly harness: string; readonly native: string; readonly sessionId?: string }
  | { readonly kind: "run"; readonly subject: Subject; readonly runId: string };

/** Bounded evidence packet summarizing journal facts for Tier 1 verdicts and Tier 2 prompts. */
export interface EvidencePacket {
  readonly subject: Subject;
  readonly kind: "session" | "run";
  readonly sessionId?: string;
  readonly sessionRef?: string;
  readonly harness?: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly runId?: string;
  readonly trigger: TriageTrigger;
  readonly triggerReason?: string;
  readonly stateSummary: string;
  readonly openRequests: readonly { id: string; question: string; to: string; at: number }[];
  readonly openReverseQuestions: readonly { id: string; at: number }[];
  readonly recentTools: readonly string[];
  readonly latestTurnEnding?: {
    readonly turn: number;
    readonly how?: string;
    readonly diagnostic?: string;
    readonly failureKind?: string;
    readonly failureDetail?: string;
    readonly retryAfterMs?: number;
    readonly hints?: readonly string[];
    readonly at: number;
  };
  readonly latestPause?: { readonly reason: string; readonly key?: string; readonly choices?: readonly string[]; readonly at: number };
  readonly openStuckFlag?: { readonly kind: string; readonly since: number; readonly last: number };
  readonly linkedSessions: readonly { id: string; ref: string; state: string }[];
  readonly timeline: readonly string[];
}

/** Result of Tier 1 deterministic triage. */
export interface DeterministicAnalysis {
  readonly resolved: ResolvedSubject;
  readonly verdict: TriageVerdict;
  /** True when the journal facts alone leave a grey zone that benefits from Tier 2 agent inspection. */
  readonly needsAgent: boolean;
  readonly packet: EvidencePacket;
}

// Lightweight permissive schemas for journal records so unknown fields never break triage.
const SessionStartedRow = z.object({
  session: z.string().min(1),
  id: z.string().min(1),
  cwd: z.string().optional(),
  run: z.string().optional(),
  mode: z.string().optional(),
});
const SessionModelRow = z.object({ session: z.string().min(1), model: z.string().min(1) });
const SessionTurnStartedRow = z.object({ session: z.string().min(1), turn: z.number().int().positive() });
const DenialHintRow = z.object({
  kind: z.string(),
  path: z.string().optional(),
  host: z.string().optional(),
  profile: z.string().optional(),
  detail: z.string().optional(),
}).passthrough();
const TurnFailureRow = z.object({
  kind: z.string(),
  detail: z.string().optional(),
  retryAfterMs: z.number().optional(),
}).passthrough();
const SessionTurnEndedRow = z.object({
  session: z.string().min(1),
  turn: z.number().int().positive(),
  how: z.string().optional(),
  diagnostic: z.string().optional(),
  failure: TurnFailureRow.optional(),
  hints: z.array(DenialHintRow).optional(),
});
const SessionActivityRow = z.object({ session: z.string().min(1), tool: z.string().optional(), permission: z.unknown().optional() });
const SessionEndedRow = z.object({ session: z.string().min(1), reason: z.string().optional() });
const SessionReverseRow = z.object({ session: z.string().min(1), id: z.string().min(1) });
const RequestCreatedRow = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  to: z.object({ kind: z.string() }).passthrough(),
  from: z.object({ kind: z.string(), harness: z.string().optional(), id: z.string().optional() }).passthrough().optional(),
});
const RequestClosedRow = z.object({ id: z.string().min(1) });
const WatchStuckRow = z.object({ subject: z.string(), since: z.number(), last: z.number(), kind: z.string() });
const WatchRecoveredRow = z.object({ subject: z.string(), since: z.number(), kind: z.string() });
const RunStartedRow = z.object({ run: z.string().min(1), file: z.string().optional(), label: z.string().optional() });
const RunPausedRow = z.object({
  run: z.string().min(1),
  reason: z.string(),
  key: z.string().optional(),
  choices: z.array(z.string()).optional(),
});
const RunPauseRequestedRow = z.object({ run: z.string().min(1), kind: z.string().optional() });
const RunContinuedRow = z.object({ run: z.string().min(1), pause: z.string().min(1) });
const RunFinishedRow = z.object({
  run: z.string().min(1),
  outcome: z.object({ status: z.string(), error: z.object({ code: z.string().optional(), message: z.string().optional() }).optional() }).passthrough(),
});
const StepStartedRow = z.object({ run: z.string().min(1), key: z.string(), action: z.string() });
const StepSettledRow = z.object({
  run: z.string().min(1),
  key: z.string(),
  outcome: z.object({
    status: z.string(),
    error: z.string().optional(),
    reason: z.string().optional(),
  }).passthrough(),
});
const StepResolvedRow = z.object({ run: z.string().min(1), choice: z.string().optional() });

function formatHint(hint: z.infer<typeof DenialHintRow>): string {
  const parts = [hint.kind];
  if (hint.path) parts.push(`path=${hint.path}`);
  if (hint.host) parts.push(`host=${hint.host}`);
  if (hint.profile) parts.push(`profile=${hint.profile}`);
  if (hint.detail) parts.push(hint.detail);
  return parts.join(" ");
}

function truncate(text: string, max = 260): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Resolve a watch subject, Niwa session id (`s-...`), or run id (`run-...`) using the journal. */
export function resolveSubject(journal: JournalReader, raw: string): ResolvedSubject {
  const trimmed = raw.trim();
  const parsed = Subject.safeParse(trimmed);
  if (parsed.success) {
    if (trimmed.startsWith("run:")) {
      return { kind: "run", subject: parsed.data, runId: trimmed.slice("run:".length) };
    }
    const ref = trimmed.slice("session:".length);
    const space = ref.indexOf(" ");
    const harness = ref.slice(0, space);
    const native = ref.slice(space + 1);
    const sessionId = findSessionId(journal, ref);
    return { kind: "session", subject: parsed.data, ref, harness, native, sessionId };
  }

  if (trimmed.startsWith("run-")) {
    const subject = tryRunSubject(trimmed);
    if (subject !== undefined) return { kind: "run", subject, runId: trimmed };
  }

  // Look up a Niwa session id (`s-...`) or unique prefix/suffix in `session.started`.
  const startedRows = journal.query(resolveQuery({ types: ["session.started"] }));
  const matches: Array<{ id: string; ref: string }> = [];
  const seen = new Set<string>();
  for (const row of startedRows) {
    const data = SessionStartedRow.safeParse(row.data);
    if (!data.success) continue;
    if (data.data.id === trimmed || data.data.session === trimmed) {
      if (!seen.has(data.data.session)) {
        seen.add(data.data.session);
        matches.push({ id: data.data.id, ref: data.data.session });
      }
    }
  }
  if (matches.length === 1) {
    const match = matches[0]!;
    const space = match.ref.indexOf(" ");
    if (space > 0) {
      const harness = match.ref.slice(0, space);
      const native = match.ref.slice(space + 1);
      const subject = trySessionSubject(harness, native);
      if (subject !== undefined) {
        return { kind: "session", subject, ref: match.ref, harness, native, sessionId: match.id };
      }
    }
  }

  throw new UnknownTriageSubject(raw);
}

function findSessionId(journal: JournalReader, ref: string): string | undefined {
  const rows = journal.query(resolveQuery({ types: ["session.started"] }));
  let found: string | undefined;
  for (const row of rows) {
    const data = SessionStartedRow.safeParse(row.data);
    if (data.success && data.data.session === ref) found = data.data.id;
  }
  return found;
}

/** Run Tier 1 deterministic diagnosis against the journal. */
export function analyzeDeterministically(
  journal: JournalReader,
  rawSubject: string,
  opts: { trigger: TriageTrigger; reason?: string; now: number },
): DeterministicAnalysis {
  const resolved = resolveSubject(journal, rawSubject);
  const rows = journal.query(resolveQuery({ types: TRIAGE_SOURCES }));
  return resolved.kind === "session"
    ? analyzeSession(resolved, rows, opts)
    : analyzeRun(resolved, rows, opts);
}

function analyzeSession(
  target: Extract<ResolvedSubject, { kind: "session" }>,
  rows: readonly StoredRecord[],
  opts: { trigger: TriageTrigger; reason?: string; now: number },
): DeterministicAnalysis {
  let sessionId = target.sessionId;
  let cwd: string | undefined;
  let model: string | undefined;
  let runId: string | undefined;
  let endedAt: number | undefined;
  let endReason: string | undefined;
  let activeTurn: number | undefined;
  let lastActivityAt: number | undefined;
  const recentTools: string[] = [];
  const timeline: string[] = [];
  let latestTurnEnded: EvidencePacket["latestTurnEnding"] | undefined;
  let openStuckFlag: EvidencePacket["openStuckFlag"] | undefined;
  let recoveredAfterStuck = false;

  const openRequests = new Map<string, { id: string; question: string; to: string; at: number }>();
  const openReverse = new Map<string, { id: string; at: number }>();

  for (const row of rows) {
    const type = row.type as string;
    const at = Number(row.at);

    if (type === "session.started") {
      const data = SessionStartedRow.safeParse(row.data);
      if (!data.success || data.data.session !== target.ref) continue;
      sessionId = data.data.id;
      cwd = data.data.cwd ?? cwd;
      runId = data.data.run ?? runId;
      endedAt = undefined;
      endReason = undefined;
      lastActivityAt = at;
      timeline.push(`started ${data.data.id} (mode=${data.data.mode ?? "default"})`);
      continue;
    }

    if (type === "session.model") {
      const data = SessionModelRow.safeParse(row.data);
      if (data.success && data.data.session === target.ref) model = data.data.model;
      continue;
    }

    if (type === "session.turn-started") {
      const data = SessionTurnStartedRow.safeParse(row.data);
      if (!data.success || data.data.session !== target.ref) continue;
      activeTurn = data.data.turn;
      lastActivityAt = at;
      timeline.push(`turn ${data.data.turn} started`);
      continue;
    }

    if (type === "session.activity") {
      const data = SessionActivityRow.safeParse(row.data);
      if (!data.success || data.data.session !== target.ref) continue;
      lastActivityAt = at;
      if (data.data.tool) {
        recentTools.push(data.data.tool);
        if (recentTools.length > 12) recentTools.shift();
      }
      continue;
    }

    if (type === "session.turn-ended") {
      const data = SessionTurnEndedRow.safeParse(row.data);
      if (!data.success || data.data.session !== target.ref) continue;
      if (activeTurn === data.data.turn) activeTurn = undefined;
      lastActivityAt = at;
      const hints = data.data.hints?.map(formatHint);
      latestTurnEnded = {
        turn: data.data.turn,
        how: data.data.how,
        diagnostic: data.data.diagnostic ? truncate(data.data.diagnostic, 320) : undefined,
        failureKind: data.data.failure?.kind,
        failureDetail: data.data.failure?.detail ? truncate(data.data.failure.detail, 320) : undefined,
        retryAfterMs: data.data.failure?.retryAfterMs,
        hints: hints && hints.length > 0 ? hints : undefined,
        at,
      };
      const failTag = data.data.failure ? ` failure=${data.data.failure.kind}` : "";
      const hintTag = hints && hints.length > 0 ? ` hints=[${hints.join("; ")}]` : "";
      timeline.push(`turn ${data.data.turn} ended (${data.data.how ?? "completed"}${failTag}${hintTag})`);
      continue;
    }

    if (type === "session.ended") {
      const data = SessionEndedRow.safeParse(row.data);
      if (!data.success || data.data.session !== target.ref) continue;
      endedAt = at;
      endReason = data.data.reason;
      activeTurn = undefined;
      openStuckFlag = undefined;
      timeline.push(`session ended${data.data.reason ? `: ${truncate(data.data.reason, 120)}` : ""}`);
      continue;
    }

    if (type === "session.reverse.asked") {
      const data = SessionReverseRow.safeParse(row.data);
      if (data.success && data.data.session === target.ref) {
        openReverse.set(data.data.id, { id: data.data.id, at });
        timeline.push(`reverse permission asked (${data.data.id})`);
      }
      continue;
    }

    if (type === "session.reverse.answered" || type === "session.reverse.cancelled") {
      const data = SessionReverseRow.safeParse(row.data);
      if (data.success && data.data.session === target.ref) {
        openReverse.delete(data.data.id);
      }
      continue;
    }

    if (type === "request.created") {
      const data = RequestCreatedRow.safeParse(row.data);
      if (!data.success) continue;
      const from = data.data.from;
      const matchesSession =
        from?.kind === "session" &&
        from.harness === target.harness &&
        from.id === target.native;
      if (matchesSession) {
        openRequests.set(data.data.id, {
          id: data.data.id,
          question: data.data.question,
          to: data.data.to.kind,
          at,
        });
        timeline.push(`request opened ${data.data.id} (${data.data.question} -> ${data.data.to.kind})`);
      }
      continue;
    }

    if (type === "request.answered" || type === "request.cancelled" || type === "request.expired") {
      const data = RequestClosedRow.safeParse(row.data);
      if (data.success) openRequests.delete(data.data.id);
      continue;
    }

    if (type === "watch.stuck") {
      const data = WatchStuckRow.safeParse(row.data);
      if (data.success && data.data.subject === target.subject) {
        openStuckFlag = { kind: data.data.kind, since: data.data.since, last: data.data.last };
        recoveredAfterStuck = false;
        timeline.push(`watch.stuck (${data.data.kind})`);
      }
      continue;
    }

    if (type === "watch.recovered") {
      const data = WatchRecoveredRow.safeParse(row.data);
      if (data.success && data.data.subject === target.subject) {
        if (openStuckFlag && openStuckFlag.since === data.data.since && openStuckFlag.kind === data.data.kind) {
          openStuckFlag = undefined;
          recoveredAfterStuck = true;
          timeline.push(`watch.recovered (${data.data.kind})`);
        }
      }
      continue;
    }
  }

  const openReqList = [...openRequests.values()];
  const openRevList = [...openReverse.values()];
  const stateSummary = endedAt !== undefined
    ? `ended${endReason ? ` (${endReason})` : ""}`
    : activeTurn !== undefined
      ? `in turn ${activeTurn}, last activity ${lastActivityAt !== undefined ? `${Math.max(0, Math.round((opts.now - lastActivityAt) / 1000))}s ago` : "unknown"}`
      : latestTurnEnded
        ? `idle after turn ${latestTurnEnded.turn} (${latestTurnEnded.how ?? "completed"})`
        : "known in journal";

  const packet: EvidencePacket = {
    subject: target.subject,
    kind: "session",
    sessionId,
    sessionRef: target.ref,
    harness: target.harness,
    model,
    cwd,
    runId,
    trigger: opts.trigger,
    triggerReason: opts.reason,
    stateSummary,
    openRequests: openReqList,
    openReverseQuestions: openRevList,
    recentTools,
    latestTurnEnding: latestTurnEnded,
    openStuckFlag,
    linkedSessions: [],
    timeline: timeline.slice(-16),
  };

  // Rule 1: Triggered by watch.stuck, but session already ended or recovered cleanly.
  if (opts.trigger === "watch.stuck" && (endedAt !== undefined || recoveredAfterStuck)) {
    return {
      resolved: { ...target, sessionId },
      needsAgent: false,
      packet,
      verdict: {
        category: "recovered",
        confidence: "high",
        summary: endedAt !== undefined
          ? `Session ${sessionId ?? target.ref} has already ended${endReason ? ` (${endReason})` : ""}.`
          : `Session ${sessionId ?? target.ref} already resumed activity and cleared its watch.stuck flag.`,
        recommendedAction: "none",
        evidence: packet.timeline.slice(-4),
      },
    };
  }

  // Rule 2: Open owner request or reverse permission question.
  const ownerRequests = openReqList.filter((req) => req.to === "owner");
  if (ownerRequests.length > 0 || openRevList.length > 0) {
    const ids = [...ownerRequests.map((r) => `${r.id} (${r.question})`), ...openRevList.map((r) => `reverse:${r.id}`)];
    return {
      resolved: { ...target, sessionId },
      needsAgent: false,
      packet,
      verdict: {
        category: "waiting-human",
        confidence: "high",
        summary: `Session ${sessionId ?? target.ref} is waiting for a human response on ${ids.join(", ")}.`,
        recommendedAction: "wait-for-owner",
        evidence: ids.map((id) => `open question: ${id}`),
        suggestedFix: `Answer open request ${ownerRequests[0]?.id ?? openRevList[0]?.id} so the session can proceed.`,
      },
    };
  }

  // Rule 3: Sandbox / box denial hints or box-refused TurnFailure.
  const hasBoxHints = (latestTurnEnded?.hints?.length ?? 0) > 0;
  if (hasBoxHints || latestTurnEnded?.failureKind === "box-refused") {
    const hints = latestTurnEnded?.hints ?? [];
    const evidence = [
      ...hints.map((h) => `sandbox hint: ${h}`),
      ...(latestTurnEnded?.diagnostic ? [`diagnostic: ${latestTurnEnded.diagnostic}`] : []),
      ...(latestTurnEnded?.failureDetail ? [`failure detail: ${latestTurnEnded.failureDetail}`] : []),
    ];
    return {
      resolved: { ...target, sessionId },
      needsAgent: false,
      packet,
      verdict: {
        category: "box-denied",
        confidence: "high",
        summary: `Session ${sessionId ?? target.ref} hit a sandbox confinement denial${hints.length > 0 ? ` (${hints[0]})` : ""}.`,
        recommendedAction: "widen-box",
        evidence: evidence.length > 0 ? evidence : ["failure.kind = box-refused"],
        suggestedFix: hints.length > 0
          ? `Restart or re-run with expanded box access covering: ${hints.join("; ")}.`
          : "Re-run with expanded box access or `box: \"harness\"` where supported.",
      },
    };
  }

  // Rule 4: Structured TurnFailure from latest turn ending.
  if (latestTurnEnded?.failureKind) {
    const classified = classifyTurnFailure(sessionId ?? target.ref, latestTurnEnded);
    if (classified !== undefined) {
      return {
        resolved: { ...target, sessionId },
        needsAgent: classified.needsAgent,
        packet,
        verdict: classified.verdict,
      };
    }
  }

  // Rule 5: Looping session detected by watch or repeated identical tool calls.
  if (openStuckFlag?.kind === "looping") {
    const lastTools = recentTools.slice(-6).join(", ");
    return {
      resolved: { ...target, sessionId },
      needsAgent: true,
      packet,
      verdict: {
        category: "looping",
        confidence: "medium",
        summary: `Session ${sessionId ?? target.ref} was flagged as looping without progress${lastTools ? ` (recent tools: ${lastTools})` : ""}.`,
        recommendedAction: "interrupt-and-steer",
        evidence: [
          `watch.stuck kind=looping since=${openStuckFlag.since}`,
          ...(lastTools ? [`recent tools: ${lastTools}`] : []),
        ],
        suggestedFix: "Inspect the last tool calls and interrupt the turn with a concrete correction.",
      },
    };
  }

  // Rule 6: Silent stall (watch.stuck kind=silent or active turn with no clear failure).
  if (endedAt === undefined && (openStuckFlag?.kind === "silent" || activeTurn !== undefined)) {
    const silentSec = lastActivityAt !== undefined ? Math.max(0, Math.round((opts.now - lastActivityAt) / 1000)) : undefined;
    return {
      resolved: { ...target, sessionId },
      needsAgent: true,
      packet,
      verdict: {
        category: "silent-stall",
        confidence: "low",
        summary: activeTurn !== undefined
          ? `Session ${sessionId ?? target.ref} has an active turn with no recent progress${silentSec !== undefined ? ` (${silentSec}s since last activity)` : ""} and no open owner request.`
          : `Session ${sessionId ?? target.ref} was flagged silent by watch${silentSec !== undefined ? ` (${silentSec}s since last activity)` : ""} with no open owner request.`,
        recommendedAction: "inspect-manually",
        evidence: [
          ...(openStuckFlag ? [`watch.stuck kind=${openStuckFlag.kind}`] : []),
          `state: ${stateSummary}`,
          ...(recentTools.length > 0 ? [`recent tools: ${recentTools.slice(-6).join(", ")}`] : []),
        ],
        suggestedFix: "Inspect the session transcript tail to determine whether the model/tool is hung or still working.",
      },
    };
  }

  // Rule 7: Failed or unknown turn ending without structured failure classification -> grey zone!
  if (latestTurnEnded && (latestTurnEnded.how === "failed" || latestTurnEnded.how === "unknown" || latestTurnEnded.how === "interrupted")) {
    return {
      resolved: { ...target, sessionId },
      needsAgent: true,
      packet,
      verdict: {
        category: "unknown",
        confidence: "low",
        summary: `Session ${sessionId ?? target.ref} ended turn ${latestTurnEnded.turn} with status "${latestTurnEnded.how}"${latestTurnEnded.diagnostic ? `: ${latestTurnEnded.diagnostic}` : ""}.`,
        recommendedAction: "inspect-manually",
        evidence: [
          `turn ${latestTurnEnded.turn} ended: ${latestTurnEnded.how}`,
          ...(latestTurnEnded.diagnostic ? [`diagnostic: ${latestTurnEnded.diagnostic}`] : []),
        ],
        suggestedFix: "Read the session transcript tail to identify the underlying error before retrying.",
      },
    };
  }

  // Rule 8: Cleanly completed or ended session.
  if (endedAt !== undefined || latestTurnEnded?.how === "completed" || (latestTurnEnded !== undefined && latestTurnEnded.how === undefined)) {
    return {
      resolved: { ...target, sessionId },
      needsAgent: false,
      packet,
      verdict: {
        category: "recovered",
        confidence: "high",
        summary: endedAt !== undefined
          ? `Session ${sessionId ?? target.ref} ended normally${endReason ? ` (${endReason})` : ""}.`
          : `Session ${sessionId ?? target.ref} completed its latest turn cleanly and is currently idle.`,
        recommendedAction: "none",
        evidence: packet.timeline.slice(-4),
      },
    };
  }

  return {
    resolved: { ...target, sessionId },
    needsAgent: true,
    packet,
    verdict: {
      category: "unknown",
      confidence: "low",
      summary: `Insufficient journal evidence to diagnose session ${sessionId ?? target.ref}.`,
      recommendedAction: "inspect-manually",
      evidence: packet.timeline.length > 0 ? packet.timeline.slice(-4) : [`no recent session records found for ${target.ref}`],
    },
  };
}

function classifyTurnFailure(
  label: string,
  ending: NonNullable<EvidencePacket["latestTurnEnding"]>,
): { verdict: TriageVerdict; needsAgent: boolean } | undefined {
  const kind = ending.failureKind;
  if (!kind) return undefined;
  const detail = ending.failureDetail ?? ending.diagnostic;
  const baseEvidence = [
    `turn ${ending.turn} failure.kind = ${kind}`,
    ...(detail ? [`detail: ${detail}`] : []),
    ...(ending.retryAfterMs !== undefined ? [`retryAfterMs = ${ending.retryAfterMs}`] : []),
  ];

  if (kind === "rate-limit" || kind === "overloaded") {
    return {
      needsAgent: false,
      verdict: {
        category: "rate-limited",
        confidence: "high",
        summary: `Session ${label} failed due to provider ${kind}${ending.retryAfterMs ? ` (retry after ${Math.ceil(ending.retryAfterMs / 1000)}s)` : ""}.`,
        recommendedAction: "retry",
        evidence: baseEvidence,
        suggestedFix: ending.retryAfterMs
          ? `Retry after ${Math.ceil(ending.retryAfterMs / 1000)} seconds or let automatic retry resume it.`
          : "Retry the turn after a short backoff.",
      },
    };
  }

  if (kind === "auth" || kind === "quota") {
    return {
      needsAgent: false,
      verdict: {
        category: "auth-or-quota",
        confidence: "high",
        summary: `Session ${label} failed due to provider ${kind} error${detail ? `: ${detail}` : ""}.`,
        recommendedAction: "switch-harness-or-model",
        evidence: baseEvidence,
        suggestedFix: kind === "auth"
          ? "Refresh credentials for this harness or switch to another harness."
          : "Switch to another harness/model with remaining quota.",
      },
    };
  }

  if (kind === "context-limit") {
    return {
      needsAgent: false,
      verdict: {
        category: "context-limit",
        confidence: "high",
        summary: `Session ${label} hit the model context window limit.`,
        recommendedAction: "interrupt-and-steer",
        evidence: baseEvidence,
        suggestedFix: "Compact the session or start a fresh session seeded with a concise summary.",
      },
    };
  }

  if (kind === "transient") {
    return {
      needsAgent: false,
      verdict: {
        category: "transient-error",
        confidence: "medium",
        summary: `Session ${label} encountered a transient provider/transport error${detail ? `: ${detail}` : ""}.`,
        recommendedAction: "retry",
        evidence: baseEvidence,
        suggestedFix: "Retry the failed turn.",
      },
    };
  }

  // Unclassified / "other" failure -> escalate to Tier 2 so it can read the transcript!
  return {
    needsAgent: true,
    verdict: {
      category: "unknown",
      confidence: "low",
      summary: `Session ${label} failed with an unclassified error (${kind})${detail ? `: ${detail}` : ""}.`,
      recommendedAction: "inspect-manually",
      evidence: baseEvidence,
      suggestedFix: "Inspect the session transcript tail to pinpoint the root cause.",
    },
  };
}

function analyzeRun(
  target: Extract<ResolvedSubject, { kind: "run" }>,
  rows: readonly StoredRecord[],
  opts: { trigger: TriageTrigger; reason?: string; now: number },
): DeterministicAnalysis {
  let finishedOutcome: { status: string; message?: string } | undefined;
  let latestPause: EvidencePacket["latestPause"] | undefined;
  let manualPause: { id: string; deadline: boolean } | undefined;
  let openStuckFlag: EvidencePacket["openStuckFlag"] | undefined;
  let recoveredAfterStuck = false;
  let runFile: string | undefined;
  const timeline: string[] = [];
  const openRequests = new Map<string, { id: string; question: string; to: string; at: number }>();
  const stepErrors: string[] = [];
  const linkedSessionsMap = new Map<string, { id: string; ref: string; state: string }>();

  for (const row of rows) {
    const type = row.type as string;
    const at = Number(row.at);

    if (type === "workflow.run.started") {
      const data = RunStartedRow.safeParse(row.data);
      if (!data.success || data.data.run !== target.runId) continue;
      runFile = data.data.file ?? runFile;
      finishedOutcome = undefined;
      latestPause = undefined;
      timeline.push(`run started${data.data.label ? ` (${data.data.label})` : ""}`);
      continue;
    }

    if (type === "workflow.run.paused") {
      const data = RunPausedRow.safeParse(row.data);
      if (!data.success || data.data.run !== target.runId) continue;
      latestPause = {
        reason: truncate(data.data.reason, 400),
        key: data.data.key,
        choices: data.data.choices,
        at,
      };
      timeline.push(`run paused${data.data.key ? ` on ${data.data.key}` : ""}: ${truncate(data.data.reason, 160)}`);
      continue;
    }

    if (type === "workflow.run.pause-requested") {
      const data = RunPauseRequestedRow.safeParse(row.data);
      if (!data.success || data.data.run !== target.runId) continue;
      manualPause = { id: String(row.id), deadline: data.data.kind === "deadline" };
      timeline.push(data.data.kind === "deadline" ? "run deadline reached" : "manual pause requested");
      continue;
    }

    if (type === "workflow.run.continued") {
      const data = RunContinuedRow.safeParse(row.data);
      if (data.success && data.data.run === target.runId && manualPause?.id === data.data.pause) {
        manualPause = undefined;
        timeline.push("run continued");
      }
      continue;
    }

    if (type === "workflow.run.finished") {
      const data = RunFinishedRow.safeParse(row.data);
      if (!data.success || data.data.run !== target.runId) continue;
      finishedOutcome = { status: data.data.outcome.status, message: data.data.outcome.error?.message };
      latestPause = undefined;
      timeline.push(`run finished (${data.data.outcome.status})`);
      continue;
    }

    if (type === "workflow.step.resolved") {
      const data = StepResolvedRow.safeParse(row.data);
      if (data.success && data.data.run === target.runId) {
        if (data.data.choice !== "cancel") latestPause = undefined;
        timeline.push(`pause resolved${data.data.choice ? ` (${data.data.choice})` : ""}`);
      }
      continue;
    }

    if (type === "workflow.step.started") {
      const data = StepStartedRow.safeParse(row.data);
      if (data.success && data.data.run === target.runId) {
        timeline.push(`step ${data.data.key}: ${data.data.action}`);
      }
      continue;
    }

    if (type === "workflow.step.settled") {
      const data = StepSettledRow.safeParse(row.data);
      if (data.success && data.data.run === target.runId) {
        const message = data.data.outcome.error ?? (data.data.outcome.status === "denied" ? data.data.outcome.reason : undefined);
        if (message) stepErrors.push(`${data.data.key}: ${truncate(message, 220)}`);
      }
      continue;
    }

    if (type === "session.started") {
      const data = SessionStartedRow.safeParse(row.data);
      if (data.success && data.data.run === target.runId) {
        linkedSessionsMap.set(data.data.session, { id: data.data.id, ref: data.data.session, state: "started" });
      }
      continue;
    }

    if (type === "session.ended") {
      const data = SessionEndedRow.safeParse(row.data);
      if (data.success && linkedSessionsMap.has(data.data.session)) {
        const entry = linkedSessionsMap.get(data.data.session)!;
        linkedSessionsMap.set(data.data.session, { ...entry, state: "ended" });
      }
      continue;
    }

    if (type === "request.created") {
      const data = RequestCreatedRow.safeParse(row.data);
      if (!data.success) continue;
      const fromRun =
        row.actor.kind === "client" &&
        row.actor.principal?.kind === "run" &&
        row.actor.principal.id === target.runId;
      if (fromRun) {
        openRequests.set(data.data.id, {
          id: data.data.id,
          question: data.data.question,
          to: data.data.to.kind,
          at,
        });
        timeline.push(`request opened ${data.data.id} (${data.data.question} -> ${data.data.to.kind})`);
      }
      continue;
    }

    if (type === "request.answered" || type === "request.cancelled" || type === "request.expired") {
      const data = RequestClosedRow.safeParse(row.data);
      if (data.success) openRequests.delete(data.data.id);
      continue;
    }

    if (type === "watch.stuck") {
      const data = WatchStuckRow.safeParse(row.data);
      if (data.success && data.data.subject === target.subject) {
        openStuckFlag = { kind: data.data.kind, since: data.data.since, last: data.data.last };
        recoveredAfterStuck = false;
        timeline.push(`watch.stuck (${data.data.kind})`);
      }
      continue;
    }

    if (type === "watch.recovered") {
      const data = WatchRecoveredRow.safeParse(row.data);
      if (data.success && data.data.subject === target.subject) {
        if (openStuckFlag && openStuckFlag.since === data.data.since && openStuckFlag.kind === data.data.kind) {
          openStuckFlag = undefined;
          recoveredAfterStuck = true;
          timeline.push(`watch.recovered (${data.data.kind})`);
        }
      }
      continue;
    }
  }

  const openReqList = [...openRequests.values()];
  const linkedSessions = [...linkedSessionsMap.values()];
  const stateSummary = finishedOutcome
    ? `finished (${finishedOutcome.status})`
    : latestPause
      ? `paused${latestPause.key ? ` on ${latestPause.key}` : ""}: ${latestPause.reason}`
      : manualPause
        ? manualPause.deadline ? "paused (deadline reached)" : "paused (manual hold)"
        : runFile
          ? `active (${runFile})`
          : "known in journal";

  const packet: EvidencePacket = {
    subject: target.subject,
    kind: "run",
    runId: target.runId,
    trigger: opts.trigger,
    triggerReason: opts.reason,
    stateSummary,
    openRequests: openReqList,
    openReverseQuestions: [],
    recentTools: [],
    latestPause,
    openStuckFlag,
    linkedSessions,
    timeline: timeline.slice(-16),
  };

  // Rule 1: Triggered by watch.stuck, but run already finished or recovered.
  if (opts.trigger === "watch.stuck" && (finishedOutcome !== undefined || recoveredAfterStuck)) {
    return {
      resolved: target,
      needsAgent: false,
      packet,
      verdict: {
        category: "recovered",
        confidence: "high",
        summary: finishedOutcome
          ? `Workflow run ${target.runId} has already finished (${finishedOutcome.status}).`
          : `Workflow run ${target.runId} resumed progress and cleared its watch.stuck flag.`,
        recommendedAction: "none",
        evidence: packet.timeline.slice(-4),
      },
    };
  }

  // Rule 2: Shielded cancel stuck past grace window.
  if (openStuckFlag?.kind === "shielded-cancel") {
    return {
      resolved: target,
      needsAgent: false,
      packet,
      verdict: {
        category: "shielded-cancel",
        confidence: "high",
        summary: `Workflow run ${target.runId} was cancelled, but a shielded cleanup scope is still holding it open past grace time.`,
        recommendedAction: "cancel",
        evidence: [`watch.stuck kind=shielded-cancel since=${openStuckFlag.since}`],
        suggestedFix: "Inspect the shielded cleanup step or end any lingering child sessions.",
      },
    };
  }

  // Rule 3: Manual pause or deadline pause awaiting owner.
  if (manualPause !== undefined) {
    return {
      resolved: target,
      needsAgent: false,
      packet,
      verdict: {
        category: "waiting-human",
        confidence: "high",
        summary: manualPause.deadline
          ? `Workflow run ${target.runId} reached its configured deadline and is waiting for extension or cancellation.`
          : `Workflow run ${target.runId} is held by an explicit pause request.`,
        recommendedAction: "wait-for-owner",
        evidence: [manualPause.deadline ? "workflow.run.pause-requested (deadline)" : "workflow.run.pause-requested (manual)"],
        suggestedFix: manualPause.deadline
          ? "Extend the deadline with `workflow.extend` or cancel the run."
          : "Resume with `workflow.continue` when ready.",
      },
    };
  }

  // Rule 4: Open owner request (without an error pause taking precedence).
  const ownerRequests = openReqList.filter((r) => r.to === "owner");
  if (ownerRequests.length > 0 && latestPause === undefined) {
    return {
      resolved: target,
      needsAgent: false,
      packet,
      verdict: {
        category: "waiting-human",
        confidence: "high",
        summary: `Workflow run ${target.runId} is waiting for the owner to answer ${ownerRequests.map((r) => `${r.id} (${r.question})`).join(", ")}.`,
        recommendedAction: "wait-for-owner",
        evidence: ownerRequests.map((r) => `open request ${r.id}: ${r.question}`),
        suggestedFix: `Answer request ${ownerRequests[0]!.id} to unblock the run.`,
      },
    };
  }

  // Rule 5: Paused workflow run due to an error/step failure.
  if (latestPause !== undefined) {
    const reasonLower = latestPause.reason.toLowerCase();
    const evidence = [
      `paused reason: ${latestPause.reason}`,
      ...(latestPause.key ? [`paused step: ${latestPause.key}`] : []),
      ...(latestPause.choices ? [`choices: ${latestPause.choices.join(", ")}`] : []),
      ...stepErrors.slice(-3).map((e) => `step error: ${e}`),
      ...linkedSessions.slice(-3).map((s) => `child session: ${s.id} (${s.ref}, ${s.state})`),
    ];

    if (reasonLower.includes("rate limit") || reasonLower.includes("rate-limit") || reasonLower.includes("429") || reasonLower.includes("overloaded")) {
      return {
        resolved: target,
        needsAgent: false,
        packet,
        verdict: {
          category: "rate-limited",
          confidence: "high",
          summary: `Workflow run ${target.runId} paused due to upstream rate limiting or overload.`,
          recommendedAction: "retry",
          evidence,
          suggestedFix: "Retry the paused step after a brief backoff.",
        },
      };
    }

    if (reasonLower.includes("box") && (reasonLower.includes("refused") || reasonLower.includes("denied") || reasonLower.includes("eperm") || reasonLower.includes("eacces"))) {
      return {
        resolved: target,
        needsAgent: false,
        packet,
        verdict: {
          category: "box-denied",
          confidence: "high",
          summary: `Workflow run ${target.runId} paused because a sandboxed step was denied access.`,
          recommendedAction: "widen-box",
          evidence,
          suggestedFix: "Grant the required box path/host/profile and retry the paused step.",
        },
      };
    }

    if (reasonLower.includes("quota") || reasonLower.includes("unauthorized") || reasonLower.includes("authentication") || reasonLower.includes("invalid api key")) {
      return {
        resolved: target,
        needsAgent: false,
        packet,
        verdict: {
          category: "auth-or-quota",
          confidence: "high",
          summary: `Workflow run ${target.runId} paused due to an authentication or quota failure.`,
          recommendedAction: "switch-harness-or-model",
          evidence,
          suggestedFix: "Check provider credentials/quota or re-run with a different harness/model.",
        },
      };
    }

    // Opaque workflow pause -> grey zone! Escalate to Tier 2 to call workflow.inspect and read child sessions!
    return {
      resolved: target,
      needsAgent: true,
      packet,
      verdict: {
        category: "workflow-error",
        confidence: "medium",
        summary: `Workflow run ${target.runId} paused${latestPause.key ? ` on step "${latestPause.key}"` : ""}: ${latestPause.reason}`,
        recommendedAction: "inspect-manually",
        evidence,
        suggestedFix: "Inspect the workflow state and child session transcripts to decide between retry, skip, or cancel.",
      },
    };
  }

  // Rule 6: Looping or silent run flagged by watch.
  if (openStuckFlag?.kind === "looping") {
    return {
      resolved: target,
      needsAgent: true,
      packet,
      verdict: {
        category: "looping",
        confidence: "medium",
        summary: `Workflow run ${target.runId} is repeating identical steps without progressing.`,
        recommendedAction: "cancel",
        evidence: [`watch.stuck kind=looping since=${openStuckFlag.since}`, ...packet.timeline.slice(-5)],
        suggestedFix: "Inspect the repeating workflow step and child sessions before cancelling or revising.",
      },
    };
  }

  if (openStuckFlag?.kind === "silent") {
    return {
      resolved: target,
      needsAgent: true,
      packet,
      verdict: {
        category: "silent-stall",
        confidence: "low",
        summary: `Workflow run ${target.runId} went silent with no recorded progress.`,
        recommendedAction: "inspect-manually",
        evidence: [`watch.stuck kind=silent since=${openStuckFlag.since}`, ...packet.timeline.slice(-5)],
        suggestedFix: "Inspect active steps and child sessions via `workflow.inspect` and `session.read`.",
      },
    };
  }

  // Rule 7: Finished run.
  if (finishedOutcome !== undefined) {
    const failed = finishedOutcome.status === "failed";
    return {
      resolved: target,
      needsAgent: failed,
      packet,
      verdict: failed
        ? {
            category: "workflow-error",
            confidence: "medium",
            summary: `Workflow run ${target.runId} finished with status "failed"${finishedOutcome.message ? `: ${finishedOutcome.message}` : ""}.`,
            recommendedAction: "inspect-manually",
            evidence: packet.timeline.slice(-5),
          }
        : {
            category: "recovered",
            confidence: "high",
            summary: `Workflow run ${target.runId} has already finished (${finishedOutcome.status}).`,
            recommendedAction: "none",
            evidence: packet.timeline.slice(-4),
          },
    };
  }

  return {
    resolved: target,
    needsAgent: true,
    packet,
    verdict: {
      category: "unknown",
      confidence: "low",
      summary: `Insufficient journal evidence to classify workflow run ${target.runId}.`,
      recommendedAction: "inspect-manually",
      evidence: packet.timeline.length > 0 ? packet.timeline.slice(-4) : [`no recent workflow records found for ${runSubject(target.runId)}`],
    },
  };
}
