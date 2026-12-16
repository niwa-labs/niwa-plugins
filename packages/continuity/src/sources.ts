/**
 * Zero-attach source capture, managed+disk identity merging, incarnation rotation,
 * bounded reconciliation with 10-minute overlap, and ACL revocation purge
 * (Specification Sections 3.1, 3.2, 11).
 */

import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { PluginApi, PluginDb } from "@niwa-labs/niwa/plugin";
import { historyList, historyRead } from "@niwa-labs/niwa/history/records";
import { sessionList, sessionMessageTarget, sessionRead, sessionResume, sessionTurnWait } from "@niwa-labs/niwa/sessions/records";

import { classifySource } from "./classifier.ts";
import type { SourceClassificationInput } from "./classifier.ts";
import { fault, sha256Hex } from "./contracts.ts";
import type { Actor, ClockQuality, Source, SourceKind, SourceOrigin } from "./contracts.ts";
import { makeId, publishEvent } from "./journal.ts";
import type { ContinuityTx } from "./journal.ts";
import {
  continuityCapsulesTable,
  continuityDistillJobsTable,
  continuityDreamOpsTable,
  continuityEvidenceLinksTable,
  continuityEvidenceTable,
  continuityOffsetsTable,
  continuityPointsTable,
  continuitySourceAliasesTable,
  continuitySourceDetailsTable,
  continuitySourcesTable,
} from "./schema.ts";

export const RECONCILE_OVERLAP_MS = 10 * 60 * 1000;
export const HANDOFF_PROMPT_MARKER = "[CONTINUITY_HANDOFF]";
export const HANDOFF_ECHO_GRACE_MS = 5_000;

const RAW_SESSION_ID_LABEL_RE = /^[a-z0-9_-]+:[0-9a-f-]{16,}$/i;
const WRAPPER_TAG_NAMES = [
  "CONTEXT_SUMMARY",
  "ADDITIONAL_METADATA",
  "SYSTEM_MESSAGE",
  "task-notification",
  "system-reminder",
  "command-message",
  "local-command-stdout",
] as const;
const PAIRED_WRAPPER_RE = new RegExp(
  `<(${WRAPPER_TAG_NAMES.join("|")})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`,
  "gi",
);
const UNCLOSED_WRAPPER_RE = new RegExp(
  `<(${WRAPPER_TAG_NAMES.join("|")})(?:\\s[^>]*)?>[\\s\\S]*$`,
  "gi",
);
const USER_REQUEST_PAIRED_RE = /<USER_REQUEST(?:\s[^>]*)?>([\s\S]*?)<\/USER_REQUEST>/gi;
const USER_REQUEST_UNCLOSED_RE = /<USER_REQUEST(?:\s[^>]*)?>([\s\S]*)$/i;
const INTERRUPTED_BOILERPLATE_RE = /^\[Request interrupted by user[^\]]*\]$/i;

export interface TranscriptEntry {
  readonly stableId: string;
  readonly ord: number;
  readonly role: Actor;
  readonly at: number;
  readonly text: string;
  readonly complete: boolean;
  readonly toolCallId?: string;
  readonly toolResultFor?: string;
  readonly artifactRef?: string;
  readonly artifactState?: "available" | "passed" | "failed";
}

export interface ObservedSessionMetadata {
  readonly installation: string;
  readonly nativeId: string;
  readonly incarnation?: string;
  /** Optional managed Niwa session id (`s-...`). */
  readonly managedId?: string | null;
  readonly harness: string;
  readonly provider?: string | null;
  readonly label?: string;
  readonly cwd?: string | null;
  readonly scopeHint?: string | null;
  readonly excluded?: boolean;
  readonly privateSession?: boolean;
  readonly incognito?: boolean;
  readonly accessRev?: string;
  readonly openSession?: string | null;
  readonly messageTarget?: string | null;
  readonly canMessage?: boolean;
  readonly messageRev?: number;
  readonly running?: boolean;
  readonly terminal?: boolean;
  readonly pendingTools?: boolean;
  readonly pendingInput?: boolean;
  /** Last completed meaningful record timestamp (ms UTC). */
  readonly lastMeaningfulAt: number;
  /** Optional mtime / file touch (NEVER resets idle or serves as cacheAnchor). */
  readonly mtimeAt?: number;
  readonly lastRequestAt?: number | null;
  readonly cacheAnchorAt?: number | null;
  readonly clockQuality?: ClockQuality;
  /** Total completed+in-flight normalized entry count (head cursor). */
  readonly head: number;
  /** SHA-256 of the normalized prefix up to covered/initial entries for truncation detection. */
  readonly prefixHash?: string | null;
  readonly classification?: SourceClassificationInput;
  readonly capabilities?: {
    readonly isolatedHandoff?: boolean;
    readonly sendIfIdle?: boolean;
  };
}

export interface ReadRangeResult {
  readonly incarnation: string;
  readonly through: number;
  readonly prefixHash: string | null;
  readonly entries: readonly TranscriptEntry[];
  readonly accessRev: string;
  readonly status: "available" | "missing" | "revoked" | "unreadable";
  readonly reason?: string;
}

export interface ReadRecordBytesResult {
  readonly status: "available" | "missing" | "changed" | "redacted" | "revoked";
  readonly bytes?: Uint8Array;
}

export interface IsolatedHandoffRequest {
  readonly installation: string;
  readonly nativeId: string;
  readonly incarnation: string;
  readonly lo: number;
  readonly hi: number;
  readonly operation: string;
  readonly deadline: number;
}

export interface IsolatedHandoffResponse {
  readonly entries: readonly TranscriptEntry[];
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedReadTokens?: number;
    readonly cachedWriteTokens?: number;
  };
}

export interface WarmHandoffRequest {
  readonly installation: string;
  readonly nativeId: string;
  readonly incarnation: string;
  readonly openSession: string | null;
  readonly lo: number;
  readonly hi: number;
  readonly operation: string;
  readonly deadline: number;
  readonly prompt: string;
}

export interface WarmHandoffResponse {
  readonly text: string;
  readonly entries?: readonly TranscriptEntry[];
  readonly completedAt?: number;
  readonly postHandoffHead?: number;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedReadTokens?: number;
    readonly cachedWriteTokens?: number;
  };
}

export interface HostSourcePortOptions {
  /** Shared in-memory set of session IDs and native refs started by Continuity's own observer. */
  readonly selfSessions?: Set<string>;
}

export interface SourcePort {
  listMetadata(opts: {
    readonly since?: number;
    readonly limit?: number;
    readonly cursor?: string;
    readonly managedOnly?: boolean;
    readonly runningOnly?: boolean;
  }): Promise<{
    readonly items: readonly ObservedSessionMetadata[];
    readonly nextCursor?: string;
    readonly unreadable?: readonly { readonly harness: string; readonly reason: string }[];
  }>;
  readRange(opts: {
    readonly installation: string;
    readonly nativeId: string;
    readonly incarnation?: string;
    readonly after: number;
    readonly through?: number;
  }): Promise<ReadRangeResult>;
  readRecordBytes(opts: {
    readonly installation: string;
    readonly nativeId: string;
    readonly incarnation: string;
    readonly recordId: string;
  }): Promise<ReadRecordBytesResult>;
  isolatedHandoff?(req: IsolatedHandoffRequest): Promise<IsolatedHandoffResponse>;
  warmHandoff?(req: WarmHandoffRequest): Promise<WarmHandoffResponse>;
}

export type ScopeResolution =
  | { readonly allowed: true; readonly scope: string; readonly accessRev: string; readonly modelAllowed?: boolean }
  | { readonly allowed: false; readonly reason: string };

export type ScopeResolver = (meta: ObservedSessionMetadata) => ScopeResolution;

/** Record Continuity's own observer session IDs and native refs so reconciliation skips them. */
export function registerSelfSession(
  selfSessions: Set<string> | undefined,
  info: { readonly session?: string | null; readonly ref?: string | null },
): void {
  if (selfSessions === undefined) return;
  if (info.session && info.session.trim().length > 0) {
    selfSessions.add(info.session.trim());
  }
  if (info.ref && info.ref.trim().length > 0) {
    const trimmed = info.ref.trim();
    selfSessions.add(trimmed);
    const spaceIdx = trimmed.indexOf(" ");
    if (spaceIdx > 0) {
      const inst = trimmed.slice(0, spaceIdx);
      const nat = trimmed.slice(spaceIdx + 1);
      selfSessions.add(`${inst}:${nat}`);
    }
  }
}

