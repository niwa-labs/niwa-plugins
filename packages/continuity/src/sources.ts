/**
 * Zero-attach source capture, managed+disk identity merging, incarnation rotation,
 * bounded reconciliation with 10-minute overlap, and ACL revocation purge
 * (Specification Sections 3.1, 3.2, 11).
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { PluginApi, PluginDb } from "@niwa-labs/niwa/plugin";
import { actionName } from "@niwa-labs/niwa/core";
import { historyList, historyRead, historyReadRange } from "@niwa-labs/niwa/history/records";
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
  continuitySelfSessionsTable,
  continuitySourceAliasesTable,
  continuitySourceDetailsTable,
  continuitySourcesTable,
} from "./schema.ts";

export const RECONCILE_OVERLAP_MS = 10 * 60 * 1000;
export const HANDOFF_PROMPT_MARKER = "[CONTINUITY_HANDOFF]";
export const HANDOFF_ECHO_GRACE_MS = 5_000;
const MAX_LONG_ENTRY_RECOVERY_BYTES = 512 * 1024;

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
  /** True when only a bounded received prefix of a long entry is present (see `receivedBytes`/`totalBytes`). */
  readonly truncated?: boolean;
  readonly totalBytes?: number;
  readonly receivedBytes?: number;
  readonly toolCallId?: string;
  readonly toolResultFor?: string;
  readonly artifactRef?: string;
  readonly artifactState?: "available" | "passed" | "failed";
}

export interface ObservedSessionMetadata {
  readonly installation: string;
  readonly nativeId: string;
  /** Authoritative transcript incarnation (for example from `history.readRange`); omitted when unknown. */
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
  /** Total completed+in-flight normalized entry count (head cursor); omitted when the port cannot know it. */
  readonly head?: number;
  /** SHA-256 of the normalized prefix up to covered/initial entries for truncation detection. */
  readonly prefixHash?: string | null;
  /** Verified parent session ref from trusted session/history listing metadata. */
  readonly parentRef?: string | null;
  /** True when trusted listing metadata marks this session as a subagent. */
  readonly isSubagent?: boolean;
  /** Optional verified canonical git root identity for privacy-safe workstream scope. */
  readonly rootId?: string | null;
  readonly rootLabel?: string | null;
  readonly classification?: SourceClassificationInput;
  readonly capabilities?: {
    readonly isolatedHandoff?: boolean;
    readonly sendIfIdle?: boolean;
  };
}

export interface ReadRangeResult {
  readonly incarnation: string;
  /** Actual delivered coverage boundary (completed entries only). */
  readonly through: number;
  /** Authoritative total entry count when the transcript reader reports it. */
  readonly head?: number;
  /**
   * Digest of the transcript prefix at the returned `through` boundary. Callers must persist this only
   * when coverage advances to exactly `through` (pagination/incomplete entries keep the old digest).
   */
  readonly prefixHash: string | null;
  /**
   * Digest of the transcript prefix at the requested `after` ordinal. Compare this against the stored
   * covered-boundary digest at the same ordinal to detect real prefix replacement/truncation.
   */
  readonly afterDigest?: string | null;
  readonly entries: readonly TranscriptEntry[];
  readonly accessRev: string;
  readonly status: "available" | "missing" | "revoked" | "unreadable";
  readonly reason?: string;
  readonly incarnationChanged?: boolean;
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
  /** Injected host clock so metadata timestamps and deadlines never read wall time directly. */
  readonly now?: () => number;
}

/** Placeholder incarnations assigned before a real transcript fingerprint is known. */
export function isProvisionalIncarnation(incarnation: string | null | undefined): boolean {
  return incarnation === null || incarnation === undefined || incarnation === "inc-1" || incarnation.startsWith("inc-1#r");
}

function mapRangeRole(role: string): Actor {
  if (role === "user") return "owner";
  if (role === "assistant") return "assistant";
  if (role === "tool") return "tool";
  if (role === "system") return "system";
  return "unknown";
}