function isSelfSession(
  selfSessions: ReadonlySet<string> | undefined,
  info: { readonly managedId?: string | null; readonly installation: string; readonly nativeId: string; readonly ref?: string | null },
): boolean {
  if (selfSessions === undefined || selfSessions.size === 0) return false;
  if (info.managedId && selfSessions.has(info.managedId)) return true;
  if (info.ref && selfSessions.has(info.ref)) return true;
  if (selfSessions.has(`${info.installation}:${info.nativeId}`)) return true;
  if (selfSessions.has(`${info.installation} ${info.nativeId}`)) return true;
  return false;
}

function isAgyHarness(harness: string): boolean {
  return harness === "agy" || harness.startsWith("agy-") || harness.startsWith("agy:");
}

function isInternalAgySubagent(harness: string, origin: SourceOrigin, title: string | undefined, label: string): boolean {
  if (origin !== "external" || !isAgyHarness(harness)) return false;
  const trimmedTitle = title?.trim() ?? "";
  return trimmedTitle.length === 0 || RAW_SESSION_ID_LABEL_RE.test(trimmedTitle) || RAW_SESSION_ID_LABEL_RE.test(label.trim());
}

/**
 * Normalize a filesystem working directory path into a privacy-safe project slug.
 * Never exposes full home directory paths like `/Users/...` or `/home/...` in `scope`.
 */
export function normalizeScopeFromCwd(cwd: string | null | undefined, defaultScope = "default"): string {
  if (typeof cwd !== "string") return defaultScope;
  const normalized = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.length === 0 || normalized === "/" || normalized === "." || normalized === ".." || /^[A-Za-z]:$/.test(normalized)) {
    return defaultScope;
  }
  const lower = normalized.toLowerCase();
  if (
    /^(\/private)?\/tmp(\/|$)/.test(lower) ||
    /^\/var\/tmp(\/|$)/.test(lower) ||
    /^\/var\/folders(\/|$)/.test(lower) ||
    /^\/dev(\/|$)/.test(lower) ||
    /^\/(users|home)\/[^/]+$/.test(lower) ||
    lower === "/root"
  ) {
    return defaultScope;
  }
  const parts = normalized.split("/").filter((seg) => seg.length > 0 && seg !== "." && seg !== "..");
  const last = parts.at(-1);
  if (!last) return defaultScope;
  const slug = last
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  if (slug.length === 0 || slug === "." || slug === ".." || slug.toLowerCase() === "tmp") {
    return defaultScope;
  }
  return slug;
}

/**
 * Resolve Continuity scope strictly from a verified Git root identity (`rootId` / `rootLabel`),
 * NEVER deriving scope from a linked worktree basename such as `wt-...` (Section 3.5).
 */
export function resolveScopeFromVerifiedRoot(
  rootId: string | null | undefined,
  rootLabel?: string | null,
  defaultScope = "default",
): string {
  const candidate =
    typeof rootLabel === "string" && rootLabel.trim().length > 0 && !/^wt-[a-z0-9_-]+$/i.test(rootLabel.trim())
      ? rootLabel.trim()
      : typeof rootId === "string" && rootId.trim().length > 0
        ? rootId.trim()
        : "";
  if (candidate.length === 0) return defaultScope;
  const slug = candidate
    .replace(/[^A-Za-z0-9._:-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  if (slug.length === 0 || /^wt-[a-z0-9_-]+$/i.test(slug)) {
    return typeof rootId === "string" && rootId.trim().length > 0
      ? rootId.trim().slice(0, 120)
      : defaultScope;
  }
  return slug;
}

/** Default scope resolver maps canonical cwd (normalized to project slug) or scopeHint to a scope, enforcing exclude/private/incognito flags. */
export function defaultScopeResolver(defaultScope = "default"): ScopeResolver {
  return (meta) => {
    if (meta.excluded) return { allowed: false, reason: "excluded_by_policy" };
    if (meta.privateSession) return { allowed: false, reason: "private_session" };
    if (meta.incognito) return { allowed: false, reason: "incognito_session" };
    if (meta.scopeHint) {
      return { allowed: true, scope: meta.scopeHint, accessRev: meta.accessRev ?? "v1", modelAllowed: true };
    }
    if (typeof meta.cwd === "string") {
      return { allowed: true, scope: normalizeScopeFromCwd(meta.cwd, defaultScope), accessRev: meta.accessRev ?? "v1", modelAllowed: true };
    }
    if (meta.classification?.origin === "external") {
      return { allowed: false, reason: "unknown_external_scope" };
    }
    return { allowed: true, scope: defaultScope, accessRev: meta.accessRev ?? "v1", modelAllowed: true };
  };
}

/** Normalize raw harness/history records into stable transcript entries without parsing harness files directly. */
function mapHistoryRole(kind: string): Actor {
  if (kind === "user") return "owner";
  if (kind === "assistant" || kind === "thinking") return "assistant";
  if (kind === "tool-call" || kind === "tool-result") return "tool";
  if (kind === "compaction" || kind === "permission" || kind === "checklist") return "system";
  return "unknown";
}

/** Strip harness/system XML wrappers and extract inner `<USER_REQUEST>` content cleanly. */
export function cleanTranscriptText(rawText: string): string {
  if (typeof rawText !== "string" || rawText.length === 0) return "";
  let text = rawText;

  // Prefer explicit inner `<USER_REQUEST>...</USER_REQUEST>` content when present.
  const userMatches: string[] = [];
  USER_REQUEST_PAIRED_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = USER_REQUEST_PAIRED_RE.exec(text)) !== null) {
    const inner = m[1]!.trim();
    if (inner.length > 0) userMatches.push(inner);
  }
  if (userMatches.length > 0) {
    text = userMatches.join("\n\n");
  } else {
    const unclosed = USER_REQUEST_UNCLOSED_RE.exec(text);
    if (unclosed?.[1]) {
      text = unclosed[1];
    }
  }

  // Strip known harness/system wrapper blocks (paired and truncated unclosed).
  text = text.replace(PAIRED_WRAPPER_RE, " ");
  text = text.replace(UNCLOSED_WRAPPER_RE, " ");
  text = text.replace(/\n{3,}/g, "\n\n").trim();

  if (text.length === 0) return "";
  if (INTERRUPTED_BOILERPLATE_RE.test(text)) return "";
  return text;
}

function scrubHomePathPrefix(text: string): string {
  return text.replace(/\/(?:Users|home)\/[^/\s]+\//g, "~/");
}

function shortToolTarget(rawTarget: string): string {
  const cleaned = rawTarget.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return "";
  if (/^\s*[\[{<]/.test(cleaned)) return "";
  // Extract basename for filesystem paths (ignoring URLs and multi-word prose summaries).
  if (!/^https?:\/\//i.test(cleaned) && !cleaned.includes(" ") && (cleaned.includes("/") || cleaned.includes("\\"))) {
    const segs = cleaned.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
    const base = segs.at(-1);
    if (base) return base.slice(0, 80);
  }
  return scrubHomePathPrefix(cleaned).slice(0, 80);
}

function formatToolCallLine(rec: Record<string, unknown>): string {
  const name = typeof rec.name === "string" && rec.name.trim().length > 0 ? rec.name.trim() : "tool";
  const input = rec.input !== null && typeof rec.input === "object" && !Array.isArray(rec.input)
    ? (rec.input as Record<string, unknown>)
    : undefined;

  let target = "";
  if (input && typeof input.toolSummary === "string" && input.toolSummary.trim().length > 0) {
    target = scrubHomePathPrefix(input.toolSummary.replace(/\s+/g, " ").trim());
  } else if (typeof rec.target === "string" && rec.target.trim().length > 0) {
    target = shortToolTarget(rec.target);
  } else if (Array.isArray(rec.paths) && typeof rec.paths[0] === "string") {
    target = shortToolTarget(rec.paths[0]);
  } else if (input) {
    for (const key of ["Path", "path", "file_path", "filePath", "target", "query", "pattern", "url", "CommandLine", "command"]) {
      const val = input[key];
      if (typeof val === "string" && val.trim().length > 0) {
        target = shortToolTarget(val);
        if (target.length > 0) break;
      }
    }
  } else if (typeof rec.detail === "string" && rec.detail.trim().length > 0) {
    target = shortToolTarget(rec.detail);
  }

  const line = target.length > 0 ? `tool: ${name} ${target}` : `tool: ${name}`;
  return line.replace(/\s+/g, " ").trim().slice(0, 120);
}

function extractToolResultLine(rec: Record<string, unknown>): string {
  const pickShortLine = (raw: unknown): string => {
    if (typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (trimmed.length === 0) return "";
    if (/^\s*[\[{]/.test(trimmed) || /^\s*<[a-zA-Z_-]+[\s>]/.test(trimmed)) return "";
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^\s*[\[{]/.test(l) && !/^\s*<[a-zA-Z_-]+[\s>]/.test(l) && !/^\d+:\s/.test(l));
    if (lines.length === 0) return "";
    return scrubHomePathPrefix(lines[0]!.replace(/\s+/g, " ")).slice(0, 180);
  };

  if (typeof rec.error === "string" && rec.error.trim().length > 0) {
    return pickShortLine(rec.error) || scrubHomePathPrefix(rec.error.replace(/\s+/g, " ").trim()).slice(0, 180);
  }
  if (rec.ok === false) {
    const detail = pickShortLine(rec.detail) || pickShortLine(rec.output);
    if (detail.length > 0) return detail;
    const name = typeof rec.name === "string" && rec.name.trim().length > 0 ? rec.name.trim() : "tool";
    return `${name} failed`.slice(0, 180);
  }
  if (typeof rec.output === "string") {
    const trimmed = rec.output.trim();
    if (
      trimmed.length > 0 &&
      trimmed.length <= 400 &&
      !/^\s*[\[{]/.test(trimmed) &&
      !/^\s*<[a-zA-Z_-]+[\s>]/.test(trimmed) &&
      !trimmed.startsWith("Showing lines ")
    ) {
      const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const matchLine = lines.find((l) =>
        /(?:^|\b)(?:ARTIFACT\[|FACT\[|ERROR:|FAIL(?:ED)?|exit\s+code\s+[1-9]|\d+\s+pass\b|\d+\s+fail\b|passed\b)/i.test(l) &&
        !/^\s*[\[{<]/.test(l),
      );
      if (matchLine) return scrubHomePathPrefix(matchLine.replace(/\s+/g, " ")).slice(0, 180);
    }
  }
  return "";
}

/**
 * Cleanly extract readable text from a raw history/session record.
 * NEVER falls back to `JSON.stringify(rec)`.
 */
export function extractRecordText(rec: Record<string, unknown>): string {
  const kind = typeof rec.kind === "string" ? rec.kind : "unknown";
  if (kind === "user" || kind === "assistant") {
    const raw = typeof rec.text === "string" ? rec.text : typeof rec.summary === "string" ? rec.summary : "";
    return cleanTranscriptText(raw);
  }
  if (kind === "compaction") {
    const raw = typeof rec.summary === "string" ? rec.summary : typeof rec.text === "string" ? rec.text : "";
    return cleanTranscriptText(raw);
  }
  if (kind === "tool-call") {
    return formatToolCallLine(rec);
  }
  if (kind === "tool-result") {
    return extractToolResultLine(rec);
  }
  // Skip thinking, permission, nested, checklist, unknown, and any other metadata record.
  return "";
}

/**
 * Default public-port adapter reading sessions & history strictly through Niwa's public
 * `session.list/read` and `history.list/read` actions.
 */
export function createHostSourcePort(api: PluginApi, options: HostSourcePortOptions = {}): SourcePort {
  const cachedRecordBytes = new Map<string, Uint8Array>();
  const lastTailLocatorBySession = new Map<string, string>();
  const selfSessions = options.selfSessions;

  return {
    async listMetadata(opts) {
      const byKey = new Map<string, ObservedSessionMetadata>();
      const unreadable: Array<{ harness: string; reason: string }> = [];

      // 1. Read managed (and visible) sessions via public `session.list` when available.
      try {
        const res = await api.call(sessionList, {
          ...(opts.since === undefined ? {} : { since: opts.since }),
          ...(opts.limit === undefined ? {} : { limit: Math.min(opts.limit, 500) }),
          ...(opts.runningOnly ? { state: "running" as const } : {}),
          ...(opts.managedOnly ? { managedOnly: true } : {}),
          includeBelongings: true,
        });
        if (res.unreadable) unreadable.push(...res.unreadable);
        for (const s of res.sessions) {
          const spaceIdx = s.ref.indexOf(" ");
          const installation = spaceIdx > 0 ? s.ref.slice(0, spaceIdx) : s.ref;
          const nativeId = spaceIdx > 0 ? s.ref.slice(spaceIdx + 1) : s.ref;
          const key = `${installation}:${nativeId}`;
          const managedId = s.id ?? null;
          const updatedAt = s.lastActivityAt ?? s.startedAt ?? Date.now();
          const hasRun = typeof s.run === "string" && s.run.length > 0;
          const belongings = res.belongings?.filter(
            (b) => b.session === managedId || b.session === s.ref,
          );
          const attachedAgent = belongings?.find((b) => b.to.kind === "agent")?.to;
          const isManaged = managedId !== null;
          const origin: SourceOrigin = isManaged ? "managed" : "external";
          const label = (s.title ?? managedId ?? `${installation}:${nativeId}`).slice(0, 240);
          const isSelf = isSelfSession(selfSessions, { managedId, installation, nativeId, ref: s.ref });
          const agySubagent = !isSelf && isInternalAgySubagent(installation, origin, s.title, label);
          let messageTarget: string | null = null;
          let canMessage = false;
          let messageRev = 1;
          if (managedId !== null && s.state !== "ended" && api.actionMeta("session.message.target") !== undefined) {
            try {
              const target = await api.call(sessionMessageTarget, { session: managedId });
              messageTarget = target.source;
              canMessage = target.canMessage;
              messageRev = target.messageRev;
            } catch {
              // Target lookup is best-effort; fail closed to canMessage=false.
            }
          }
          byKey.set(key, {
            installation,
            nativeId,
            incarnation: "inc-1",
            managedId,
            harness: installation,
            provider: null,
            label,
            cwd: s.cwd ?? null,
            openSession: managedId ?? s.ref,
            messageTarget,
            canMessage,
            messageRev,
            running: s.state === "running",
            terminal: s.state === "ended",
            lastMeaningfulAt: updatedAt,
            lastRequestAt: null,
            cacheAnchorAt: null,
            clockQuality: "unknown",
            head: 1,
            prefixHash: null,
            classification: {
              origin,
              runRef: hasRun ? s.run : null,
              parentRef: null,
              delegated: agySubagent ? true : undefined,
              isolatedContext: s.context === "isolated" ? true : undefined,
              isContinuityInternal: isSelf ? true : undefined,
              attachedToAgent: attachedAgent && attachedAgent.kind === "agent" ? `agent:${attachedAgent.id}` : null,
              actorAuditTrusted: false,
            },
          });
        }
      } catch {
        // Sessions plugin may not be installed in minimal standalone setups.
      }

      // 2. Read disk transcripts via public `history.list` unless managedOnly/runningOnly.
      if (!opts.managedOnly && !opts.runningOnly) {
        try {
          const res = await api.call(historyList, {
            ...(opts.since === undefined ? {} : { since: opts.since }),
            ...(opts.limit === undefined ? {} : { limit: Math.min(opts.limit, 200) }),
          });
          if (res.unreadable) unreadable.push(...res.unreadable);
          for (const h of res.sessions) {
            const installation = h.session.harness;
            const nativeId = h.session.native;
            const key = `${installation}:${nativeId}`;
            const existing = byKey.get(key);
            const updatedAt = h.updatedAt ?? h.startedAt ?? Date.now();
            const isSelf = isSelfSession(selfSessions, {
              managedId: existing?.managedId ?? null,
              installation,
              nativeId,
              ref: `${installation} ${nativeId}`,
            });
            if (existing !== undefined) {
              const existingLabelIsRaw = !existing.label || existing.label === key || RAW_SESSION_ID_LABEL_RE.test(existing.label);
              const nextLabel = (
                existingLabelIsRaw && h.title && h.title.trim().length > 0
                  ? h.title.trim()
                  : (existing.label || h.title || key)
              ).slice(0, 240);
              const origin = existing.classification?.origin ?? "external";
              const agySubagent =
                !isSelf &&
                (origin === "external"
                  ? isInternalAgySubagent(installation, origin, h.title ?? (existingLabelIsRaw ? undefined : existing.label), nextLabel)
                  : existing.classification?.delegated === true);
              // Merge disk metadata into managed metadata on exact (installation, nativeId).
              byKey.set(key, {
                ...existing,
                label: nextLabel,
                cwd: existing.cwd ?? h.cwd ?? null,
                lastMeaningfulAt: Math.max(existing.lastMeaningfulAt, updatedAt),
                classification: {
                  ...existing.classification,
                  ...(isSelf ? { isContinuityInternal: true } : {}),
                  ...(origin === "external" ? { delegated: agySubagent ? true : undefined } : {}),
                },
              });
            } else {
              const label = (h.title && h.title.trim().length > 0 ? h.title.trim() : `${installation}:${nativeId}`).slice(0, 240);
              const agySubagent = !isSelf && isInternalAgySubagent(installation, "external", h.title, label);
              byKey.set(key, {
                installation,
                nativeId,
                incarnation: "inc-1",
                managedId: null,
                harness: installation,
                provider: null,
                label,
                cwd: h.cwd ?? null,
                openSession: `${installation} ${nativeId}`,
                messageTarget: null,
                canMessage: false,
                messageRev: 1,
                running: false,
                terminal: false,
                lastMeaningfulAt: updatedAt,
                lastRequestAt: null,
                cacheAnchorAt: null,
                clockQuality: "unknown",
                head: 1,
                prefixHash: null,
                classification: {
                  origin: "external",
                  delegated: agySubagent ? true : undefined,
                  isContinuityInternal: isSelf ? true : undefined,
                  actorAuditTrusted: false,
                },
              });
            }
          }
        } catch {
          // History plugin may not be installed in minimal standalone setups.
        }
      }

      const items = [...byKey.values()].sort(compareMetadataDesc);
      return { items, unreadable };
    },

    async readRange(opts) {
      let records: Array<Record<string, unknown>> | undefined;
      let hasEarlier = false;
      try {
        const res = await api.call(historyRead, {
          session: { harness: opts.installation, native: opts.nativeId },
          mode: "full",
          locators: "all",
          window: { limit: 150 },
        });
        records = (res.records ?? []) as Array<Record<string, unknown>>;
        hasEarlier = res.page?.hasEarlier === true;
      } catch {
        try {
          const res = await api.call(sessionRead, {
            session: { harness: opts.installation, native: opts.nativeId },
            mode: "full",
            locators: "all",
            window: { limit: 150 },
          });
          records = (res.records ?? []) as Array<Record<string, unknown>>;
          hasEarlier = res.page?.hasEarlier === true;
        } catch (err) {
          return {
            incarnation: opts.incarnation ?? "inc-1",
            through: opts.after,
            prefixHash: null,
            entries: [],
            accessRev: "v1",
            status: "unreadable",
            reason: err instanceof Error ? err.message : "read_failed",
          };
        }
      }

      const incarnation = opts.incarnation ?? "inc-1";
      const sessionKey = `${opts.installation}:${opts.nativeId}:${incarnation}`;
      const prevTailLocator = lastTailLocatorBySession.get(sessionKey);

      // For sliding tail windows on long transcripts, slice after the last covered locator on incremental reads.
      let sliceStart = 0;
      if (hasEarlier && opts.after > 0 && prevTailLocator !== undefined) {
        const foundIdx = records.findIndex((raw) => raw.locator === prevTailLocator);
        if (foundIdx >= 0) sliceStart = foundIdx + 1;
      }
      const lastRawLocator = [...records].reverse().find((r) => typeof r.locator === "string" && r.locator.length > 0)?.locator;
      if (typeof lastRawLocator === "string" && lastRawLocator.length > 0) {
        lastTailLocatorBySession.set(sessionKey, lastRawLocator);
      }

      const allNormalized: TranscriptEntry[] = [];
      let skipNextAssistantReply = false;
      let hasCleanConversation = false;
      const ordOffset = hasEarlier && opts.after > 0 ? opts.after : 0;

      for (let idx = sliceStart; idx < records.length; idx++) {
        const raw = records[idx]!;
        const kind = String(raw.kind ?? "unknown");
        // Skip Continuity's own warm-handoff prompt + immediate assistant response so it never pollutes capsules.
        if (kind === "user" && typeof raw.text === "string" && raw.text.includes(HANDOFF_PROMPT_MARKER)) {
          skipNextAssistantReply = true;
          continue;
        }
        if (skipNextAssistantReply && (kind === "assistant" || kind === "thinking")) {
          if (kind === "assistant") skipNextAssistantReply = false;
          continue;
        }
        if (kind === "user") skipNextAssistantReply = false;

        const text = extractRecordText(raw);
        if (text.length === 0) continue;

        const role = mapHistoryRole(kind);
        if (role === "owner" || role === "assistant") {
          hasCleanConversation = true;
        }
        const stableId = typeof raw.locator === "string" && raw.locator.length > 0 ? raw.locator : `ord-${idx}`;
        const ord = hasEarlier && opts.after > 0 ? ordOffset + (idx - sliceStart) : idx;
        const bytes = Buffer.from(text, "utf8");
        cachedRecordBytes.set(`${opts.installation}:${opts.nativeId}:${incarnation}:${stableId}`, bytes);

        allNormalized.push({
          stableId,
          ord,
          role,
          at: typeof raw.at === "number" ? raw.at : Date.now(),
          text,
          complete: raw.incomplete !== true,
        });
      }

      // If full tail had no clean user/assistant entries (e.g. long streak of tool calls), also read `mode: "brief"`.
      if (!hasCleanConversation) {
        let brief: {
          asked?: ReadonlyArray<{ text: string; source?: { locator: string }; locator?: string }>;
          answered?: ReadonlyArray<{ text: string; source?: { locator: string }; locator?: string }>;
        } | undefined;
        try {
          const briefRes = await api.call(historyRead, {
            session: { harness: opts.installation, native: opts.nativeId },
            mode: "brief",
            sources: true,
            budget: 4000,
          });
          if (briefRes.digest?.view.mode === "brief") brief = briefRes.digest.view.brief;
        } catch {
          try {
            const briefRes = await api.call(sessionRead, {
              session: { harness: opts.installation, native: opts.nativeId },
              mode: "brief",
              sources: true,
              budget: 4000,
            });
            if (briefRes.digest?.view.mode === "brief") brief = briefRes.digest.view.brief;
          } catch {
            // Brief fallback is best-effort.
          }
        }

        if (brief !== undefined) {
          let nextOrd = Math.max(
            opts.after,
            records.length,
            allNormalized.length > 0 ? allNormalized.at(-1)!.ord + 1 : 0,
          );
          const nowAt = Date.now();
          const appendBriefItems = (
            items: ReadonlyArray<{ text: string; source?: { locator: string }; locator?: string }> | undefined,
            role: Actor,
            prefix: string,
          ) => {
            if (!items) return;
            for (let i = 0; i < items.length; i++) {
              const item = items[i]!;
              if (item.text.includes(HANDOFF_PROMPT_MARKER)) continue;
              const cleaned = cleanTranscriptText(item.text);
              if (cleaned.length === 0) continue;
              const stableId = item.source?.locator ?? item.locator ?? `${prefix}-${i}`;
              const bytes = Buffer.from(cleaned, "utf8");
              cachedRecordBytes.set(`${opts.installation}:${opts.nativeId}:${incarnation}:${stableId}`, bytes);
              allNormalized.push({
                stableId,
                ord: nextOrd++,
                role,
                at: nowAt,
                text: cleaned,
                complete: true,
              });
            }
          };
          appendBriefItems(brief.asked, "owner", "brief-asked");
          appendBriefItems(brief.answered, "assistant", "brief-answered");
        }
      }

      const maxOrdPlusOne = allNormalized.length > 0 ? allNormalized.at(-1)!.ord + 1 : opts.after;
      // Avoid clipping a tail read to a placeholder `head = 1` (or `covered + 1`) from metadata listing.
      const effectiveThrough =
        opts.through !== undefined && opts.through > opts.after + 1
          ? Math.min(opts.through, maxOrdPlusOne)
          : maxOrdPlusOne;
      const entries = allNormalized.filter((e) => e.ord >= opts.after && e.ord < effectiveThrough);

      // Only compute prefixHash when reading from the true beginning of the transcript (`!hasEarlier`),
      // so sliding tail windows on long sessions never cause spurious `prefix_changed` supersedes.
      const prefixSeed = !hasEarlier
        ? allNormalized
            .slice(0, Math.min(3, allNormalized.length))
            .map((e) => `${e.stableId}:${sha256Hex(e.text)}`)
            .join("|")
        : "";
      const prefixHash = prefixSeed.length > 0 ? sha256Hex(prefixSeed) : null;

      return {
        incarnation,
        through: Math.max(opts.after, effectiveThrough),
        prefixHash,
        entries,
        accessRev: "v1",
        status: "available",
      };
    },

    async readRecordBytes(opts) {
      const key = `${opts.installation}:${opts.nativeId}:${opts.incarnation}:${opts.recordId}`;
      const cached = cachedRecordBytes.get(key);
      if (cached !== undefined) return { status: "available", bytes: cached };
      const refreshed = await this.readRange({
        installation: opts.installation,
        nativeId: opts.nativeId,
        incarnation: opts.incarnation,
        after: 0,
      });
      if (refreshed.status === "revoked") return { status: "revoked" };
      if (refreshed.status !== "available") return { status: "missing" };
      const after = cachedRecordBytes.get(key);
      return after !== undefined ? { status: "available", bytes: after } : { status: "missing" };
    },

    async warmHandoff(req) {
      if (api.actionMeta("session.resume") === undefined || api.actionMeta("session.turn-wait") === undefined) {
        throw new Error("session_resume_unavailable");
      }
      const targetSession = req.openSession ?? { harness: req.installation, native: req.nativeId };
      const resumed = await api.call(sessionResume, {
        session: targetSession,
        prompt: req.prompt,
      });
      if (!resumed.resumed) {
        throw new Error("warm_handoff_resume_declined");
      }
      const timeoutMs = Math.max(5_000, Math.min(60_000, req.deadline - Date.now()));
      const settled =
        resumed.result ??
        (resumed.handle !== undefined
          ? await api.call(sessionTurnWait, {
              session: resumed.handle.session,
              operation: resumed.handle.operation,
              ...(resumed.handle.turn === undefined ? {} : { turn: resumed.handle.turn }),
              timeoutMs,
            })
          : undefined);
      if (settled === undefined || settled.status !== "completed") {
        throw new Error(`warm_handoff_turn_${settled?.status ?? "no_handle"}`);
      }
      const text = typeof settled.value === "string" ? settled.value : JSON.stringify(settled.value);
      const completedAt = Date.now();
      return {
        text,
        completedAt,
        usage: {
          inputTokens: settled.usage?.input ?? Math.max(1, Math.ceil(req.prompt.length / 4)),
          outputTokens: settled.usage?.output ?? Math.max(1, Math.ceil(text.length / 4)),
          ...(settled.usage?.cachedRead === undefined ? {} : { cachedReadTokens: settled.usage.cachedRead }),
          ...(settled.usage?.cachedWrite === undefined ? {} : { cachedWriteTokens: settled.usage.cachedWrite }),
        },
      };
    },
  };
}

/** Stable ordering comparator so identical timestamps on page boundaries never drop sessions. */
export function compareMetadataDesc(a: ObservedSessionMetadata, b: ObservedSessionMetadata): number {
  if (a.lastMeaningfulAt !== b.lastMeaningfulAt) return b.lastMeaningfulAt - a.lastMeaningfulAt;
  if (a.installation !== b.installation) return a.installation < b.installation ? -1 : 1;
  return a.nativeId < b.nativeId ? -1 : a.nativeId > b.nativeId ? 1 : 0;
}

export type SourceRow = typeof continuitySourcesTable.$inferSelect;
export type SourceDetailRow = typeof continuitySourceDetailsTable.$inferSelect;

export function toSourceView(row: SourceRow, detail?: SourceDetailRow | null): Source {
  const reasons = (JSON.parse(row.reasonsJson) as string[]).slice(0, 64);
  return {
    id: row.id,
    label: (detail?.label ?? `${row.harness}:${row.nativeId}`).slice(0, 240),
    harness: row.harness,
    provider: row.provider,
    kind: row.kind as SourceKind,
    origin: row.origin as SourceOrigin,
    protected: row.protected !== 0,
    humanTouched: row.humanTouched !== 0,
    reasons,
    classRev: row.classRev,
    openSession: detail?.openSession ?? null,
    messageTarget: detail?.messageTarget ?? null,
    canMessage: (detail?.canMessage ?? 0) !== 0 && row.protected === 0 ? false : (detail?.canMessage ?? 0) !== 0,
    messageRev: row.messageRev,
    lastMeaningfulAt: row.lastMeaningful,
  };
}

/** Resolve a source reference (internal id or alias) strictly within `scope`. */
export function resolveSourceInScope(
  db: PluginDb,
  scope: string,
  ref: string,
): { row: SourceRow; detail: SourceDetailRow | undefined } | undefined {
  if (!db.open) return undefined;
  let row = db.client
    .select()
    .from(continuitySourcesTable)
    .where(and(eq(continuitySourcesTable.id, ref), eq(continuitySourcesTable.scope, scope)))
    .get();
  if (row === undefined) {
    const alias = db.client
      .select()
      .from(continuitySourceAliasesTable)
      .where(and(eq(continuitySourceAliasesTable.scope, scope), eq(continuitySourceAliasesTable.alias, ref)))
      .get();
    if (alias !== undefined) {
      row = db.client
        .select()
        .from(continuitySourcesTable)
        .where(and(eq(continuitySourcesTable.id, alias.sourceId), eq(continuitySourcesTable.scope, scope)))
        .get();
    }
  }
  if (row === undefined) return undefined;
  const detail = db.client
    .select()
    .from(continuitySourceDetailsTable)
    .where(eq(continuitySourceDetailsTable.sourceId, row.id))
    .get();
  return { row, detail };
}

/** Find a source across authorized scopes (verifying scope membership). */
export function resolveSourceAcrossScopes(
  db: PluginDb,
  allowedScopes: readonly string[],
  ref: string,
  requestedScope?: string,
): { row: SourceRow; detail: SourceDetailRow | undefined } {
  const scopes = requestedScope !== undefined ? [requestedScope] : allowedScopes;
  for (const scope of scopes) {
    const found = resolveSourceInScope(db, scope, ref);
    if (found !== undefined) return found;
  }
  throw fault("NOT_FOUND", `Source ${ref} not found`);
}

export interface UpsertSourceResult {
  readonly sourceId: string;
  readonly scope: string;
  readonly created: boolean;
  readonly rotatedIncarnation: boolean;
  readonly generationBumped: boolean;
  readonly becameProtected: boolean;
  readonly skipped: boolean;
  readonly skipReason?: string;
}

/**
 * Upsert observed session metadata by stable `(scope, installation, native_id, incarnation)`.
 *
 * - Merges managed and disk aliases onto the same source without heuristic cwd/title merging.
 * - Detects truncation / prefix-hash changes -> rotates to a new incarnation & marks old evidence changed.
 * - Pre-startup historical sessions receive `covered = head` (tail baseline) to prevent 22k LLM fanout.
 */
export function upsertSourceMetadata(
  tx: ContinuityTx,
  meta: ObservedSessionMetadata,
  opts: {
    readonly scopeResolver: ScopeResolver;
    readonly now: number;
    readonly startupAt: number;
    readonly isInitialScan?: boolean;
  },
): UpsertSourceResult {
  const resolvedScope = opts.scopeResolver(meta);
  if (!resolvedScope.allowed) {
    // Store minimal opaque exclusion marker for unknown external sessions without reading transcript.
    return {
      sourceId: `excluded:${sha256Hex(`${meta.installation}:${meta.nativeId}`).slice(0, 12)}`,
      scope: "@excluded",
      created: false,
      rotatedIncarnation: false,
      generationBumped: false,
      becameProtected: false,
      skipped: true,
      skipReason: resolvedScope.reason,
    };
  }

  const scope = resolvedScope.scope;
  const accessRev = resolvedScope.accessRev;
  const incomingIncarnation = meta.incarnation ?? "inc-1";

  // Check active source for (scope, installation, native_id).
  const activeExisting = tx
    .select()
    .from(continuitySourcesTable)
    .where(
      and(
        eq(continuitySourcesTable.scope, scope),
        eq(continuitySourcesTable.installation, meta.installation),
        eq(continuitySourcesTable.nativeId, meta.nativeId),
        eq(continuitySourcesTable.state, "active"),
      ),
    )
    .get();

  // Detect truncation, reused nativeId with different incarnation, or altered prefix hash.
  const truncatedOrChangedPrefix =
    activeExisting !== undefined &&
    (activeExisting.incarnation !== incomingIncarnation ||
      meta.head < activeExisting.covered ||
      (meta.prefixHash != null &&
        activeExisting.prefixHash !== null &&
        meta.prefixHash !== activeExisting.prefixHash));

  let rotatedIncarnation = false;
  let effectiveIncarnation = incomingIncarnation;

  if (truncatedOrChangedPrefix && activeExisting !== undefined) {
    rotatedIncarnation = true;
    effectiveIncarnation =
      incomingIncarnation !== activeExisting.incarnation
        ? incomingIncarnation
        : `${activeExisting.incarnation}#r${opts.now}-${makeId("inc").slice(4, 8)}`;

    // Mark old incarnation superseded and flag its dependent evidence for recheck.
    tx.update(continuitySourcesTable)
      .set({ state: "superseded" })
      .where(eq(continuitySourcesTable.id, activeExisting.id))
      .run();

    const oldEvidence = tx
      .select({ id: continuityEvidenceTable.id, status: continuityEvidenceTable.status })
      .from(continuityEvidenceTable)
      .where(eq(continuityEvidenceTable.sourceId, activeExisting.id))
      .all();

    const newStatus = meta.head < activeExisting.covered ? "missing" : "changed";
    for (const ev of oldEvidence) {
      if (ev.status === "available") {
        tx.update(continuityEvidenceTable)
          .set({ status: newStatus })
          .where(eq(continuityEvidenceTable.id, ev.id))
          .run();
        publishEvent(tx, {
          type: "continuity.evidence.changed",
          scope,
          entityId: ev.id,
          rev: 1,
          at: opts.now,
          data: { status: newStatus },
        });
      }
    }

    // Supersede live distill jobs on the old incarnation.
    tx.update(continuityDistillJobsTable)
      .set({ state: "superseded", reason: "incarnation_rotated", updatedAt: opts.now })
      .where(
        and(
          eq(continuityDistillJobsTable.sourceId, activeExisting.id),
          inArray(continuityDistillJobsTable.state, ["scheduled", "leased", "reading", "verifying"]),
        ),
      )
      .run();
  }

  // Look up exact (scope, installation, native_id, incarnation).
  const existing = tx
    .select()
    .from(continuitySourcesTable)
    .where(
      and(
        eq(continuitySourcesTable.scope, scope),
        eq(continuitySourcesTable.installation, meta.installation),
        eq(continuitySourcesTable.nativeId, meta.nativeId),
        eq(continuitySourcesTable.incarnation, effectiveIncarnation),
      ),
    )
    .get();

  // Merge classification metadata carefully: never downgrade managed to external on partial page.
  const mergedOrigin: SourceOrigin =
    meta.classification?.origin ??
    (meta.managedId ? "managed" : (existing?.origin as SourceOrigin | undefined) ?? "unknown");
  const effectiveOrigin: SourceOrigin =
    existing?.origin === "managed" && mergedOrigin === "external" ? "managed" : mergedOrigin;

  const classInput: SourceClassificationInput = {
    ...meta.classification,
    origin: effectiveOrigin,
    parentRef: meta.classification?.parentRef ?? existing?.parentId ?? null,
    runRef: meta.classification?.runRef ?? existing?.runId ?? null,
    agentRef: meta.classification?.agentRef ?? existing?.agentId ?? null,
  };
  const cls = classifySource(
    classInput,
    existing === undefined
      ? undefined
      : {
          kind: existing.kind as SourceKind,
          origin: existing.origin as SourceOrigin,
          protected: existing.protected !== 0,
          humanTouched: existing.humanTouched !== 0,
          classRev: existing.classRev,
        },
  );

  if (cls.skip) {
    return {
      sourceId: existing?.id ?? `skip:${meta.installation}:${meta.nativeId}`,
      scope,
      created: false,
      rotatedIncarnation: false,
      generationBumped: false,
      becameProtected: false,
      skipped: true,
      skipReason: "continuity_internal",
    };
  }

  const label = (meta.label ?? `${meta.harness}:${meta.nativeId}`).slice(0, 240);
  const clockQuality: ClockQuality = meta.clockQuality ?? (meta.cacheAnchorAt != null ? "observed" : meta.lastRequestAt != null ? "estimated" : "unknown");

  const registerAliases = (sourceId: string) => {
    const aliases = new Set<string>([
      `${meta.installation}:${meta.nativeId}`,
      `${meta.harness} ${meta.nativeId}`,
    ]);
    if (meta.managedId) aliases.add(meta.managedId);
    for (const alias of aliases) {
      tx.insert(continuitySourceAliasesTable)
        .values({ scope, alias, sourceId })
        .onConflictDoUpdate({
          target: [continuitySourceAliasesTable.scope, continuitySourceAliasesTable.alias],
          set: { sourceId },
        })
        .run();
    }
  };

  if (existing === undefined) {
    const sourceId = makeId("src");
    // Startup baseline rule (Section 3.1.1): historical inactive sessions before startup start with covered = head.
    const isHistoricalBaseline =
      opts.isInitialScan === true &&
      !meta.running &&
      meta.lastMeaningfulAt <= opts.startupAt &&
      !rotatedIncarnation;
    const head = Math.max(0, meta.head);
    const covered = isHistoricalBaseline ? head : 0;
    const generation = head > covered ? 1 : 0;

    tx.insert(continuitySourcesTable)
      .values({
        id: sourceId,
        scope,
        installation: meta.installation,
        nativeId: meta.nativeId,
        incarnation: effectiveIncarnation,
        origin: cls.origin,
        kind: cls.kind,
        protected: cls.protected ? 1 : 0,
        humanTouched: cls.humanTouched ? 1 : 0,
        classRev: cls.classRev,
        messageRev: meta.messageRev ?? 1,
        reasonsJson: JSON.stringify(cls.reasons),
        harness: meta.harness,
        provider: meta.provider ?? null,
        parentId: cls.parentId,
        runId: cls.runId,
        agentId: cls.agentId,
        lastMeaningful: meta.lastMeaningfulAt,
        lastRequest: meta.lastRequestAt ?? null,
        cacheAnchor: meta.cacheAnchorAt ?? null,
        clockQuality,
        generation,
        head,
        covered,
        prefixHash: meta.prefixHash ?? null,
        accessRev,
        state: "active",
      })
      .run();

    tx.insert(continuitySourceDetailsTable)
      .values({
        sourceId,
        label,
        cwd: meta.cwd ?? null,
        openSession: meta.openSession ?? null,
        messageTarget: meta.messageTarget ?? null,
        canMessage: meta.canMessage ? 1 : 0,
        lifetime: cls.lifetime,
        terminal: meta.terminal ? 1 : 0,
        running: meta.running ? 1 : 0,
        lastHandoffAt: null,
        handoffHead: null,
        updatedAt: opts.now,
      })
      .run();

    registerAliases(sourceId);

    // Avoid spamming 22k journal records for inactive pre-startup historical baseline sessions.
    if (!isHistoricalBaseline) {
      publishEvent(tx, {
        type: "continuity.source.changed",
        scope,
        entityId: sourceId,
        rev: cls.classRev,
        at: opts.now,
        data: { generation, kind: cls.kind, protected: cls.protected },
      });
    }

    return {
      sourceId,
      scope,
      created: true,
      rotatedIncarnation,
      generationBumped: generation > 0,
      becameProtected: cls.protected,
      skipped: false,
    };
  }

  // Update existing source incarnation.
  const existingDetail = tx
    .select()
    .from(continuitySourceDetailsTable)
    .where(eq(continuitySourceDetailsTable.sourceId, existing.id))
    .get();

  const lastHandoffAt = existingDetail?.lastHandoffAt ?? null;
  const handoffHead = existingDetail?.handoffHead ?? null;
  const isHandoffEcho =
    lastHandoffAt !== null &&
    (handoffHead === null || meta.head <= handoffHead) &&
    meta.lastMeaningfulAt <= lastHandoffAt + HANDOFF_ECHO_GRACE_MS;

  const baseHead = Math.max(existing.head, meta.head);
  const meaningfulAdvanced = !isHandoffEcho && (meta.lastMeaningfulAt > existing.lastMeaningful || meta.head > existing.head);
  // If live metadata (placeholder `head: 1`) reports newer meaningful activity beyond covered, bump head by 1.
  const head = meaningfulAdvanced && baseHead <= existing.covered ? existing.covered + 1 : baseHead;
  const covered = isHandoffEcho
    ? Math.min(head, Math.max(existing.covered, handoffHead !== null ? Math.min(head, handoffHead) : head))
    : existing.covered;
  const becameTerminal = meta.terminal === true;
  const terminalTransition = becameTerminal && (existingDetail?.terminal ?? 0) === 0;
  const generationBumped = meaningfulAdvanced || (!isHandoffEcho && terminalTransition && head > covered);
  const nextGeneration = generationBumped ? existing.generation + 1 : existing.generation;
  const becameProtected = existing.protected === 0 && cls.protected;
  const nextLastHandoffAt = meaningfulAdvanced ? null : lastHandoffAt;
  const nextHandoffHead = meaningfulAdvanced ? null : handoffHead;
  const nextRunning = meta.running !== undefined ? (meta.running ? 1 : 0) : (existingDetail?.running ?? 0);

  tx.update(continuitySourcesTable)
    .set({
      origin: cls.origin,
      kind: cls.kind,
      protected: cls.protected ? 1 : 0,
      humanTouched: cls.humanTouched ? 1 : 0,
      classRev: cls.classRev,
      messageRev: meta.messageRev ?? existing.messageRev,
      reasonsJson: JSON.stringify(cls.reasons),
      provider: meta.provider !== undefined ? meta.provider : existing.provider,
      parentId: cls.parentId ?? existing.parentId,
      runId: cls.runId ?? existing.runId,
      agentId: cls.agentId ?? existing.agentId,
      lastMeaningful: Math.max(existing.lastMeaningful, meta.lastMeaningfulAt),
      lastRequest: meta.lastRequestAt !== undefined ? meta.lastRequestAt : existing.lastRequest,
      cacheAnchor: meta.cacheAnchorAt !== undefined ? meta.cacheAnchorAt : existing.cacheAnchor,
      clockQuality: meta.clockQuality ?? existing.clockQuality,
      generation: nextGeneration,
      head,
      covered,
      prefixHash: meta.prefixHash ?? existing.prefixHash,
      accessRev,
    })
    .where(eq(continuitySourcesTable.id, existing.id))
    .run();

  tx.insert(continuitySourceDetailsTable)
    .values({
      sourceId: existing.id,
      label: existingDetail?.label ?? label,
      cwd: meta.cwd ?? existingDetail?.cwd ?? null,
      openSession: meta.openSession ?? existingDetail?.openSession ?? null,
      messageTarget: meta.messageTarget ?? existingDetail?.messageTarget ?? null,
      canMessage: meta.canMessage !== undefined ? (meta.canMessage ? 1 : 0) : (existingDetail?.canMessage ?? 0),
      lifetime: cls.lifetime ?? existingDetail?.lifetime ?? null,
      terminal: becameTerminal ? 1 : (existingDetail?.terminal ?? 0),
      running: nextRunning,
      lastHandoffAt: nextLastHandoffAt,
      handoffHead: nextHandoffHead,
      updatedAt: opts.now,
    })
    .onConflictDoUpdate({
      target: continuitySourceDetailsTable.sourceId,
      set: {
        label: meta.label ? label : (existingDetail?.label ?? label),
        cwd: meta.cwd ?? existingDetail?.cwd ?? null,
        openSession: meta.openSession ?? existingDetail?.openSession ?? null,
        messageTarget: meta.messageTarget ?? existingDetail?.messageTarget ?? null,
        canMessage: meta.canMessage !== undefined ? (meta.canMessage ? 1 : 0) : (existingDetail?.canMessage ?? 0),
        lifetime: cls.lifetime ?? existingDetail?.lifetime ?? null,
        terminal: becameTerminal ? 1 : (existingDetail?.terminal ?? 0),
        running: nextRunning,
        lastHandoffAt: nextLastHandoffAt,
        handoffHead: nextHandoffHead,
        updatedAt: opts.now,
      },
    })
    .run();

  registerAliases(existing.id);

  if (generationBumped || cls.classRev !== existing.classRev) {
    publishEvent(tx, {
      type: "continuity.source.changed",
      scope,
      entityId: existing.id,
      rev: cls.classRev,
      at: opts.now,
      data: { generation: nextGeneration, kind: cls.kind, protected: cls.protected },
    });
  }

  return {
    sourceId: existing.id,
    scope,
    created: false,
    rotatedIncarnation: false,
    generationBumped,
    becameProtected,
    skipped: false,
  };
}

/**
 * Immediately revoke access for a source: redact/purge derived points, FTS5 entries,
 * pending distill jobs, and mark dependent evidence & dream operations blocked/revoked.
 */
export function revokeSourceAccess(tx: ContinuityTx, scope: string, sourceId: string, now: number): void {
  const row = tx
    .select()
    .from(continuitySourcesTable)
    .where(and(eq(continuitySourcesTable.id, sourceId), eq(continuitySourcesTable.scope, scope)))
    .get();
  if (row === undefined) return;

  tx.update(continuitySourcesTable)
    .set({ state: "revoked", accessRev: `revoked:${now}` })
    .where(eq(continuitySourcesTable.id, sourceId))
    .run();

  // Cancel any pending distill jobs for this source.
  tx.update(continuityDistillJobsTable)
    .set({ state: "skipped", reason: "access_revoked", leaseUntil: null, updatedAt: now })
    .where(
      and(
        eq(continuityDistillJobsTable.sourceId, sourceId),
        inArray(continuityDistillJobsTable.state, ["scheduled", "leased", "reading", "verifying"]),
      ),
    )
    .run();

  // Revoke every evidence row linked to this source.
  const evRows = tx
    .select({ id: continuityEvidenceTable.id })
    .from(continuityEvidenceTable)
    .where(and(eq(continuityEvidenceTable.scope, scope), eq(continuityEvidenceTable.sourceId, sourceId)))
    .all();

  const evIds = evRows.map((e) => e.id);
  for (const evId of evIds) {
    tx.update(continuityEvidenceTable)
      .set({ status: "revoked" })
      .where(eq(continuityEvidenceTable.id, evId))
      .run();
    publishEvent(tx, {
      type: "continuity.evidence.changed",
      scope,
      entityId: evId,
      rev: 1,
      at: now,
      data: { status: "revoked" },
    });
  }

  // Withdraw derived capsules & points and purge FTS5 immediately.
  const capRows = tx
    .select({ id: continuityCapsulesTable.id })
    .from(continuityCapsulesTable)
    .where(eq(continuityCapsulesTable.sourceId, sourceId))
    .all();
  const capIds = capRows.map((c) => c.id);
  if (capIds.length > 0) {
    tx.update(continuityCapsulesTable)
      .set({ quality: "withdrawn" })
      .where(inArray(continuityCapsulesTable.id, capIds))
      .run();
    const pts = tx
      .select({ id: continuityPointsTable.id })
      .from(continuityPointsTable)
      .where(inArray(continuityPointsTable.capsuleId, capIds))
      .all();
    for (const pt of pts) {
      tx.update(continuityPointsTable)
        .set({ status: "withdrawn", body: "[revoked]", factJson: null })
        .where(eq(continuityPointsTable.id, pt.id))
        .run();
      tx.sqlite.query("DELETE FROM continuity_points_fts WHERE point_id = ?").run(pt.id);
    }
  }

  // Block any staged dream operations that rely on revoked evidence.
  if (evIds.length > 0) {
    const links = tx
      .select({ targetId: continuityEvidenceLinksTable.targetId })
      .from(continuityEvidenceLinksTable)
      .where(
        and(
          inArray(continuityEvidenceLinksTable.evidenceId, evIds),
          eq(continuityEvidenceLinksTable.targetKind, "op"),
        ),
      )
      .all();
    for (const link of links) {
      tx.update(continuityDreamOpsTable)
        .set({ state: "blocked", reason: "source_access_revoked" })
        .where(and(eq(continuityDreamOpsTable.id, link.targetId), eq(continuityDreamOpsTable.state, "staged")))
        .run();
    }
  }
}

export interface ReconcileResult {
  readonly scanned: number;
  readonly updatedSourceIds: string[];
  readonly unreadableCount: number;
  readonly lastScanAt: number;
}

/**
 * Bounded paginated source reconciliation with 10-minute overlap + all running sessions.
 * Never triggers full 22k LLM processing on startup.
 */
export async function reconcileSources(params: {
  readonly db: PluginDb;
  readonly port: SourcePort;
  readonly scopeResolver: ScopeResolver;
  readonly now: number;
  readonly startupAt: number;
  readonly isInitialScan?: boolean;
  readonly maxPages?: number;
  readonly pageSize?: number;
}): Promise<ReconcileResult> {
  if (!params.db.open) {
    return { scanned: 0, updatedSourceIds: [], unreadableCount: 0, lastScanAt: params.now };
  }

  const offsetRow = params.db.client
    .select()
    .from(continuityOffsetsTable)
    .where(and(eq(continuityOffsetsTable.scope, "@host"), eq(continuityOffsetsTable.consumer, "reconcile")))
    .get();
  const prevSyncAt = offsetRow === undefined ? 0 : ((JSON.parse(offsetRow.cursorJson) as { lastSyncAt?: number }).lastSyncAt ?? 0);
  const since = !params.isInitialScan && prevSyncAt > 0 ? Math.max(0, prevSyncAt - RECONCILE_OVERLAP_MS) : undefined;

  const collected = new Map<string, ObservedSessionMetadata>();
  const unreadableSet = new Set<string>();
  const pageSize = params.pageSize ?? 200;
  const maxPages = params.maxPages ?? 200;

  // Paginate recent/overlap sessions.
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await params.port.listMetadata({ since, limit: pageSize, cursor });
    for (const u of res.unreadable ?? []) unreadableSet.add(`${u.harness}:${u.reason}`);
    for (const item of res.items) {
      const k = `${item.installation}:${item.nativeId}:${item.incarnation ?? "inc-1"}`;
      const prev = collected.get(k);
      collected.set(k, prev ? mergeObserved(prev, item) : item);
    }
    if (!res.nextCursor || res.items.length === 0) break;
    cursor = res.nextCursor;
  }

  // Always include currently running sessions regardless of since window.
  const runningRes = await params.port.listMetadata({ runningOnly: true, limit: pageSize });
  for (const u of runningRes.unreadable ?? []) unreadableSet.add(`${u.harness}:${u.reason}`);
  for (const item of runningRes.items) {
    const k = `${item.installation}:${item.nativeId}:${item.incarnation ?? "inc-1"}`;
    const prev = collected.get(k);
    collected.set(k, prev ? mergeObserved(prev, item) : item);
  }

  const sorted = [...collected.values()].sort(compareMetadataDesc);
  const updatedSourceIds: string[] = [];

  // Process in bounded batches per transaction so 22k metadata stays fast and non-blocking.
  if (params.isInitialScan === true && sorted.length > 500) {
    // Fast prepared-statement bulk path for initial pre-startup historical baseline sessions.
    params.db.transaction((tx) => {
      const checkStmt = tx.sqlite.query<{ id: string }, [string, string, string]>(
        "SELECT id FROM continuity_sources WHERE scope = ? AND installation = ? AND native_id = ? AND state = 'active' LIMIT 1",
      );
      const insertSrc = tx.sqlite.query(
        `INSERT OR IGNORE INTO continuity_sources
          (id, scope, installation, native_id, incarnation, origin, kind, protected, human_touched, class_rev, message_rev,
           reasons_json, harness, provider, parent_id, run_id, agent_id, last_meaningful, last_request, cache_anchor,
           clock_quality, generation, head, covered, prefix_hash, access_rev, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
      );
      const insertDet = tx.sqlite.query(
        `INSERT OR IGNORE INTO continuity_source_details
          (source_id, label, cwd, open_session, message_target, can_message, lifetime, terminal, running, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertAlias = tx.sqlite.query(
        "INSERT OR REPLACE INTO continuity_source_aliases (scope, alias, source_id) VALUES (?, ?, ?)",
      );

      for (const meta of sorted) {
        const resolvedScope = params.scopeResolver(meta);
        if (!resolvedScope.allowed) continue;
        const scope = resolvedScope.scope;
        const isHistoricalBaseline = !meta.running && meta.lastMeaningfulAt <= params.startupAt;
        if (isHistoricalBaseline && checkStmt.get(scope, meta.installation, meta.nativeId) === null) {
          const cls = classifySource({
            ...meta.classification,
            origin: meta.classification?.origin ?? (meta.managedId ? "managed" : "unknown"),
          });
          if (cls.skip) continue;
          const sourceId = makeId("src");
          const inc = meta.incarnation ?? "inc-1";
          const head = Math.max(0, meta.head);
          const clockQuality: ClockQuality =
            meta.clockQuality ?? (meta.cacheAnchorAt != null ? "observed" : meta.lastRequestAt != null ? "estimated" : "unknown");
          insertSrc.run(
            sourceId,
            scope,
            meta.installation,
            meta.nativeId,
            inc,
            cls.origin,
            cls.kind,
            cls.protected ? 1 : 0,
            cls.humanTouched ? 1 : 0,
            cls.classRev,
            meta.messageRev ?? 1,
            JSON.stringify(cls.reasons),
            meta.harness,
            meta.provider ?? null,
            cls.parentId,
            cls.runId,
            cls.agentId,
            meta.lastMeaningfulAt,
            meta.lastRequestAt ?? null,
            meta.cacheAnchorAt ?? null,
            clockQuality,
            0,
            head,
            head,
            meta.prefixHash ?? null,
            resolvedScope.accessRev,
          );
          insertDet.run(
            sourceId,
            (meta.label ?? `${meta.harness}:${meta.nativeId}`).slice(0, 240),
            meta.cwd ?? null,
            meta.openSession ?? null,
            meta.messageTarget ?? null,
            meta.canMessage ? 1 : 0,
            cls.lifetime,
            meta.terminal ? 1 : 0,
            meta.running ? 1 : 0,
            params.now,
          );
          insertAlias.run(scope, `${meta.installation}:${meta.nativeId}`, sourceId);
          if (meta.managedId) insertAlias.run(scope, meta.managedId, sourceId);
          continue;
        }
        const res = upsertSourceMetadata(tx, meta, {
          scopeResolver: params.scopeResolver,
          now: params.now,
          startupAt: params.startupAt,
          isInitialScan: params.isInitialScan,
        });
        if (!res.skipped && (res.generationBumped || res.rotatedIncarnation || res.becameProtected)) {
          updatedSourceIds.push(res.sourceId);
        }
      }
    });
  } else {
    const BATCH = 500;
    for (let i = 0; i < sorted.length; i += BATCH) {
      const slice = sorted.slice(i, i + BATCH);
      params.db.transaction((tx) => {
        for (const meta of slice) {
          const res = upsertSourceMetadata(tx, meta, {
            scopeResolver: params.scopeResolver,
            now: params.now,
            startupAt: params.startupAt,
            isInitialScan: params.isInitialScan,
          });
          if (!res.skipped && (res.generationBumped || res.rotatedIncarnation || res.becameProtected)) {
            updatedSourceIds.push(res.sourceId);
          }
        }
      });
    }
  }

  params.db.transaction((tx) => {
    tx.insert(continuityOffsetsTable)
      .values({
        scope: "@host",
        consumer: "reconcile",
        cursorJson: JSON.stringify({ lastSyncAt: params.now, unreadable: unreadableSet.size }),
        seq: params.now,
      })
      .onConflictDoUpdate({
        target: [continuityOffsetsTable.scope, continuityOffsetsTable.consumer],
        set: {
          cursorJson: JSON.stringify({ lastSyncAt: params.now, unreadable: unreadableSet.size }),
          seq: params.now,
        },
      })
      .run();
  });

  return {
    scanned: sorted.length,
    updatedSourceIds,
    unreadableCount: unreadableSet.size,
    lastScanAt: params.now,
  };
}

function mergeObserved(a: ObservedSessionMetadata, b: ObservedSessionMetadata): ObservedSessionMetadata {
  const origin: SourceOrigin =
    a.classification?.origin === "managed" || b.classification?.origin === "managed"
      ? "managed"
      : b.classification?.origin ?? a.classification?.origin ?? "unknown";
  return {
    ...a,
    ...b,
    managedId: b.managedId ?? a.managedId ?? null,
    lastMeaningfulAt: Math.max(a.lastMeaningfulAt, b.lastMeaningfulAt),
    head: Math.max(a.head, b.head),
    running: Boolean(a.running || b.running),
    terminal: Boolean(a.terminal || b.terminal),
    classification: {
      ...a.classification,
      ...b.classification,
      origin,
      humanTouched: Boolean(a.classification?.humanTouched || b.classification?.humanTouched),
    },
  };
}

/** List sources in scope ordered by last_meaningful DESC, id ASC. */
export function listSourcesInScope(db: PluginDb, scope: string, limit = 100): SourceRow[] {
  if (!db.open) return [];
  return db.client
    .select()
    .from(continuitySourcesTable)
    .where(and(eq(continuitySourcesTable.scope, scope), eq(continuitySourcesTable.state, "active")))
    .orderBy(desc(continuitySourcesTable.lastMeaningful), asc(continuitySourcesTable.id))
    .limit(limit)
    .all();
}