/** Normalize `history.readRange` canonical entry text into the readable transcript line Continuity stores. */
function normalizeRangeEntryText(kind: string, raw: string): string {
  if (kind === "user" || kind === "assistant" || kind === "compaction") {
    return cleanTranscriptText(raw);
  }
  if (kind === "tool-call") {
    const sep = raw.indexOf(": ");
    if (sep > 0) {
      const name = raw.slice(0, sep).trim();
      const rest = raw.slice(sep + 2).trim();
      try {
        const input = JSON.parse(rest) as unknown;
        if (input !== null && typeof input === "object" && !Array.isArray(input)) {
          return formatToolCallLine({ kind: "tool-call", name, input });
        }
      } catch {
        // Fall through to short detail line.
      }
      return formatToolCallLine({ kind: "tool-call", name, detail: rest });
    }
    return formatToolCallLine({ kind: "tool-call", name: "tool", detail: raw });
  }
  if (kind === "tool-result") {
    let rec: Record<string, unknown> = { kind: "tool-result", output: raw };
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        rec = { kind: "tool-result", ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Keep raw string output.
    }
    return extractToolResultLine(rec);
  }
  // Skip thinking, permission, checklist, nested, unknown and other metadata records.
  return "";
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

/** Exact, privacy-safe identity keys derived from an observer session registration (never prompts). */
export function selfSessionIdentities(info: {
  readonly session?: string | null;
  readonly ref?: string | null;
}): string[] {
  const keys = new Set<string>();
  if (info.session && info.session.trim().length > 0) keys.add(info.session.trim());
  if (info.ref && info.ref.trim().length > 0) {
    const trimmed = info.ref.trim();
    keys.add(trimmed);
    const spaceIdx = trimmed.indexOf(" ");
    if (spaceIdx > 0) keys.add(`${trimmed.slice(0, spaceIdx)}:${trimmed.slice(spaceIdx + 1)}`);
  }
  return [...keys];
}

/**
 * Persist exact Continuity observer session identities in the host database so a hard restart
 * (which resets the in-memory set while `session.list` still returns ended observer sessions)
 * never creates active sources for them. Stores identifiers only, no prompts or transcript text.
 */
export function persistSelfSession(
  db: PluginDb | undefined,
  info: { readonly session?: string | null; readonly ref?: string | null },
  now = 0,
): readonly string[] {
  const keys = selfSessionIdentities(info);
  if (keys.length === 0 || db === undefined || db.open === false) return [];
  const insertAll = (executor: Pick<PluginDb["client"], "insert">) => {
    for (const identity of keys) {
      executor
        .insert(continuitySelfSessionsTable)
        .values({ identity, createdAt: now })
        .onConflictDoNothing()
        .run();
    }
  };
  if (typeof db.transaction === "function") {
    db.transaction((tx) => {
      insertAll(tx);
    });
  } else {
    insertAll(db.client);
  }
  return keys;
}

/**
 * Hydrate the in-memory self-session set from durable identities (call before first reconcile).
 * When `target` is supplied, identities are added into that existing Set and it is returned.
 */
export function loadSelfSessions(
  db: PluginDb | undefined,
  target: Set<string> = new Set<string>(),
): Set<string> {
  if (db === undefined || db.open === false) return target;
  try {
    for (const row of db.client
      .select({ identity: continuitySelfSessionsTable.identity })
      .from(continuitySelfSessionsTable)
      .all()) {
      const identity = row.identity.trim();
      if (identity.length > 0) target.add(identity);
    }
  } catch {
    // Migrations not applied yet or database closed: fail closed to the provided in-memory set.
  }
  return target;
}

/** Register in memory and persist immediately (use when an observer session starts). */
export function rememberSelfSession(
  selfSessions: Set<string> | undefined,
  db: PluginDb | undefined,
  info: { readonly session?: string | null; readonly ref?: string | null },
  now = 0,
): void {
  registerSelfSession(selfSessions, info);
  persistSelfSession(db, info, now);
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
  // Never derive scope from a linked worktree directory name (e.g. `wt-a52391`).
  if (
    slug.length === 0 ||
    slug === "." ||
    slug === ".." ||
    slug.toLowerCase() === "tmp" ||
    /^wt-[a-z0-9_-]+$/i.test(slug)
  ) {
    return defaultScope;
  }
  return slug;
}

export interface VerifiedGitRoot {
  /** Privacy-safe stable root identity derived from the canonical repository path. */
  readonly rootId: string;
  /** Human-readable canonical repository directory name (never a linked worktree id). */
  readonly rootLabel: string;
}

/**
 * Resolve the canonical Git repository root for a working directory using only local filesystem
 * metadata (`.git` directory or worktree `gitdir:` + `commondir`), NEVER the linked worktree basename.
 * Returns `null` when the path is not inside a verifiable Git checkout.
 */
export function resolveCanonicalGitRoot(cwd: string | null | undefined): VerifiedGitRoot | null {
  if (typeof cwd !== "string") return null;
  const trimmed = cwd.trim();
  if (trimmed.length === 0) return null;

  let current: string;
  try {
    current = existsSync(trimmed) ? realpathSync(trimmed) : resolvePath(trimmed);
    if (existsSync(current) && !statSync(current).isDirectory()) {
      current = dirname(current);
    }
  } catch {
    return null;
  }

  const seen = new Set<string>();
  for (let depth = 0; depth < 64; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    const gitPath = join(current, ".git");
    if (existsSync(gitPath)) {
      let mainGitDir: string | null = null;
      try {
        const st = statSync(gitPath);
        if (st.isDirectory()) {
          mainGitDir = gitPath;
        } else if (st.isFile()) {
          const content = readFileSync(gitPath, "utf8");
          const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
          if (match !== null && match[1]!.length > 0) {
            const rawGitDir = match[1]!.trim();
            const gitDir = isAbsolute(rawGitDir) ? rawGitDir : resolvePath(current, rawGitDir);
            const commonFile = join(gitDir, "commondir");
            if (existsSync(commonFile)) {
              const common = readFileSync(commonFile, "utf8").trim();
              mainGitDir = common.length > 0 ? (isAbsolute(common) ? common : resolvePath(gitDir, common)) : gitDir;
            } else {
              mainGitDir = gitDir;
            }
          }
        }
      } catch {
        mainGitDir = null;
      }
      if (mainGitDir !== null) {
        const gitBase = basename(mainGitDir);
        const rootPath = gitBase === ".git" || mainGitDir.endsWith("/.git") ? dirname(mainGitDir) : mainGitDir;
        let canonical = rootPath;
        try {
          canonical = existsSync(rootPath) ? realpathSync(rootPath) : resolvePath(rootPath);
        } catch {
          canonical = resolvePath(rootPath);
        }
        const rawLabel = basename(canonical).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
        const rootLabel = rawLabel.length > 0 && !/^wt-[a-z0-9_-]+$/i.test(rawLabel) ? rawLabel.slice(0, 120) : "";
        return {
          rootId: `root-${sha256Hex(canonical).slice(0, 32)}`,
          rootLabel,
        };
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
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
    if (
      (typeof meta.rootId === "string" && meta.rootId.trim().length > 0) ||
      (typeof meta.rootLabel === "string" && meta.rootLabel.trim().length > 0)
    ) {
      return {
        allowed: true,
        scope: resolveScopeFromVerifiedRoot(meta.rootId, meta.rootLabel, defaultScope),
        accessRev: meta.accessRev ?? "v1",
        modelAllowed: true,
      };
    }
    if (typeof meta.cwd === "string") {
      const verifiedRoot = resolveCanonicalGitRoot(meta.cwd);
      if (verifiedRoot !== null) {
        return {
          allowed: true,
          scope: resolveScopeFromVerifiedRoot(verifiedRoot.rootId, verifiedRoot.rootLabel, defaultScope),
          accessRev: meta.accessRev ?? "v1",
          modelAllowed: true,
        };
      }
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
  const pendingHandoffReplySkip = new Set<string>();
  const selfSessions = options.selfSessions;
  const now = options.now ?? (() => Date.now());
  const maybeDb = (api as { readonly db?: PluginDb }).db;

  /** Read the stored active source incarnation/head so reconciliation never fabricates `inc-1`/`head=1`. */
  const readStoredState = (
    installation: string,
    nativeId: string,
  ): { readonly incarnation: string; readonly head: number; readonly prefixHash: string | null } | undefined => {
    if (maybeDb === undefined || maybeDb.open !== true) return undefined;
    try {
      const row = maybeDb.client
        .select({
          incarnation: continuitySourcesTable.incarnation,
          head: continuitySourcesTable.head,
          prefixHash: continuitySourcesTable.prefixHash,
        })
        .from(continuitySourcesTable)
        .where(
          and(
            eq(continuitySourcesTable.installation, installation),
            eq(continuitySourcesTable.nativeId, nativeId),
            eq(continuitySourcesTable.state, "active"),
          ),
        )
        .orderBy(desc(continuitySourcesTable.lastMeaningful), asc(continuitySourcesTable.id))
        .get();
      return row;
    } catch {
      return undefined;
    }
  };

  type RootFields = { readonly rootId: string; readonly rootLabel: string } | Record<string, never>;
  const rootFields = async (
    cwd: string | null | undefined,
    cache: Map<string, RootFields>,
  ): Promise<RootFields> => {
    const cacheKey = cwd ?? "";
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;
    let fields: RootFields = {};
    const trimmed = cwd?.trim() ?? "";
    if (trimmed.length > 0 && api.actionMeta("git.root.match") !== undefined) {
      try {
        const matched = (await (
          api.call as unknown as (target: unknown, input: unknown) => Promise<unknown>
        )(actionName("git.root.match"), { cwd: trimmed })) as
          | { readonly root?: { readonly id?: unknown; readonly name?: unknown } | null }
          | undefined;
        const root = matched?.root;
        if (typeof root?.id === "string" && root.id.length > 0 && typeof root?.name === "string" && root.name.length > 0) {
          fields = { rootId: root.id, rootLabel: root.name };
        }
      } catch {
        // Git plugin unavailable or cwd not registered: fall back to canonical checkout verification.
      }
    }
    if (fields.rootId === undefined) {
      const verifiedRoot = resolveCanonicalGitRoot(cwd);
      if (verifiedRoot !== null) fields = { rootId: verifiedRoot.rootId, rootLabel: verifiedRoot.rootLabel };
    }
    cache.set(cacheKey, fields);
    return fields;
  };

  /**
   * Read a bounded ordinal range through public `history.readRange` (0.10.7):
   * returns the real transcript incarnation fingerprint, authoritative head (`totalEntries`),
   * completeness metadata, and paginated entries without reading the whole transcript.
   */
  const readViaHistoryRange = async (opts: {
    readonly installation: string;
    readonly nativeId: string;
    readonly incarnation?: string;
    readonly after: number;
    readonly through?: number;
  }): Promise<ReadRangeResult | undefined> => {
    const ref = { harness: opts.installation, native: opts.nativeId };
    const provisionalIncarnation =
      opts.incarnation === undefined || isProvisionalIncarnation(opts.incarnation);
    // A `through` of at most `after + 1` on a provisional/unknown incarnation is the one-entry probe:
    // read the open complete prefix so the authoritative head and all entries are discovered at once.
    const isEntryProbe =
      provisionalIncarnation && opts.through !== undefined && opts.through <= opts.after + 1;
    const requestedThrough =
      opts.through !== undefined && !isEntryProbe && opts.through >= opts.after ? opts.through : undefined;
    const expectedIncarnation =
      opts.incarnation !== undefined && !isProvisionalIncarnation(opts.incarnation)
        ? opts.incarnation.replace(/#r.*$/, "")
        : undefined;
    const callPage = async (cursor?: string) =>
      api.call(historyReadRange, {
        ref,
        ...(expectedIncarnation === undefined ? {} : { incarnation: expectedIncarnation }),
        after: opts.after,
        ...(requestedThrough === undefined ? {} : { through: requestedThrough }),
        ...(cursor === undefined ? {} : { cursor }),
        limit: 200,
        maxBytes: 32_768,
      });

    const first = await callPage();
    let incarnation = first.incarnation;
    let head = first.totalEntries;
    let snapshotThrough = first.through;
    let incarnationChanged = first.incarnationChanged === true;
    let reason = first.reason;
    let afterDigest: string | null = typeof first.afterDigest === "string" ? first.afterDigest : null;
    let prefixDigest: string | null = typeof first.prefixDigest === "string" ? first.prefixDigest : null;
    const rawEntries: Array<(typeof first.entries)[number]> = [...first.entries];
    let cursor = first.nextCursor;
    let pages = 1;
    while (cursor !== undefined && pages < 4 && rawEntries.length < 400) {
      const next = await callPage(cursor);
      rawEntries.push(...next.entries);
      head = Math.max(head, next.totalEntries);
      snapshotThrough = Math.min(snapshotThrough, next.through);
      incarnationChanged = incarnationChanged || next.incarnationChanged === true;
      reason = reason ?? next.reason;
      if (next.incarnation !== incarnation) incarnationChanged = true;
      incarnation = next.incarnation;
      if (typeof next.prefixDigest === "string") prefixDigest = next.prefixDigest;
      cursor = next.nextCursor;
      pages += 1;
    }

    if (
      incarnation === "unavailable" ||
      (first.quality === "limited" &&
        head === 0 &&
        rawEntries.length === 0 &&
        reason !== undefined &&
        !incarnationChanged)
    ) {
      // A failed read must never be adopted as an incarnation or head.
      const fallbackIncarnation =
        expectedIncarnation ?? (opts.incarnation !== undefined && opts.incarnation !== "unavailable" ? opts.incarnation : "inc-1");
      return {
        incarnation: fallbackIncarnation,
        through: opts.after,
        prefixHash: null,
        entries: [],
        accessRev: "v1",
        status: "unreadable",
        reason: reason ?? "source_unavailable",
      };
    }

    const normalized: TranscriptEntry[] = [];
    const skippedOrdinals = new Set<number>();
    const recoverySessionKey = `${opts.installation}:${opts.nativeId}:${incarnation}`;
    let skipNextAssistantReply = pendingHandoffReplySkip.has(recoverySessionKey);
    let recoveryIncarnationChanged = false;
    let recoveryEntryChanged = false;
    const recoverLongEntryText = async (
      entry: (typeof rawEntries)[number],
    ): Promise<{ readonly text: string; readonly truncated: boolean; readonly totalBytes: number } | undefined> => {
      if (entry.truncated !== true || entry.complete === false || typeof entry.ord !== "number") return undefined;
      const partial = typeof entry.text === "string" ? entry.text : "";
      const totalBytes =
        typeof entry.totalBytes === "number" && entry.totalBytes > 0
          ? entry.totalBytes
          : Buffer.byteLength(partial, "utf8");
      const originalStableId = typeof entry.stableId === "string" ? entry.stableId : undefined;
      const originalDigest = typeof entry.digest === "string" ? entry.digest : undefined;
      const maxAttempts = Math.floor(MAX_LONG_ENTRY_RECOVERY_BYTES / 32_768) + 2;
      // Validate identity/digest of every slice and retry the whole entry once on mutation instead of
      // accepting mixed content from a concurrently rewritten transcript.
      for (let recoveryAttempt = 0; recoveryAttempt < 2; recoveryAttempt++) {
        const chunks: string[] = [];
        let startByte = 0;
        let collectedBytes = 0;
        let mutated = false;
        let aborted = false;
        for (let attempts = 0; attempts < maxAttempts && startByte < totalBytes; attempts++) {
          const sliceRes = await api
            .call(historyReadRange, {
              ref,
              ...(expectedIncarnation === undefined ? {} : { incarnation: expectedIncarnation }),
              after: entry.ord,
              entryOrd: entry.ord,
              startByte,
              limit: 1,
              maxBytes: 32_768,
            })
            .catch(() => undefined);
          if (sliceRes === undefined) {
            aborted = true;
            break;
          }
          if (sliceRes.incarnation !== incarnation || sliceRes.incarnationChanged === true) {
            recoveryIncarnationChanged = true;
            return undefined;
          }
          const sliced = sliceRes.entries[0];
          if (sliced === undefined || typeof sliced.text !== "string") {
            aborted = true;
            break;
          }
          const identityMismatch =
            (originalStableId !== undefined && sliced.stableId !== originalStableId) ||
            (originalDigest !== undefined &&
              typeof sliced.digest === "string" &&
              sliced.digest !== originalDigest) ||
            (typeof sliced.slice?.digest === "string" && sliced.slice.digest !== sha256Hex(sliced.text));
          if (identityMismatch) {
            mutated = true;
            break;
          }
          const endByte =
            typeof sliced.slice?.endByte === "number"
              ? sliced.slice.endByte
              : startByte + Buffer.byteLength(sliced.text, "utf8");
          if (endByte <= startByte) {
            aborted = true;
            break;
          }
          const chunkBytes = Buffer.byteLength(sliced.text, "utf8");
          if (chunks.length > 0 && collectedBytes + chunkBytes > MAX_LONG_ENTRY_RECOVERY_BYTES) {
            return { text: chunks.join(""), truncated: true, totalBytes };
          }
          chunks.push(sliced.text);
          collectedBytes += chunkBytes;
          startByte = endByte;
          if (collectedBytes > MAX_LONG_ENTRY_RECOVERY_BYTES) {
            return { text: chunks.join(""), truncated: true, totalBytes };
          }
        }
        if (mutated) continue;
        if (!aborted && startByte >= totalBytes) {
          const full = chunks.join("");
          if (originalDigest !== undefined && sha256Hex(full) !== originalDigest) continue;
          return { text: full, truncated: false, totalBytes };
        }
        return { text: chunks.length > 0 ? chunks.join("") : partial, truncated: true, totalBytes };
      }
      recoveryEntryChanged = true;
      return undefined;
    };
    for (const entry of rawEntries) {
      const kind = String(entry.kind ?? "unknown");
      let rawText = typeof entry.text === "string" ? entry.text : "";
      let recoveredTruncated = false;
      let recoveredTotalBytes: number | undefined;
      if (entry.truncated === true && entry.complete !== false && typeof entry.ord === "number") {
        try {
          const recovered = await recoverLongEntryText(entry);
          if (recovered !== undefined) {
            rawText = recovered.text;
            recoveredTruncated = recovered.truncated;
            recoveredTotalBytes = recovered.totalBytes;
          } else {
            recoveredTruncated = true;
            recoveredTotalBytes =
              typeof entry.totalBytes === "number" ? entry.totalBytes : Buffer.byteLength(rawText, "utf8");
          }
        } catch {
          // Bounded fallback: keep the verified partial prefix as a limited entry so coverage progresses.
          recoveredTruncated = true;
          recoveredTotalBytes =
            typeof entry.totalBytes === "number" ? entry.totalBytes : Buffer.byteLength(rawText, "utf8");
        }
      }
      // Skip Continuity's own warm-handoff prompt + immediate assistant response so it never pollutes capsules.
      if (kind === "user" && rawText.includes(HANDOFF_PROMPT_MARKER)) {
        if (typeof entry.ord === "number") skippedOrdinals.add(entry.ord);
        skipNextAssistantReply = true;
        pendingHandoffReplySkip.add(recoverySessionKey);
        continue;
      }
      if (skipNextAssistantReply && (kind === "assistant" || kind === "thinking")) {
        if (typeof entry.ord === "number") skippedOrdinals.add(entry.ord);
        if (kind === "assistant") {
          skipNextAssistantReply = false;
          pendingHandoffReplySkip.delete(recoverySessionKey);
        }
        continue;
      }
      if (kind === "user") {
        skipNextAssistantReply = false;
        pendingHandoffReplySkip.delete(recoverySessionKey);
      }

      const text = normalizeRangeEntryText(kind, rawText);
      const stableId =
        typeof entry.stableId === "string" && entry.stableId.length > 0
          ? entry.stableId
          : typeof entry.locator === "string" && entry.locator.length > 0
            ? entry.locator
            : `ord-${entry.ord}`;
      const role = mapRangeRole(String(entry.role ?? "unknown"));
      const at = typeof entry.at === "number" ? entry.at : now();
      if (text.length > 0) {
        cachedRecordBytes.set(
          `${opts.installation}:${opts.nativeId}:${incarnation}:${stableId}`,
          Buffer.from(text, "utf8"),
        );
      }
      normalized.push({
        stableId,
        ord: entry.ord,
        role,
        at,
        text,
        complete: entry.complete !== false,
        ...(recoveredTruncated
          ? {
              truncated: true,
              totalBytes: recoveredTotalBytes,
              receivedBytes: Buffer.byteLength(text, "utf8"),
            }
          : {}),
      });
    }

    if (recoveryIncarnationChanged || recoveryEntryChanged) {
      const fallbackIncarnation =
        expectedIncarnation ??
        (opts.incarnation !== undefined && opts.incarnation !== "unavailable" ? opts.incarnation : "inc-1");
      return {
        incarnation: fallbackIncarnation,
        through: opts.after,
        prefixHash: null,
        entries: [],
        accessRev: "v1",
        status: "unreadable",
        reason: recoveryIncarnationChanged
          ? "incarnation_changed_during_recovery"
          : "entry_changed_during_recovery",
      };
    }

    const upper = requestedThrough ?? snapshotThrough;
    const byOrd = new Map<number, TranscriptEntry>();
    for (const e of normalized) byOrd.set(e.ord, e);
    // Delivered coverage boundary: contiguous completed entries starting at `after`.
    let coveredThrough = Math.min(upper, opts.after);
    while (coveredThrough < upper) {
      if (skippedOrdinals.has(coveredThrough)) {
        coveredThrough += 1;
        continue;
      }
      const nextEntry = byOrd.get(coveredThrough);
      if (nextEntry === undefined || !nextEntry.complete) break;
      coveredThrough += 1;
    }
    const entries = normalized.filter((e) => e.ord >= opts.after && e.ord < coveredThrough);
    // Prefix digest at the actual covered boundary (never at a growing `through` when coverage stops early).
    let prefixHash: string | null = null;
    if (coveredThrough === snapshotThrough) {
      prefixHash = prefixDigest;
    } else if (coveredThrough === opts.after && afterDigest !== null) {
      prefixHash = afterDigest;
    } else if (coveredThrough === 0) {
      prefixHash = sha256Hex("");
    } else {
      // Pagination stopped early or an incomplete/truncated entry sits before `snapshotThrough`:
      // ask the transcript reader for the exact digest at the covered boundary.
      try {
        const boundary = (await api.call(historyReadRange, {
          ref,
          ...(expectedIncarnation === undefined ? {} : { incarnation: expectedIncarnation }),
          after: coveredThrough,
          through: coveredThrough,
          limit: 1,
          maxBytes: 32_768,
        })) as { readonly incarnation?: string; readonly prefixDigest?: string; readonly afterDigest?: string };
        if (boundary.incarnation !== undefined && boundary.incarnation !== incarnation) incarnationChanged = true;
        if (boundary.incarnation !== "unavailable") {
          prefixHash =
            typeof boundary.prefixDigest === "string"
              ? boundary.prefixDigest
              : typeof boundary.afterDigest === "string"
                ? boundary.afterDigest
                : null;
        }
      } catch {
        prefixHash = null;
      }
    }
    return {
      incarnation,
      through: coveredThrough,
      head: Math.max(head, coveredThrough),
      prefixHash,
      afterDigest,
      entries,
      accessRev: "v1",
      status: "available",
      ...(reason === undefined ? {} : { reason }),
      ...(incarnationChanged ? { incarnationChanged: true } : {}),
    };
  };

  return {
    async listMetadata(opts) {
      const byKey = new Map<string, ObservedSessionMetadata>();
      const unreadable: Array<{ harness: string; reason: string }> = [];
      const rootCache = new Map<string, RootFields>();

      // 1. Read managed (and visible) sessions via public `session.list` when available.
      try {
        const res = await api.call(sessionList, {
          ...(opts.since === undefined ? {} : { since: opts.since }),
          ...(opts.limit === undefined ? {} : { limit: Math.min(opts.limit, 500) }),
          ...(opts.runningOnly ? { state: "running" as const } : {}),
          // `session.list` defaults to managedOnly=true; reconciliation must also see external sessions.
          managedOnly: opts.managedOnly === true,
          includeBelongings: true,
        });
        if (res.unreadable) unreadable.push(...res.unreadable);
        for (const s of res.sessions) {
          const spaceIdx = s.ref.indexOf(" ");
          const installation = spaceIdx > 0 ? s.ref.slice(0, spaceIdx) : s.ref;
          const nativeId = spaceIdx > 0 ? s.ref.slice(spaceIdx + 1) : s.ref;
          const key = `${installation}:${nativeId}`;
          const managedId = s.id ?? null;
          const updatedAt = s.lastActivityAt ?? s.startedAt ?? 0;
          const hasRun = typeof s.run === "string" && s.run.length > 0;
          const belongings = res.belongings?.filter(
            (b) => b.session === managedId || b.session === s.ref,
          );
          const attachedAgent = belongings?.find((b) => b.to.kind === "agent")?.to;
          const ownerBelonging = belongings?.some((b) => b.to.kind === "owner") === true;
          const isManaged = managedId !== null;
          const origin: SourceOrigin = isManaged ? "managed" : "external";
          const label = (s.title ?? managedId ?? `${installation}:${nativeId}`).slice(0, 240);
          const isSelf = isSelfSession(selfSessions, { managedId, installation, nativeId, ref: s.ref });
          const agySubagent = !isSelf && isInternalAgySubagent(installation, origin, s.title, label);
          const stored = readStoredState(installation, nativeId);
          const root = await rootFields(s.cwd ?? null, rootCache);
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
            ...(stored === undefined ? {} : { incarnation: stored.incarnation }),
            managedId,
            harness: installation,
            provider: null,
            label,
            cwd: s.cwd ?? null,
            ...root,
            openSession: managedId ?? s.ref,
            messageTarget,
            canMessage,
            messageRev,
            running: s.state === "running",
            terminal: s.state === "ended",
            lastMeaningfulAt: updatedAt,
            lastRequestAt: updatedAt > 0 ? updatedAt : null,
            cacheAnchorAt: null,
            clockQuality: updatedAt > 0 ? "observed" : "unknown",
            ...(stored === undefined ? {} : { head: stored.head }),
            prefixHash: stored?.prefixHash ?? null,
            parentRef: s.parent ?? null,
            isSubagent: s.isSubagent === true ? true : undefined,
            classification: {
              origin,
              runRef: hasRun ? s.run : null,
              parentRef: s.parent ?? null,
              isSubagent: s.isSubagent === true ? true : undefined,
              delegated: agySubagent ? true : undefined,
              interactiveOwnerLaunch: isManaged && ownerBelonging && !hasRun && s.parent === undefined && s.isSubagent !== true && s.context !== "isolated" ? true : undefined,
              isolatedContext: s.context === "isolated" ? true : undefined,
              isContinuityInternal: isSelf ? true : undefined,
              attachedToAgent: attachedAgent && attachedAgent.kind === "agent" ? `agent:${attachedAgent.id}` : null,
              // Managed launch metadata comes from the host's trusted session registry.
              actorAuditTrusted: isManaged,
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
            const updatedAt = h.updatedAt ?? h.startedAt ?? 0;
            const stored = readStoredState(installation, nativeId);
            const root = await rootFields(h.cwd ?? existing?.cwd ?? null, rootCache);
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
              const parentRef = existing.classification?.parentRef ?? h.parent ?? null;
              const isSubagent = existing.classification?.isSubagent === true || h.isSubagent === true ? true : undefined;
              // Merge disk metadata into managed metadata on exact (installation, nativeId).
              byKey.set(key, {
                ...existing,
                label: nextLabel,
                cwd: existing.cwd ?? h.cwd ?? null,
                ...(Object.keys(root).length > 0 ? root : {}),
                // Disk `updatedAt` (often file mtime) NEVER resets idle or invents activity for a managed session.
                lastMeaningfulAt:
                  origin === "managed" ? existing.lastMeaningfulAt : Math.max(existing.lastMeaningfulAt, updatedAt),
                ...(existing.head === undefined && stored !== undefined ? { head: stored.head } : {}),
                ...(existing.incarnation === undefined && stored !== undefined ? { incarnation: stored.incarnation } : {}),
                prefixHash: existing.prefixHash ?? stored?.prefixHash ?? null,
                parentRef,
                isSubagent,
                classification: {
                  ...existing.classification,
                  parentRef,
                  ...(isSubagent ? { isSubagent } : {}),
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
                ...(stored === undefined ? {} : { incarnation: stored.incarnation }),
                managedId: null,
                harness: installation,
                provider: null,
                label,
                cwd: h.cwd ?? null,
                ...root,
                openSession: `${installation} ${nativeId}`,
                messageTarget: null,
                canMessage: false,
                messageRev: 1,
                running: false,
                terminal: false,
                lastMeaningfulAt: updatedAt,
                lastRequestAt: null,
                cacheAnchorAt: null,
                clockQuality: updatedAt > 0 ? "estimated" : "unknown",
                ...(stored === undefined ? {} : { head: stored.head }),
                prefixHash: stored?.prefixHash ?? null,
                parentRef: h.parent ?? null,
                isSubagent: h.isSubagent === true ? true : undefined,
                classification: {
                  origin: "external",
                  parentRef: h.parent ?? null,
                  isSubagent: h.isSubagent === true ? true : undefined,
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
      if (api.actionMeta("history.readRange") !== undefined) {
        try {
          const ranged = await readViaHistoryRange(opts);
          if (ranged !== undefined) return ranged;
        } catch {
          // Fall back to the legacy digest/window reader on older hosts.
        }
      }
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
          at: typeof raw.at === "number" ? raw.at : now(),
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
          const nowAt = now();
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

      // Equal-boundary rolling prefix digests for the legacy reader: `afterDigest` covers exactly
      // `opts.after` entries and `prefixHash` exactly the delivered boundary, so normal appends never
      // change the digest at the previously covered ordinal (1 -> 2 -> 3 entries stays stable).
      const digestOrdered = [...allNormalized].sort((a, b) => a.ord - b.ord);
      const boundaryDigest = (boundary: number): string => {
        const included = digestOrdered.filter((e) => e.ord < boundary);
        if (included.length === 0) return sha256Hex("");
        return sha256Hex(
          included
            .map((e) => JSON.stringify([e.ord, e.stableId, e.role, sha256Hex(e.text), e.complete]))
            .join("\n"),
        );
      };
      const boundaryThrough = Math.max(opts.after, effectiveThrough);
      const deliveredAny = digestOrdered.some((e) => e.ord >= opts.after && e.ord < boundaryThrough);
      const prefixHash = !hasEarlier && deliveredAny ? boundaryDigest(boundaryThrough) : null;
      const afterDigest = !hasEarlier ? boundaryDigest(opts.after) : undefined;

      return {
        incarnation,
        through: boundaryThrough,
        ...(hasEarlier ? {} : { head: Math.max(maxOrdPlusOne, records.length) }),
        prefixHash,
        ...(afterDigest === undefined ? {} : { afterDigest }),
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
      const timeoutMs = Math.max(5_000, Math.min(60_000, req.deadline - now()));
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
      const completedAt = now();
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
  // Only an explicitly reported incarnation is authoritative; listing metadata omits it when unknown.
  const incomingIncarnation = meta.incarnation;
  const incomingHead = meta.head;

  // Check the active source for (scope, installation, native_id).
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

  const identityRows = tx
    .select()
    .from(continuitySourcesTable)
    .where(
      and(
        eq(continuitySourcesTable.scope, scope),
        eq(continuitySourcesTable.installation, meta.installation),
        eq(continuitySourcesTable.nativeId, meta.nativeId),
      ),
    )
    .all();
  const revokedRow = identityRows.find((row) => row.state === "revoked");
  if (activeExisting === undefined && revokedRow !== undefined) {
    // Access was revoked for this session: fail closed and never re-create an active source.
    return {
      sourceId: revokedRow.id,
      scope,
      created: false,
      rotatedIncarnation: false,
      generationBumped: false,
      becameProtected: false,
      skipped: true,
      skipReason: "access_revoked",
    };
  }

  // Detect truncation only from authoritative signals: an explicit incarnation change,
  // an altered prefix hash, or an explicitly reported smaller head (never a fabricated placeholder).
  const explicitIncarnationMismatch =
    activeExisting !== undefined &&
    incomingIncarnation !== undefined &&
    incomingIncarnation !== activeExisting.incarnation;
  const prefixHashChanged =
    activeExisting !== undefined &&
    meta.prefixHash != null &&
    activeExisting.prefixHash !== null &&
    meta.prefixHash !== activeExisting.prefixHash;
  const headShrank =
    activeExisting !== undefined && incomingHead !== undefined && incomingHead < activeExisting.covered;
  const truncatedOrChangedPrefix =
    activeExisting !== undefined && (explicitIncarnationMismatch || prefixHashChanged || headShrank);

  // Stale metadata for an old superseded/revoked incarnation must never rotate the active source back
  // (and must never collide with the old unique identity row).
  if (explicitIncarnationMismatch && incomingIncarnation !== undefined && activeExisting !== undefined) {
    const staleIncarnationRow = identityRows.find(
      (row) => row.incarnation === incomingIncarnation && row.state !== "active",
    );
    if (staleIncarnationRow !== undefined) {
      return {
        sourceId: activeExisting.id,
        scope,
        created: false,
        rotatedIncarnation: false,
        generationBumped: false,
        becameProtected: false,
        skipped: true,
        skipReason: "stale_incarnation",
      };
    }
  }

  let rotatedIncarnation = false;
  let effectiveIncarnation = incomingIncarnation ?? activeExisting?.incarnation ?? "inc-1";

  if (truncatedOrChangedPrefix && activeExisting !== undefined) {
    rotatedIncarnation = true;
    const candidate =
      incomingIncarnation !== undefined && incomingIncarnation !== activeExisting.incarnation
        ? incomingIncarnation
        : `${activeExisting.incarnation}#r${opts.now}-${makeId("inc").slice(4, 8)}`;
    effectiveIncarnation = candidate;
    let attempts = 0;
    while (identityRows.some((row) => row.incarnation === effectiveIncarnation)) {
      attempts += 1;
      effectiveIncarnation = `${candidate}#r${opts.now}-${makeId("inc").slice(4, 8)}-${attempts}`;
      if (attempts > 8) break;
    }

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

    const newStatus = headShrank ? "missing" : "changed";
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
        eq(continuitySourcesTable.state, "active"),
      ),
    )
    .get();

  // Never resurrect or overwrite a superseded/revoked historical incarnation row.
  const inactiveConflict =
    existing === undefined
      ? identityRows.find((row) => row.incarnation === effectiveIncarnation && row.state !== "active")
      : undefined;
  if (inactiveConflict !== undefined && activeExisting === undefined) {
    return {
      sourceId: inactiveConflict.id,
      scope,
      created: false,
      rotatedIncarnation: false,
      generationBumped: false,
      becameProtected: false,
      skipped: true,
      skipReason: inactiveConflict.state === "revoked" ? "access_revoked" : "inactive_incarnation",
    };
  }

  // Merge classification metadata carefully: never downgrade managed to external on partial page.
  const mergedOrigin: SourceOrigin =
    meta.classification?.origin ??
    (meta.managedId ? "managed" : (existing?.origin as SourceOrigin | undefined) ?? "unknown");
  const effectiveOrigin: SourceOrigin =
    existing?.origin === "managed" && mergedOrigin === "external" ? "managed" : mergedOrigin;

  const classInput: SourceClassificationInput = {
    ...meta.classification,
    origin: effectiveOrigin,
    parentRef:
      meta.classification?.parentRef ??
      meta.parentRef ??
      existing?.parentId ??
      activeExisting?.parentId ??
      null,
    isSubagent: meta.classification?.isSubagent ?? meta.isSubagent,
    runRef: meta.classification?.runRef ?? existing?.runId ?? activeExisting?.runId ?? null,
    agentRef: meta.classification?.agentRef ?? existing?.agentId ?? activeExisting?.agentId ?? null,
  };
  const previousRow = existing ?? activeExisting;
  const cls = classifySource(
    classInput,
    previousRow === undefined
      ? undefined
      : {
          kind: previousRow.kind as SourceKind,
          origin: previousRow.origin as SourceOrigin,
          protected: previousRow.protected !== 0,
          humanTouched: previousRow.humanTouched !== 0,
          classRev: previousRow.classRev,
        },
  );

  if (cls.skip) {
    return {
      sourceId: existing?.id ?? activeExisting?.id ?? `skip:${meta.installation}:${meta.nativeId}`,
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
    // When listing metadata cannot know the real entry count, start with a one-entry probe head;
    // `history.readRange` reports the authoritative `totalEntries` on the first read.
    const head = incomingHead !== undefined ? Math.max(0, incomingHead) : 1;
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
  const incomingHandoffHead = incomingHead ?? existing.head;
  const isHandoffEcho =
    lastHandoffAt !== null &&
    (handoffHead === null || incomingHandoffHead <= handoffHead) &&
    meta.lastMeaningfulAt <= lastHandoffAt + HANDOFF_ECHO_GRACE_MS;

  const baseHead = Math.max(existing.head, incomingHead ?? 0);
  const headAdvanced = incomingHead !== undefined && incomingHead > existing.head;
  const meaningfulAdvanced = !isHandoffEcho && (meta.lastMeaningfulAt > existing.lastMeaningful || headAdvanced);
  // New activity with an unknown real entry count: probe one entry; `history.readRange` reports the real head.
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

export interface ApplyReadObservationResult {
  readonly outcome: "inactive" | "unchanged" | "adopted" | "rotated";
  /** Active source id after applying (the new row id when rotated). */
  readonly sourceId: string;
  readonly incarnation: string;
  readonly prefixHash: string | null;
  readonly head: number;
  /** New active source row id when `outcome === "rotated"`. */
  readonly rotatedSourceId?: string;
}

/** Whether a stored source incarnation corresponds to the transcript fingerprint reported by a read. */
export function matchesReadIncarnation(stored: string | null | undefined, read: string): boolean {
  if (stored === null || stored === undefined) return false;
  return stored === read || stored.startsWith(`${read}#r`);
}

/**
 * Apply an authoritative transcript read observation (`history.readRange`) to an active source:
 * - a provisional incarnation (`inc-1` / `inc-1#r...`) adopts the real fingerprint in place;
 * - an established incarnation or prefix-hash mismatch rotates to a fresh active row and flags old
 *   evidence/jobs for recheck (never overwriting the established incarnation);
 * - `head` is only raised (never lowered) and `covered` is never advanced here.
 */
export function applyReadObservation(
  tx: ContinuityTx,
  params: {
    readonly sourceId: string;
    readonly readIncarnation: string;
    readonly head?: number;
    /**
     * Digest of the transcript prefix at the requested `after` ordinal (normally `source.covered`).
     * Only this digest is compared with the stored covered-boundary digest; omit/null when unknown.
     */
    readonly afterDigest?: string | null;
    /** Digest at the newly delivered boundary, returned to the caller for guarded persistence. */
    readonly prefixHash?: string | null;
    readonly now: number;
  },
): ApplyReadObservationResult {
  const source = tx
    .select()
    .from(continuitySourcesTable)
    .where(eq(continuitySourcesTable.id, params.sourceId))
    .get();
  if (source === undefined || source.state !== "active") {
    return {
      outcome: "inactive",
      sourceId: params.sourceId,
      incarnation: source?.incarnation ?? params.readIncarnation,
      prefixHash: source?.prefixHash ?? null,
      head: source?.head ?? 0,
    };
  }
  const readInc = params.readIncarnation;
  if (readInc.length === 0 || readInc === "unavailable") {
    return {
      outcome: "unchanged",
      sourceId: source.id,
      incarnation: source.incarnation,
      prefixHash: source.prefixHash,
      head: source.head,
    };
  }
  const shrinkBelowCovered = params.head !== undefined && params.head < source.covered;
  const nextHead =
    params.head !== undefined
      ? shrinkBelowCovered
        ? source.head
        : Math.max(params.head, source.covered)
      : source.head;
  // Compare only at the same ordinal: `afterDigest` is the prefix digest at `source.covered`.
  const digestChanged =
    params.afterDigest != null && source.prefixHash !== null && params.afterDigest !== source.prefixHash;
  const incarnationMatches = matchesReadIncarnation(source.incarnation, readInc);

  if (incarnationMatches && !digestChanged && !shrinkBelowCovered) {
    if (nextHead !== source.head) {
      tx.update(continuitySourcesTable)
        .set({ head: nextHead })
        .where(eq(continuitySourcesTable.id, source.id))
        .run();
    }
    return {
      outcome: "unchanged",
      sourceId: source.id,
      incarnation: source.incarnation,
      prefixHash: params.prefixHash ?? source.prefixHash,
      head: nextHead,
    };
  }

  // Same incarnation but the covered prefix digest changed at the same ordinal (in-place rewrite,
  // legacy digest upgrade, or truncated prefix): reset coverage on the same row once instead of
  // creating a suffixed/colliding incarnation that would rotate on every subsequent read.
  if (incarnationMatches && (digestChanged || shrinkBelowCovered)) {
    const resetHead = Math.max(1, params.head ?? source.head);
    let resetIncarnation = source.incarnation;
    if (isProvisionalIncarnation(source.incarnation)) {
      const conflict = tx
        .select({ id: continuitySourcesTable.id })
        .from(continuitySourcesTable)
        .where(
          and(
            eq(continuitySourcesTable.scope, source.scope),
            eq(continuitySourcesTable.installation, source.installation),
            eq(continuitySourcesTable.nativeId, source.nativeId),
            eq(continuitySourcesTable.incarnation, readInc),
          ),
        )
        .get();
      if (conflict === undefined || conflict.id === source.id) resetIncarnation = readInc;
    }
    tx.update(continuitySourcesTable)
      .set({
        incarnation: resetIncarnation,
        head: resetHead,
        covered: 0,
        prefixHash: null,
        generation: source.generation + 1,
      })
      .where(eq(continuitySourcesTable.id, source.id))
      .run();
    const resetEvidence = tx
      .select({ id: continuityEvidenceTable.id, status: continuityEvidenceTable.status })
      .from(continuityEvidenceTable)
      .where(eq(continuityEvidenceTable.sourceId, source.id))
      .all();
    for (const ev of resetEvidence) {
      if (ev.status === "available") {
        tx.update(continuityEvidenceTable)
          .set({ status: "changed" })
          .where(eq(continuityEvidenceTable.id, ev.id))
          .run();
        publishEvent(tx, {
          type: "continuity.evidence.changed",
          scope: source.scope,
          entityId: ev.id,
          rev: 1,
          at: params.now,
          data: { status: "changed" },
        });
      }
    }
    tx.update(continuityDistillJobsTable)
      .set({ state: "superseded", reason: "prefix_changed", updatedAt: params.now })
      .where(
        and(
          eq(continuityDistillJobsTable.sourceId, source.id),
          inArray(continuityDistillJobsTable.state, ["scheduled", "leased", "reading", "verifying"]),
        ),
      )
      .run();
    publishEvent(tx, {
      type: "continuity.source.changed",
      scope: source.scope,
      entityId: source.id,
      rev: source.classRev,
      at: params.now,
      data: { generation: source.generation + 1, kind: source.kind as SourceKind, protected: source.protected !== 0 },
    });
    return {
      outcome: "rotated",
      sourceId: source.id,
      rotatedSourceId: source.id,
      incarnation: resetIncarnation,
      prefixHash: null,
      head: resetHead,
    };
  }

  if (isProvisionalIncarnation(source.incarnation) && !digestChanged && !shrinkBelowCovered) {
    const conflict = tx
      .select({ id: continuitySourcesTable.id })
      .from(continuitySourcesTable)
      .where(
        and(
          eq(continuitySourcesTable.scope, source.scope),
          eq(continuitySourcesTable.installation, source.installation),
          eq(continuitySourcesTable.nativeId, source.nativeId),
          eq(continuitySourcesTable.incarnation, readInc),
        ),
      )
      .get();
    if (conflict === undefined || conflict.id === source.id) {
      tx.update(continuitySourcesTable)
        .set({ incarnation: readInc, head: nextHead })
        .where(eq(continuitySourcesTable.id, source.id))
        .run();
      return {
        outcome: "adopted",
        sourceId: source.id,
        incarnation: readInc,
        prefixHash: params.prefixHash ?? source.prefixHash,
        head: nextHead,
      };
    }
  }

  // Established mismatch (or unique identity collision): rotate to a fresh active incarnation row.
  const existingRows = tx
    .select({ incarnation: continuitySourcesTable.incarnation })
    .from(continuitySourcesTable)
    .where(
      and(
        eq(continuitySourcesTable.scope, source.scope),
        eq(continuitySourcesTable.installation, source.installation),
        eq(continuitySourcesTable.nativeId, source.nativeId),
      ),
    )
    .all();
  const taken = new Set(existingRows.map((r) => r.incarnation));
  let effectiveIncarnation = incarnationMatches ? source.incarnation : readInc;
  if (taken.has(effectiveIncarnation)) {
    let attempts = 0;
    do {
      attempts += 1;
      effectiveIncarnation = `${readInc}#r${params.now}-${makeId("inc").slice(4, 8)}${attempts > 1 ? `-${attempts}` : ""}`;
    } while (taken.has(effectiveIncarnation) && attempts < 8);
  }

  tx.update(continuitySourcesTable)
    .set({ state: "superseded" })
    .where(eq(continuitySourcesTable.id, source.id))
    .run();

  const oldEvidence = tx
    .select({ id: continuityEvidenceTable.id, status: continuityEvidenceTable.status })
    .from(continuityEvidenceTable)
    .where(eq(continuityEvidenceTable.sourceId, source.id))
    .all();
  for (const ev of oldEvidence) {
    if (ev.status === "available") {
      tx.update(continuityEvidenceTable)
        .set({ status: "changed" })
        .where(eq(continuityEvidenceTable.id, ev.id))
        .run();
      publishEvent(tx, {
        type: "continuity.evidence.changed",
        scope: source.scope,
        entityId: ev.id,
        rev: 1,
        at: params.now,
        data: { status: "changed" },
      });
    }
  }

  tx.update(continuityDistillJobsTable)
    .set({ state: "superseded", reason: "incarnation_rotated", updatedAt: params.now })
    .where(
      and(
        eq(continuityDistillJobsTable.sourceId, source.id),
        inArray(continuityDistillJobsTable.state, ["scheduled", "leased", "reading", "verifying"]),
      ),
    )
    .run();

  const newSourceId = makeId("src");
  const newHead = Math.max(1, params.head ?? 1);
  // Never carry a legacy/stale digest onto the fresh incarnation; the next read from zero seeds it.
  const newPrefixHash: string | null = null;
  tx.insert(continuitySourcesTable)
    .values({
      id: newSourceId,
      scope: source.scope,
      installation: source.installation,
      nativeId: source.nativeId,
      incarnation: effectiveIncarnation,
      origin: source.origin,
      kind: source.kind,
      protected: source.protected,
      humanTouched: source.humanTouched,
      classRev: source.classRev,
      messageRev: source.messageRev,
      reasonsJson: source.reasonsJson,
      harness: source.harness,
      provider: source.provider,
      parentId: source.parentId,
      runId: source.runId,
      agentId: source.agentId,
      lastMeaningful: source.lastMeaningful,
      lastRequest: source.lastRequest,
      cacheAnchor: source.cacheAnchor,
      clockQuality: source.clockQuality,
      generation: 1,
      head: newHead,
      covered: 0,
      prefixHash: newPrefixHash,
      accessRev: source.accessRev,
      state: "active",
    })
    .run();

  const oldDetail = tx
    .select()
    .from(continuitySourceDetailsTable)
    .where(eq(continuitySourceDetailsTable.sourceId, source.id))
    .get();
  if (oldDetail !== undefined) {
    tx.insert(continuitySourceDetailsTable)
      .values({
        sourceId: newSourceId,
        label: oldDetail.label,
        cwd: oldDetail.cwd,
        openSession: oldDetail.openSession,
        messageTarget: oldDetail.messageTarget,
        canMessage: oldDetail.canMessage,
        lifetime: oldDetail.lifetime,
        terminal: oldDetail.terminal,
        running: oldDetail.running,
        lastHandoffAt: null,
        handoffHead: null,
        updatedAt: params.now,
      })
      .run();
  }

  // Re-point every scope alias of the superseded row to the fresh active incarnation.
  tx.update(continuitySourceAliasesTable)
    .set({ sourceId: newSourceId })
    .where(
      and(
        eq(continuitySourceAliasesTable.scope, source.scope),
        eq(continuitySourceAliasesTable.sourceId, source.id),
      ),
    )
    .run();

  publishEvent(tx, {
    type: "continuity.source.changed",
    scope: source.scope,
    entityId: newSourceId,
    rev: source.classRev,
    at: params.now,
    data: { generation: 1, kind: source.kind as SourceKind, protected: source.protected !== 0 },
  });

  return {
    outcome: "rotated",
    sourceId: newSourceId,
    rotatedSourceId: newSourceId,
    incarnation: effectiveIncarnation,
    prefixHash: newPrefixHash,
    head: newHead,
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
      const k = `${item.installation}:${item.nativeId}`;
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
    const k = `${item.installation}:${item.nativeId}`;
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
            parentRef: meta.classification?.parentRef ?? meta.parentRef ?? null,
            isSubagent: meta.classification?.isSubagent ?? meta.isSubagent,
          });
          if (cls.skip) continue;
          const sourceId = makeId("src");
          const inc = meta.incarnation ?? "inc-1";
          const head = meta.head !== undefined ? Math.max(0, meta.head) : 1;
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
  const head = a.head !== undefined || b.head !== undefined ? Math.max(a.head ?? 0, b.head ?? 0) : undefined;
  const clockRank = (q: ClockQuality | undefined): number =>
    q === "observed" ? 3 : q === "estimated" ? 2 : q === "unknown" ? 1 : 0;
  const clockQuality =
    clockRank(b.clockQuality) >= clockRank(a.clockQuality) ? (b.clockQuality ?? a.clockQuality) : a.clockQuality;
  const parentRef = b.parentRef ?? b.classification?.parentRef ?? a.parentRef ?? a.classification?.parentRef ?? null;
  const isSubagent =
    a.isSubagent === true || b.isSubagent === true || a.classification?.isSubagent === true || b.classification?.isSubagent === true
      ? true
      : undefined;
  const actorAuditTrusted =
    a.classification?.actorAuditTrusted === true || b.classification?.actorAuditTrusted === true
      ? true
      : (b.classification?.actorAuditTrusted ?? a.classification?.actorAuditTrusted ?? false);
  return {
    ...a,
    ...b,
    managedId: b.managedId ?? a.managedId ?? null,
    incarnation: b.incarnation ?? a.incarnation,
    ...(head === undefined ? {} : { head }),
    prefixHash: b.prefixHash ?? a.prefixHash ?? null,
    parentRef,
    isSubagent,
    rootId: b.rootId ?? a.rootId ?? null,
    rootLabel: b.rootLabel ?? a.rootLabel ?? null,
    clockQuality,
    lastRequestAt: b.lastRequestAt ?? a.lastRequestAt ?? null,
    cacheAnchorAt: b.cacheAnchorAt ?? a.cacheAnchorAt ?? null,
    lastMeaningfulAt: Math.max(a.lastMeaningfulAt, b.lastMeaningfulAt),
    running: Boolean(a.running || b.running),
    terminal: Boolean(a.terminal || b.terminal),
    classification: {
      ...a.classification,
      ...b.classification,
      origin,
      parentRef,
      ...(isSubagent ? { isSubagent } : {}),
      actorAuditTrusted,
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
