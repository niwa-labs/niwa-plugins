/**
 * Dual-clock idle distillation engine (Specification Sections 3.3, 3.4, 3.5, 9.1).
 *
 * - Full profile config with `@host` inheritance and independent per-scope overrides.
 * - Exact `due = max(lastMeaningfulAt + minQuietMs, target)` scheduling math.
 * - Fail-closed path selection: protected sources NEVER use `warm` or mutate source transcripts.
 * - Transactional UTC-day budget reservation, lease + fencing token, chunked `[lo, hi)` extraction,
 *   noisy child grouping without losing unique failures, and UTF-8 byte-range SHA-256 evidence.
 */

import { and, asc, desc, eq, inArray, lte } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/plugin";

import {
  Config,
  canonicalSha256,
  fault,
  sha256Hex,
} from "./contracts.ts";
import type {
  Actor,
  Capsule,
  CapsuleHandoff,
  CapsuleQuality,
  CapsuleShort,
  Cite,
  CiteStatus,
  ClockQuality,
  ConfigView,
  DistillPath,
  Fact,
  Job,
  JobCause,
  JobState,
  Line,
  Point,
  PointKind,
  PointStatus,
  Profile,
  SourceKind,
} from "./contracts.ts";
import { makeId, publishEvent } from "./journal.ts";
import type { ContinuityTx } from "./journal.ts";
import {
  continuityBudgetsTable,
  continuityCapsulesTable,
  continuityConfigTable,
  continuityDistillJobsTable,
  continuityEvidenceLinksTable,
  continuityEvidenceTable,
  continuityPointsTable,
  continuitySourceDetailsTable,
  continuitySourcesTable,
  continuityWorkstreamLinksTable,
} from "./schema.ts";
import { toSourceView } from "./sources.ts";
import type { SourcePort, SourceRow, TranscriptEntry } from "./sources.ts";

export const HOST_SCOPE = "@host";
export const LEASE_DURATION_MS = 60_000;
export const LEASE_RENEW_MS = 20_000;
export const MAX_CHUNK_INPUT_BYTES = 32_768; // ~8k tokens at 4 UTF-8 bytes/token
export const MAX_CAPSULE_POINTS = 32;
export const BACKOFF_DELAYS_MS = [5_000, 30_000, 120_000] as const;

export const DEFAULT_HOST_CONFIG: Config = {
  enabled: false,
  warmAi: false,
  global: { ttlMs: null, afterMs: 240_000, leadMs: 0 },
  overrides: [],
  minQuietMs: 15_000,
  maxConcurrent: 2,
  maxObserverTokensDay: 200_000,
  maxWarmCallsDay: 10,
  maxColdInputTokens: 32_000,
};

export interface ExtractedCitation {
  readonly recordId: string;
  readonly startByte: number;
  readonly endByte: number;
  readonly actor: Actor;
  readonly occurred: number;
  readonly rootId?: string;
}

export interface ExtractedPointDraft {
  readonly kind: PointKind;
  readonly text: string;
  readonly actor: Actor;
  readonly at: number;
  readonly status: PointStatus;
  readonly fact: Fact | null;
  readonly citations: readonly ExtractedCitation[];
  /** Optional structured artifact ref/state for automatic workstream & trigger indexing. */
  readonly artifactRef?: string;
  readonly artifactState?: "available" | "passed" | "failed";
  /** Optional explicit workstream/task/run/goal hint extracted from entries. */
  readonly goalHint?: string;
  readonly taskRef?: string;
  readonly runRef?: string;
  readonly conditionHint?: {
    readonly intent: string;
    readonly subject?: string;
    readonly key?: string;
    readonly context?: string;
    readonly value?: boolean | number | string;
    readonly artifactRef?: string;
    readonly artifactState?: "available" | "passed" | "failed";
    readonly ambiguous?: boolean;
    readonly ownerVoiced: boolean;
  };
}

export interface ExtractedCapsuleDraft {
  readonly extractorVersion: string;
  readonly quality: CapsuleQuality;
  readonly headline: string;
  readonly handoff: {
    readonly goal: { text: string; citationIndex: number } | null;
    readonly state: { text: string; citationIndex: number } | null;
    readonly verified: ReadonlyArray<{ text: string; citationIndex: number }>;
    readonly limits: ReadonlyArray<{ text: string; citationIndex: number }>;
    readonly remaining: ReadonlyArray<{ text: string; citationIndex: number }>;
    readonly next: { text: string; citationIndex: number } | null;
  };
  readonly points: readonly ExtractedPointDraft[];
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedReadTokens?: number;
    readonly cachedWriteTokens?: number;
  };
}

export interface DistillExtractor {
  readonly version: string;
  extract(ctx: {
    readonly scope: string;
    readonly source: SourceRow;
    readonly path: DistillPath;
    readonly entries: readonly TranscriptEntry[];
    readonly previousHandoff: CapsuleHandoff | null;
    readonly modelAllowed: boolean;
  }): Promise<ExtractedCapsuleDraft>;
}

/** Resolve effective config for a scope with `@host` inheritance until first per-scope override. */
export function getEffectiveConfig(
  db: PluginDb,
  scope: string,
  defaultConfig: Config = DEFAULT_HOST_CONFIG,
): ConfigView & { readonly inherited: boolean } {
  if (!db.open) {
    return { scope, rev: 1, config: defaultConfig, inherited: scope !== HOST_SCOPE };
  }
  const direct = db.client
    .select()
    .from(continuityConfigTable)
    .where(eq(continuityConfigTable.scope, scope))
    .get();
  if (direct !== undefined) {
    return {
      scope,
      rev: direct.rev,
      config: Config.parse(JSON.parse(direct.configJson)),
      inherited: false,
    };
  }
  if (scope === HOST_SCOPE) {
    return { scope: HOST_SCOPE, rev: 1, config: defaultConfig, inherited: false };
  }
  const hostRow = db.client
    .select()
    .from(continuityConfigTable)
    .where(eq(continuityConfigTable.scope, HOST_SCOPE))
    .get();
  return {
    scope,
    rev: hostRow?.rev ?? 1,
    config: hostRow ? Config.parse(JSON.parse(hostRow.configJson)) : defaultConfig,
    inherited: true,
  };
}

/** Exact precedence: pair(harness, provider) > provider > harness > global. */
export function resolveProfile(config: Config, harness: string, provider: string | null): Profile {
  if (provider !== null) {
    const pair = config.overrides.find((o) => o.harness === harness && o.provider === provider);
    if (pair !== undefined) return pair.profile;
    const byProvider = config.overrides.find((o) => o.harness === undefined && o.provider === provider);
    if (byProvider !== undefined) return byProvider.profile;
  }
  const byHarness = config.overrides.find((o) => o.harness === harness && o.provider === undefined);
  if (byHarness !== undefined) return byHarness.profile;
  return config.global;
}

/**
 * Exact Section 3.3 due-time formula:
 * ```
 * anchor = cacheAnchorAt ?? lastRequestAt ?? lastMeaningfulAt
 * expires = ttlMs == null ? null : anchor + ttlMs
 * target = ttlMs == null ? lastMeaningfulAt + afterMs : min(anchor + afterMs, expires - leadMs)
 * due = max(lastMeaningfulAt + minQuietMs, target)
 * if terminal: due = now
 * ```
 */
export function computeDistillSchedule(params: {
  readonly lastMeaningfulAt: number;
  readonly lastRequestAt: number | null;
  readonly cacheAnchorAt: number | null;
  readonly profile: Profile;
  readonly minQuietMs: number;
  readonly terminal: boolean;
  readonly now: number;
}): { readonly dueAt: number; readonly expiresAt: number | null } {
  const anchor = params.cacheAnchorAt ?? params.lastRequestAt ?? params.lastMeaningfulAt;
  const expiresAt = params.profile.ttlMs === null ? null : anchor + params.profile.ttlMs;
  if (params.terminal) {
    return { dueAt: params.now, expiresAt };
  }
  const target =
    params.profile.ttlMs === null
      ? params.lastMeaningfulAt + params.profile.afterMs
      : Math.min(anchor + params.profile.afterMs, expiresAt! - params.profile.leadMs);
  const dueAt = Math.max(params.lastMeaningfulAt + params.minQuietMs, target);
  return { dueAt, expiresAt };
}

/** Replace config for `scope` (or `@host`), verifying `rev` and recomputing pending job due times. */
export function configureDistill(
  tx: ContinuityTx,
  db: PluginDb,
  params: {
    readonly scope: string;
    readonly rev: number;
    readonly config: Config;
    readonly now: number;
    readonly defaultConfig?: Config;
  },
): ConfigView {
  const validated = Config.parse(params.config);
  const current = getEffectiveConfig(db, params.scope, params.defaultConfig);
  if (current.rev !== params.rev) {
    throw fault("REVISION", `Config rev mismatch for ${params.scope}: expected ${current.rev}, got ${params.rev}`, {
      currentRev: current.rev,
      retryable: false,
    });
  }
  const nextRev = current.rev + 1;
  tx.insert(continuityConfigTable)
    .values({
      scope: params.scope,
      rev: nextRev,
      configJson: JSON.stringify(validated),
      changedAt: params.now,
    })
    .onConflictDoUpdate({
      target: continuityConfigTable.scope,
      set: {
        rev: nextRev,
        configJson: JSON.stringify(validated),
        changedAt: params.now,
      },
    })
    .run();

  publishEvent(tx, {
    type: "continuity.distill.configured",
    scope: params.scope,
    entityId: params.scope,
    rev: nextRev,
    at: params.now,
    data: { configRev: nextRev },
  });

  // Recompute dueAt / expiresAt for all scheduled jobs affected by this config change.
  const overriddenScopes = new Set(
    tx
      .select({ scope: continuityConfigTable.scope })
      .from(continuityConfigTable)
      .all()
      .map((r) => r.scope),
  );
  const scheduledJobs = tx
    .select()
    .from(continuityDistillJobsTable)
    .where(eq(continuityDistillJobsTable.state, "scheduled"))
    .all();

  for (const job of scheduledJobs) {
    const src = tx
      .select()
      .from(continuitySourcesTable)
      .where(eq(continuitySourcesTable.id, job.sourceId))
      .get();
    if (src === undefined) continue;
    const affected =
      params.scope === HOST_SCOPE
        ? !overriddenScopes.has(src.scope)
        : src.scope === params.scope;
    if (!affected) continue;
    if (job.cause === "manual") continue;

    const detail = tx
      .select()
      .from(continuitySourceDetailsTable)
      .where(eq(continuitySourceDetailsTable.sourceId, src.id))
      .get();
    const profile = resolveProfile(validated, src.harness, src.provider);
    const { dueAt, expiresAt } = computeDistillSchedule({
      lastMeaningfulAt: src.lastMeaningful,
      lastRequestAt: src.lastRequest,
      cacheAnchorAt: src.cacheAnchor,
      profile,
      minQuietMs: validated.minQuietMs,
      terminal: (detail?.terminal ?? 0) !== 0,
      now: params.now,
    });
    tx.update(continuityDistillJobsTable)
      .set({ dueAt, expiresAt, configRev: nextRev, updatedAt: params.now })
      .where(eq(continuityDistillJobsTable.id, job.id))
      .run();
  }

  return { scope: params.scope, rev: nextRev, config: validated };
}

export function utcDayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Transactional UTC-day budget reservation. Zero limit denies all spend. */
export function reserveBudget(
  tx: ContinuityTx,
  params: { readonly scope: string; readonly day: string; readonly bucket: string; readonly amount: number; readonly limit: number },
): boolean {
  if (params.limit <= 0 || params.amount > params.limit) return false;
  const row = tx
    .select()
    .from(continuityBudgetsTable)
    .where(
      and(
        eq(continuityBudgetsTable.scope, params.scope),
        eq(continuityBudgetsTable.day, params.day),
        eq(continuityBudgetsTable.bucket, params.bucket),
      ),
    )
    .get();
  const reserved = row?.reserved ?? 0;
  const spent = row?.spent ?? 0;
  if (reserved + spent + params.amount > params.limit) return false;

  if (row === undefined) {
    tx.insert(continuityBudgetsTable)
      .values({ scope: params.scope, day: params.day, bucket: params.bucket, reserved: params.amount, spent: 0 })
      .run();
  } else {
    tx.update(continuityBudgetsTable)
      .set({ reserved: reserved + params.amount })
      .where(
        and(
          eq(continuityBudgetsTable.scope, params.scope),
          eq(continuityBudgetsTable.day, params.day),
          eq(continuityBudgetsTable.bucket, params.bucket),
        ),
      )
      .run();
  }
  return true;
}

export function settleBudget(
  tx: ContinuityTx,
  params: { readonly scope: string; readonly day: string; readonly bucket: string; readonly reservedAmount: number; readonly actualSpent: number },
): void {
  const row = tx
    .select()
    .from(continuityBudgetsTable)
    .where(
      and(
        eq(continuityBudgetsTable.scope, params.scope),
        eq(continuityBudgetsTable.day, params.day),
        eq(continuityBudgetsTable.bucket, params.bucket),
      ),
    )
    .get();
  if (row === undefined) {
    tx.insert(continuityBudgetsTable)
      .values({ scope: params.scope, day: params.day, bucket: params.bucket, reserved: 0, spent: Math.max(0, params.actualSpent) })
      .run();
    return;
  }
  tx.update(continuityBudgetsTable)
    .set({
      reserved: Math.max(0, row.reserved - params.reservedAmount),
      spent: row.spent + Math.max(0, params.actualSpent),
    })
    .where(
      and(
        eq(continuityBudgetsTable.scope, params.scope),
        eq(continuityBudgetsTable.day, params.day),
        eq(continuityBudgetsTable.bucket, params.bucket),
      ),
    )
    .run();
}

export function recordMetricBucket(
  tx: ContinuityTx,
  scope: string,
  day: string,
  bucket: string,
  delta: number,
): void {
  if (delta <= 0) return;
  const row = tx
    .select()
    .from(continuityBudgetsTable)
    .where(and(eq(continuityBudgetsTable.scope, scope), eq(continuityBudgetsTable.day, day), eq(continuityBudgetsTable.bucket, bucket)))
    .get();
  if (row === undefined) {
    tx.insert(continuityBudgetsTable).values({ scope, day, bucket, reserved: 0, spent: delta }).run();
  } else {
    tx.update(continuityBudgetsTable)
      .set({ spent: row.spent + delta })
      .where(and(eq(continuityBudgetsTable.scope, scope), eq(continuityBudgetsTable.day, day), eq(continuityBudgetsTable.bucket, bucket)))
      .run();
  }
}

export type JobRow = typeof continuityDistillJobsTable.$inferSelect;

export function toJobView(row: JobRow, sourceClock: ClockQuality): Job {
  return {
    id: row.id,
    source: row.sourceId,
    generation: row.generation,
    cause: row.cause as JobCause,
    state: row.state as JobState,
    dueAt: row.dueAt,
    expiresAt: row.expiresAt,
    clock: sourceClock,
    path: row.path as DistillPath | null,
    reason: row.reason ? row.reason.slice(0, 240) : null,
    capsule: row.capsuleId,
    attempts: row.attempts,
    updatedAt: row.updatedAt,
  };
}

/**
 * Schedule or coalesce a distillation job for a source.
 *
 * - Automatic causes respect `config.enabled`.
 * - Manual `distill.run` works even when `config.enabled === false` (forced to `observer`).
 * - No-op tail (`covered >= head`) skips redundant inference.
 */
export function scheduleDistillForSource(
  tx: ContinuityTx,
  db: PluginDb,
  params: {
    readonly sourceId: string;
    readonly cause: JobCause;
    readonly mode?: "auto" | "observer";
    readonly now: number;
    readonly defaultConfig?: Config;
  },
): Job | null {
  const src = tx
    .select()
    .from(continuitySourcesTable)
    .where(eq(continuitySourcesTable.id, params.sourceId))
    .get();
  if (src === undefined || src.state !== "active") return null;

  const eff = getEffectiveConfig(db, src.scope, params.defaultConfig);
  const isManual = params.cause === "manual";
  if (!isManual && !eff.config.enabled) return null;

  const detail = tx
    .select()
    .from(continuitySourceDetailsTable)
    .where(eq(continuitySourceDetailsTable.sourceId, src.id))
    .get();

  // If there is nothing new to read (`covered >= head`), return latest capsule or skipped without re-running inference.
  if (src.covered >= src.head) {
    if (!isManual) return null;
    const latestCap = tx
      .select({ id: continuityCapsulesTable.id })
      .from(continuityCapsulesTable)
      .where(eq(continuityCapsulesTable.sourceId, src.id))
      .orderBy(desc(continuityCapsulesTable.hi), desc(continuityCapsulesTable.createdAt))
      .limit(1)
      .get();
    const skippedId = makeId("job");
    const row = {
      id: skippedId,
      sourceId: src.id,
      generation: src.generation,
      cause: params.cause,
      state: "skipped",
      dueAt: params.now,
      expiresAt: null,
      path: null,
      lo: src.covered,
      hi: src.head,
      attempts: 0,
      leaseUntil: null,
      fence: 0,
      reason: "nothing_new_to_read",
      capsuleId: latestCap?.id ?? null,
      configRev: eff.rev,
      costJson: null,
      createdAt: params.now,
      updatedAt: params.now,
    };
    tx.insert(continuityDistillJobsTable).values(row).run();
    publishEvent(tx, {
      type: "continuity.distill.changed",
      scope: src.scope,
      entityId: skippedId,
      rev: 1,
      at: params.now,
      data: { sourceId: src.id, state: "skipped", path: null, reasonCode: "nothing_new_to_read" },
    });
    return toJobView(row, src.clockQuality as ClockQuality);
  }

  const profile = resolveProfile(eff.config, src.harness, src.provider);
  const terminal = (detail?.terminal ?? 0) !== 0;
  const computed = computeDistillSchedule({
    lastMeaningfulAt: src.lastMeaningful,
    lastRequestAt: src.lastRequest,
    cacheAnchorAt: src.cacheAnchor,
    profile,
    minQuietMs: eff.config.minQuietMs,
    terminal: terminal || isManual,
    now: params.now,
  });

  // Coalesce with any existing live job on the same (sourceId, generation).
  const existingLive = tx
    .select()
    .from(continuityDistillJobsTable)
    .where(
      and(
        eq(continuityDistillJobsTable.sourceId, src.id),
        inArray(continuityDistillJobsTable.state, ["scheduled", "leased", "reading", "verifying"]),
      ),
    )
    .all();

  for (const job of existingLive) {
    if (job.generation === src.generation) {
      if (job.state === "scheduled") {
        const nextDue = isManual ? Math.min(job.dueAt, params.now) : computed.dueAt;
        const forcedPath =
          params.mode === "observer" || (isManual && !eff.config.enabled) ? "observer" : job.path;
        tx.update(continuityDistillJobsTable)
          .set({
            dueAt: nextDue,
            expiresAt: computed.expiresAt,
            hi: src.head,
            path: forcedPath,
            configRev: eff.rev,
            updatedAt: params.now,
          })
          .where(eq(continuityDistillJobsTable.id, job.id))
          .run();
        return toJobView(
          { ...job, dueAt: nextDue, expiresAt: computed.expiresAt, hi: src.head, path: forcedPath, configRev: eff.rev, updatedAt: params.now },
          src.clockQuality as ClockQuality,
        );
      }
      return toJobView(job, src.clockQuality as ClockQuality);
    }
    // Supersede older-generation scheduled jobs when new tail arrives.
    if (job.state === "scheduled") {
      tx.update(continuityDistillJobsTable)
        .set({ state: "superseded", reason: "newer_generation", updatedAt: params.now })
        .where(eq(continuityDistillJobsTable.id, job.id))
        .run();
      publishEvent(tx, {
        type: "continuity.distill.changed",
        scope: src.scope,
        entityId: job.id,
        rev: 1,
        at: params.now,
        data: { sourceId: src.id, state: "superseded", path: job.path as DistillPath | null, reasonCode: "newer_generation" },
      });
    }
  }

  const jobId = makeId("job");
  const requestedPath: DistillPath | null =
    params.mode === "observer" || (isManual && !eff.config.enabled) ? "observer" : null;

  const row = {
    id: jobId,
    sourceId: src.id,
    generation: src.generation,
    cause: params.cause,
    state: "scheduled",
    dueAt: isManual ? params.now : computed.dueAt,
    expiresAt: computed.expiresAt,
    path: requestedPath,
    lo: src.covered,
    hi: src.head,
    attempts: 0,
    leaseUntil: null,
    fence: 0,
    reason: null,
    capsuleId: null,
    configRev: eff.rev,
    costJson: null,
    createdAt: params.now,
    updatedAt: params.now,
  };
  tx.insert(continuityDistillJobsTable).values(row).run();

  publishEvent(tx, {
    type: "continuity.distill.changed",
    scope: src.scope,
    entityId: jobId,
    rev: 1,
    at: params.now,
    data: { sourceId: src.id, state: "scheduled", path: requestedPath, reasonCode: null },
  });

  return toJobView(row, src.clockQuality as ClockQuality);
}

/** Queue tie-break priority: human (0) < workflow/agent (1) < subagent/ephemeral (2) < unknown (3). */
function kindPriority(kind: string): number {
  if (kind === "human") return 0;
  if (kind === "workflow" || kind === "agent") return 1;
  if (kind === "subagent" || kind === "ephemeral") return 2;
  return 3;
}

/** Reclaim expired leases and mark overdue jobs for recovery -> observer. */
export function recoverStaleJobs(tx: ContinuityTx, now: number): number {
  const stuck = tx
    .select()
    .from(continuityDistillJobsTable)
    .where(
      and(
        inArray(continuityDistillJobsTable.state, ["leased", "reading", "verifying"]),
        lte(continuityDistillJobsTable.leaseUntil, now),
      ),
    )
    .all();

  for (const job of stuck) {
    tx.update(continuityDistillJobsTable)
      .set({
        state: "scheduled",
        cause: "recovery",
        path: "observer",
        leaseUntil: null,
        dueAt: now,
        reason: "lease_expired_recovery",
        updatedAt: now,
      })
      .where(and(eq(continuityDistillJobsTable.id, job.id), eq(continuityDistillJobsTable.fence, job.fence)))
      .run();
  }
  return stuck.length;
}

/** Compute next earliest scheduled job wakeup timestamp across all scopes. */
export function nextDistillWakeupAt(db: PluginDb): number | null {
  if (!db.open) return null;
  const next = db.client
    .select({ dueAt: continuityDistillJobsTable.dueAt })
    .from(continuityDistillJobsTable)
    .where(eq(continuityDistillJobsTable.state, "scheduled"))
    .orderBy(asc(continuityDistillJobsTable.dueAt))
    .limit(1)
    .get();
  return next?.dueAt ?? null;
}

/** Filter completed entries up to the earliest incomplete entry or unpaired tool-call. */
export function resolveCompletedPrefix(entries: readonly TranscriptEntry[]): {
  readonly completed: TranscriptEntry[];
  readonly nextCovered: number;
} {
  const sorted = [...entries].sort((a, b) => a.ord - b.ord);
  const completedToolResults = new Set<string>();
  for (const e of sorted) {
    if (e.toolResultFor && e.complete) completedToolResults.add(e.toolResultFor);
  }
  const completed: TranscriptEntry[] = [];
  for (const e of sorted) {
    if (!e.complete) break;
    if (e.toolCallId && !completedToolResults.has(e.toolCallId)) break;
    completed.push(e);
  }
  const last = completed.at(-1);
  return {
    completed,
    nextCovered: last === undefined ? (sorted[0]?.ord ?? 0) : last.ord + 1,
  };
}

/** Split completed entries into chunks of at most 8k input tokens (~32 KiB UTF-8) without dropping tails. */
export function chunkEntries(entries: readonly TranscriptEntry[], maxBytes = MAX_CHUNK_INPUT_BYTES): TranscriptEntry[][] {
  if (entries.length === 0) return [];
  const chunks: TranscriptEntry[][] = [];
  let current: TranscriptEntry[] = [];
  let bytes = 0;

  for (const entry of entries) {
    const entryBytes = Buffer.byteLength(entry.text, "utf8");
    if (current.length > 0 && bytes + entryBytes > maxBytes) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += entryBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Mask obvious secret tokens before rendering quotes on demand. */
export function maskSensitiveQuote(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED_SECRET]")
    .replace(/(bearer\s+)[A-Za-z0-9._-]{20,}/gi, "$1[REDACTED_TOKEN]")
    .replace(/(password\s*[:=]\s*)\S+/gi, "$1[REDACTED]");
}

/** Find exact UTF-8 byte range of a substring inside a UTF-8 buffer. */
export function findUtf8ByteRange(fullText: string, snippet?: string): { startByte: number; endByte: number } {
  const fullBuf = Buffer.from(fullText, "utf8");
  if (fullBuf.byteLength === 0) return { startByte: 0, endByte: 1 };
  if (!snippet || snippet === fullText) return { startByte: 0, endByte: fullBuf.byteLength };
  const idx = fullText.indexOf(snippet);
  if (idx < 0) return { startByte: 0, endByte: fullBuf.byteLength };
  const startByte = Buffer.byteLength(fullText.slice(0, idx), "utf8");
  const endByte = startByte + Buffer.byteLength(snippet, "utf8");
  return endByte > startByte ? { startByte, endByte } : { startByte: 0, endByte: fullBuf.byteLength };
}

function parseFactValue(raw: string): boolean | number | string {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed.slice(0, 1000);
}

/**
 * Grounded deterministic extractor: parses real transcript entries into points, facts,
 * artifacts, conditions, and handoff lines with exact UTF-8 byte-range citations.
 * Never fabricates claims or invents citations.
 */
export const defaultDeterministicExtractor: DistillExtractor = {
  version: "continuity-det-v1",
  async extract({ entries, path, previousHandoff, modelAllowed }) {
    const points: ExtractedPointDraft[] = [];
    const totalBytes = entries.reduce((sum, e) => sum + Buffer.byteLength(e.text, "utf8"), 0);
    const inputTokens = Math.max(1, Math.ceil(totalBytes / 4));

    for (const entry of entries) {
      if (points.length >= MAX_CAPSULE_POINTS) break;
      const text = entry.text.trim();
      if (text.length === 0) continue;
      const range = findUtf8ByteRange(entry.text, text);
      const cite: ExtractedCitation = {
        recordId: entry.stableId,
        startByte: range.startByte,
        endByte: range.endByte,
        actor: entry.role,
        occurred: entry.at,
      };

      // 1. Explicit artifact observation from tool/transcript metadata.
      if (entry.artifactRef && entry.artifactState) {
        points.push({
          kind: "evidence",
          text: `${entry.artifactRef} ${entry.artifactState}: ${text.slice(0, 240)}`.slice(0, 1000),
          actor: entry.role,
          at: entry.at,
          status: "current",
          fact: {
            subject: entry.artifactRef,
            key: "artifact.state",
            context: "default",
            value: entry.artifactState,
            validFrom: entry.at,
            validTo: null,
            proof: "verified",
          },
          citations: [cite],
          artifactRef: entry.artifactRef,
          artifactState: entry.artifactState,
        });
        continue;
      }

      // 2. Structured FACT directive: `FACT[subject/key@context]=value (proof)` (optional validFrom=ms).
      const factMatch = text.match(
        /FACT\[([^/\]]+)\/([^@\]]+)@([^\]]+)\]\s*=\s*([^\n(]+?)(?:\s*\((owner|verified|reported|inferred)\))?(?:\s*validFrom=(\d+))?(?:\s|$)/i,
      );
      if (factMatch) {
        const subject = factMatch[1]!.trim();
        const key = factMatch[2]!.trim();
        const context = factMatch[3]!.trim();
        const value = parseFactValue(factMatch[4]!);
        const proof = (factMatch[5]?.toLowerCase() ?? (entry.role === "owner" ? "owner" : entry.role === "tool" ? "verified" : "reported")) as Fact["proof"];
        const validFrom = factMatch[6] ? Number(factMatch[6]) : entry.at;
        points.push({
          kind: proof === "verified" ? "evidence" : "discovery",
          text: text.slice(0, 1000),
          actor: entry.role,
          at: entry.at,
          status: "current",
          fact: { subject, key, context, value, validFrom, validTo: null, proof },
          citations: [cite],
        });
        continue;
      }

      // 3. Structured ARTIFACT directive: `ARTIFACT[ref]=passed|failed|available`.
      const artMatch = text.match(/ARTIFACT\[([^\]]+)\]\s*=\s*(available|passed|failed)\b/i);
      if (artMatch) {
        const ref = artMatch[1]!.trim();
        const state = artMatch[2]!.toLowerCase() as "available" | "passed" | "failed";
        points.push({
          kind: "evidence",
          text: text.slice(0, 1000),
          actor: entry.role,
          at: entry.at,
          status: "current",
          fact: {
            subject: ref,
            key: "artifact.state",
            context: "default",
            value: state,
            validFrom: entry.at,
            validTo: null,
            proof: "verified",
          },
          citations: [cite],
          artifactRef: ref,
          artifactState: state,
        });
        continue;
      }

      // 4. Structured RETURN_IF condition or natural Russian/English deferred condition.
      const condMatch = text.match(
        /RETURN_IF\[(?:fact:([^/\]]+)\/([^@\]]+)@([^=\]]+)=([^\]]+)|artifact:([^=\]]+)=(available|passed|failed))\]\s*:\s*(.+)/i,
      );
      if (condMatch) {
        const intent = condMatch[7]!.trim().slice(0, 1000);
        points.push({
          kind: "condition",
          text: text.slice(0, 1000),
          actor: entry.role,
          at: entry.at,
          status: "open",
          fact: null,
          citations: [cite],
          goalHint: intent,
          conditionHint: {
            intent,
            subject: condMatch[1]?.trim(),
            key: condMatch[2]?.trim(),
            context: condMatch[3]?.trim(),
            value: condMatch[4] ? parseFactValue(condMatch[4]) : undefined,
            artifactRef: condMatch[5]?.trim(),
            artifactState: condMatch[6]?.toLowerCase() as "available" | "passed" | "failed" | undefined,
            ambiguous: false,
            ownerVoiced: entry.role === "owner",
          },
        });
        continue;
      }

      // 5. Natural ambiguous deferred condition (Russian/English "когда ... вернёмся" / "when ... revisit").
      if (/(?:когда|when)\s+.+(?:верн[её]мся|revisit|return to)/i.test(text)) {
        points.push({
          kind: "condition",
          text: text.slice(0, 1000),
          actor: entry.role,
          at: entry.at,
          status: "open",
          fact: null,
          citations: [cite],
          goalHint: text.slice(0, 240),
          conditionHint: {
            intent: text.slice(0, 1000),
            ambiguous: true,
            ownerVoiced: entry.role === "owner",
          },
        });
        continue;
      }

      // 6. Decision, rejection, correction, error/failure, completion, open loop, or general intent/action.
      let kind: PointKind = entry.role === "owner" ? "intent" : entry.role === "tool" ? "evidence" : "action";
      let status: PointStatus = "current";
      let fact: Fact | null = null;

      if (/(?<![\p{L}\p{N}_])(?:reject(?:ed)?|отклон(?:или|ено|ить)|не делаем|won't do)(?![\p{L}\p{N}_])/iu.test(text)) {
        kind = "rejection";
      } else if (/(?<![\p{L}\p{N}_])(?:correct(?:ed|ion)?|исправ(?:или|ление)|поправка|supersede[sd]?)(?![\p{L}\p{N}_])/iu.test(text)) {
        kind = "correction";
      } else if (/(?<![\p{L}\p{N}_])(?:decid(?:ed|e)|decision|решили|решение|договорились|запомни|remember)(?![\p{L}\p{N}_])/iu.test(text)) {
        kind = "decision";
      } else if (/(?<![\p{L}\p{N}_])(?:error|failed|failure|exception|ошибка|упал|не прош[её]л)(?![\p{L}\p{N}_])/iu.test(text)) {
        kind = "evidence";
      } else if (/(?<![\p{L}\p{N}_])(?:waiting|blocked|todo|open question|жд[её]м|ожида|вопрос)(?![\p{L}\p{N}_])/iu.test(text)) {
        kind = "loop";
        status = "open";
      } else if (/(?<![\p{L}\p{N}_])(?:готово|done|completed|ready)(?![\p{L}\p{N}_])/iu.test(text)) {
        kind = "action";
        fact = {
          subject: "workstream",
          key: "completion.claimed",
          context: "default",
          value: true,
          validFrom: entry.at,
          validTo: null,
          proof: entry.role === "owner" ? "owner" : "reported",
        };
      }

      // Extract optional explicit task/run/goal references.
      const taskMatch = text.match(/\b(task-[a-z0-9_-]{3,40})\b/i);
      const runMatch = text.match(/\b(run-[a-z0-9_-]{3,40})\b/i);
      const goalMatch = text.match(/(?:GOAL|ЦЕЛЬ)\s*:\s*([^\n]+)/i);

      points.push({
        kind,
        text: text.slice(0, 1000),
        actor: entry.role,
        at: entry.at,
        status,
        fact,
        citations: [cite],
        taskRef: taskMatch?.[1],
        runRef: runMatch?.[1],
        goalHint: goalMatch?.[1]?.trim() ?? (kind === "intent" ? text.slice(0, 240) : undefined),
      });
    }

    const firstIdx = points.length > 0 ? 0 : -1;
    const goalPointIdx = points.findIndex((p) => p.kind === "intent" || p.goalHint !== undefined);
    const verifiedItems = points
      .map((p, idx) => ({ p, idx }))
      .filter(({ p }) => p.kind === "evidence" || p.fact?.proof === "verified")
      .slice(0, 8)
      .map(({ p, idx }) => ({ text: p.text.slice(0, 1000), citationIndex: idx }));
    const remainingItems = points
      .map((p, idx) => ({ p, idx }))
      .filter(({ p }) => p.kind === "loop" || p.kind === "condition")
      .slice(0, 8)
      .map(({ p, idx }) => ({ text: p.text.slice(0, 1000), citationIndex: idx }));
    const lastIdx = points.length - 1;
    const headline = (points[lastIdx]?.text ?? previousHandoff?.state?.text ?? "Session activity observed").slice(0, 240);

    const quality: CapsuleQuality =
      path === "receipt" || !modelAllowed ? "limited" : "verified";

    return {
      extractorVersion: defaultDeterministicExtractor.version,
      quality,
      headline,
      handoff: {
        goal:
          goalPointIdx >= 0
            ? { text: (points[goalPointIdx]!.goalHint ?? points[goalPointIdx]!.text).slice(0, 1000), citationIndex: goalPointIdx }
            : firstIdx >= 0
              ? { text: points[firstIdx]!.text.slice(0, 1000), citationIndex: firstIdx }
              : null,
        state: lastIdx >= 0 ? { text: points[lastIdx]!.text.slice(0, 1000), citationIndex: lastIdx } : null,
        verified: verifiedItems,
        limits: [],
        remaining: remainingItems,
        next: remainingItems[0] ?? null,
      },
      points,
      usage: {
        inputTokens,
        outputTokens: Math.max(1, Math.ceil(points.length * 24)),
      },
    };
  },
};

export interface DistillExecutionCallbacks {
  readonly onCapsuleCreated?: (tx: ContinuityTx, capsuleId: string, scope: string, pointIds: readonly string[], pointDrafts: readonly ExtractedPointDraft[], now: number) => void;
}

export interface ProcessDistillResult {
  readonly processed: number;
  readonly capsuleIds: string[];
  readonly warmAttempted: number;
  readonly warmSucceeded: number;
}

/**
 * Execute all currently due distillation jobs respecting `maxConcurrent`, leases, fencing,
 * protected-session isolation, UTC-day budgets, chunking, and noisy child grouping.
 */
export async function processDueDistillJobs(params: {
  readonly db: PluginDb;
  readonly port: SourcePort;
  readonly extractor?: DistillExtractor;
  readonly now: number;
  readonly defaultConfig?: Config;
  readonly scopeModelAllowed?: (scope: string) => boolean;
  readonly callbacks?: DistillExecutionCallbacks;
  readonly maxJobs?: number;
}): Promise<ProcessDistillResult> {
  if (!params.db.open) return { processed: 0, capsuleIds: [], warmAttempted: 0, warmSucceeded: 0 };

  const extractor = params.extractor ?? defaultDeterministicExtractor;
  const maxJobs = params.maxJobs ?? 32;
  const capsuleIds: string[] = [];
  let processed = 0;
  let warmAttempted = 0;
  let warmSucceeded = 0;

  // Recover expired leases first.
  params.db.transaction((tx) => {
    recoverStaleJobs(tx, params.now);
  });

  for (let step = 0; step < maxJobs; step++) {
    // 1. Pick and atomically lease the next eligible due job.
    const leased = params.db.transaction((tx) => {
      const activeJobs = tx
        .select()
        .from(continuityDistillJobsTable)
        .where(inArray(continuityDistillJobsTable.state, ["leased", "reading", "verifying"]))
        .all();
      const activeSources = new Set(activeJobs.map((j) => j.sourceId));

      const candidates = tx
        .select()
        .from(continuityDistillJobsTable)
        .where(and(eq(continuityDistillJobsTable.state, "scheduled"), lte(continuityDistillJobsTable.dueAt, params.now)))
        .orderBy(asc(continuityDistillJobsTable.dueAt), asc(continuityDistillJobsTable.id))
        .all();

      const enriched: Array<{ job: JobRow; source: SourceRow; config: Config; configRev: number }> = [];
      for (const job of candidates) {
        if (activeSources.has(job.sourceId)) continue;
        const src = tx
          .select()
          .from(continuitySourcesTable)
          .where(eq(continuitySourcesTable.id, job.sourceId))
          .get();
        if (src === undefined || src.state !== "active") {
          tx.update(continuityDistillJobsTable)
            .set({ state: "skipped", reason: "source_inactive", updatedAt: params.now })
            .where(eq(continuityDistillJobsTable.id, job.id))
            .run();
          continue;
        }
        const eff = getEffectiveConfig(params.db, src.scope, params.defaultConfig);
        if (activeJobs.length >= eff.config.maxConcurrent) continue;
        if (job.cause !== "manual" && !eff.config.enabled) {
          tx.update(continuityDistillJobsTable)
            .set({ state: "skipped", reason: "distill_disabled", updatedAt: params.now })
            .where(eq(continuityDistillJobsTable.id, job.id))
            .run();
          continue;
        }
        enriched.push({ job, source: src, config: eff.config, configRev: eff.rev });
      }

      if (enriched.length === 0) return null;
      enriched.sort(
        (a, b) =>
          a.job.dueAt - b.job.dueAt ||
          kindPriority(a.source.kind) - kindPriority(b.source.kind) ||
          (a.job.id < b.job.id ? -1 : 1),
      );
      const chosen = enriched[0]!;
      const nextFence = chosen.job.fence + 1;
      const leaseUntil = params.now + LEASE_DURATION_MS;

      // Determine execution path under lock (fail-closed for protected sources!).
      const profile = resolveProfile(chosen.config, chosen.source.harness, chosen.source.provider);
      const isProtected = chosen.source.protected !== 0;
      const isOverdue = chosen.job.cause === "recovery" || (chosen.job.expiresAt !== null && params.now >= chosen.job.expiresAt);
      const modelAllowed = params.scopeModelAllowed ? params.scopeModelAllowed(chosen.source.scope) : true;
      const day = utcDayOf(params.now);

      let chosenPath: DistillPath;
      let reservedBucket: string | null = null;
      let reservedAmount = 0;

      if (chosen.source.kind === "ephemeral" || chosen.source.kind === "subagent") {
        chosenPath = "receipt";
      } else if (
        chosen.job.path !== "observer" &&
        !isProtected &&
        (chosen.source.kind === "workflow" || chosen.source.kind === "agent") &&
        chosen.source.origin === "managed" &&
        chosen.config.warmAi &&
        chosen.source.clockQuality === "observed" &&
        !isOverdue &&
        chosen.job.expiresAt !== null &&
        params.now + profile.leadMs <= chosen.job.expiresAt &&
        params.port.isolatedHandoff !== undefined &&
        reserveBudget(tx, {
          scope: chosen.source.scope,
          day,
          bucket: "warm_calls",
          amount: 1,
          limit: chosen.config.maxWarmCallsDay,
        })
      ) {
        chosenPath = "warm";
        reservedBucket = "warm_calls";
        reservedAmount = 1;
      } else if (
        modelAllowed &&
        reserveBudget(tx, {
          scope: chosen.source.scope,
          day,
          bucket: "observer_tokens",
          amount: 1000,
          limit: chosen.config.maxObserverTokensDay,
        })
      ) {
        chosenPath = "observer";
        reservedBucket = "observer_tokens";
        reservedAmount = 1000;
      } else {
        chosenPath = "receipt";
      }

      tx.update(continuityDistillJobsTable)
        .set({
          state: "leased",
          path: chosenPath,
          leaseUntil,
          fence: nextFence,
          attempts: chosen.job.attempts + 1,
          updatedAt: params.now,
        })
        .where(and(eq(continuityDistillJobsTable.id, chosen.job.id), eq(continuityDistillJobsTable.fence, chosen.job.fence)))
        .run();

      publishEvent(tx, {
        type: "continuity.distill.changed",
        scope: chosen.source.scope,
        entityId: chosen.job.id,
        rev: chosen.job.attempts + 1,
        at: params.now,
        data: { sourceId: chosen.source.id, state: "leased", path: chosenPath, reasonCode: null },
      });

      return {
        jobId: chosen.job.id,
        source: chosen.source,
        config: chosen.config,
        fence: nextFence,
        path: chosenPath,
        day,
        reservedBucket,
        reservedAmount,
        modelAllowed,
        attempts: chosen.job.attempts + 1,
      };
    });

    if (leased === null) break;
    processed += 1;

    try {
      // Transition leased -> reading (checking fence and protection under lock).
      const stillValid = params.db.transaction((tx) => {
        const freshSrc = tx
          .select()
          .from(continuitySourcesTable)
          .where(eq(continuitySourcesTable.id, leased.source.id))
          .get();
        const freshJob = tx
          .select()
          .from(continuityDistillJobsTable)
          .where(eq(continuityDistillJobsTable.id, leased.jobId))
          .get();
        if (!freshSrc || freshSrc.state !== "active" || !freshJob || freshJob.fence !== leased.fence) {
          return { ok: false as const, reason: "fenced_or_inactive" };
        }
        // Fail-closed: if source became protected mid-lease, abort warm immediately without retry!
        if (leased.path === "warm" && freshSrc.protected !== 0) {
          if (leased.reservedBucket) {
            settleBudget(tx, {
              scope: freshSrc.scope,
              day: leased.day,
              bucket: leased.reservedBucket,
              reservedAmount: leased.reservedAmount,
              actualSpent: 0,
            });
          }
          tx.update(continuityDistillJobsTable)
            .set({
              state: "scheduled",
              path: "observer",
              leaseUntil: null,
              reason: "protected_aborted_warm",
              dueAt: params.now,
              updatedAt: params.now,
            })
            .where(and(eq(continuityDistillJobsTable.id, leased.jobId), eq(continuityDistillJobsTable.fence, leased.fence)))
            .run();
          publishEvent(tx, {
            type: "continuity.distill.changed",
            scope: freshSrc.scope,
            entityId: leased.jobId,
            rev: leased.attempts + 1,
            at: params.now,
            data: { sourceId: freshSrc.id, state: "scheduled", path: "observer", reasonCode: "protected_aborted_warm" },
          });
          return { ok: false as const, reason: "protected_aborted_warm" };
        }
        tx.update(continuityDistillJobsTable)
          .set({ state: "reading", leaseUntil: params.now + LEASE_DURATION_MS, updatedAt: params.now })
          .where(and(eq(continuityDistillJobsTable.id, leased.jobId), eq(continuityDistillJobsTable.fence, leased.fence)))
          .run();
        return { ok: true as const, source: freshSrc };
      });

      if (!stillValid.ok) continue;

      let entries: readonly TranscriptEntry[];
      let prefixHash: string | null = stillValid.source.prefixHash;
      let incarnation = stillValid.source.incarnation;
      let warmUsage: { inputTokens: number; outputTokens: number; cachedReadTokens?: number; cachedWriteTokens?: number } | undefined;

      if (leased.path === "warm" && params.port.isolatedHandoff) {
        warmAttempted += 1;
        const warmRes = await params.port.isolatedHandoff({
          installation: stillValid.source.installation,
          nativeId: stillValid.source.nativeId,
          incarnation: stillValid.source.incarnation,
          lo: stillValid.source.covered,
          hi: stillValid.source.head,
          operation: leased.jobId,
          deadline: params.now + LEASE_DURATION_MS,
        });
        warmSucceeded += 1;
        entries = warmRes.entries;
        warmUsage = warmRes.usage;
      } else {
        const readRes = await params.port.readRange({
          installation: stillValid.source.installation,
          nativeId: stillValid.source.nativeId,
          incarnation: stillValid.source.incarnation,
          after: stillValid.source.covered,
          through: stillValid.source.head,
        });
        if (readRes.status === "revoked" || readRes.status === "missing") {
          params.db.transaction((tx) => {
            if (leased.reservedBucket) {
              settleBudget(tx, {
                scope: stillValid.source.scope,
                day: leased.day,
                bucket: leased.reservedBucket,
                reservedAmount: leased.reservedAmount,
                actualSpent: 0,
              });
            }
            tx.update(continuityDistillJobsTable)
              .set({ state: "skipped", leaseUntil: null, reason: `source_${readRes.status}`, updatedAt: params.now })
              .where(and(eq(continuityDistillJobsTable.id, leased.jobId), eq(continuityDistillJobsTable.fence, leased.fence)))
              .run();
          });
          continue;
        }
        if (readRes.status === "unreadable") {
          throw new Error(readRes.reason ?? "source_unreadable");
        }
        incarnation = readRes.incarnation;
        prefixHash = readRes.prefixHash ?? prefixHash;
        entries = readRes.entries;
      }

      // Check prefix stability (Section 3.5: discard changed prefix!).
      if (
        incarnation !== stillValid.source.incarnation ||
        (stillValid.source.prefixHash !== null && prefixHash !== null && prefixHash !== stillValid.source.prefixHash)
      ) {
        params.db.transaction((tx) => {
          if (leased.reservedBucket) {
            settleBudget(tx, {
              scope: stillValid.source.scope,
              day: leased.day,
              bucket: leased.reservedBucket,
              reservedAmount: leased.reservedAmount,
              actualSpent: 0,
            });
          }
          tx.update(continuityDistillJobsTable)
            .set({ state: "superseded", leaseUntil: null, reason: "prefix_changed", updatedAt: params.now })
            .where(and(eq(continuityDistillJobsTable.id, leased.jobId), eq(continuityDistillJobsTable.fence, leased.fence)))
            .run();
        });
        continue;
      }

      // Keep open/incomplete tool pairs out of covered range.
      const { completed } = resolveCompletedPrefix(entries);
      if (completed.length === 0) {
        params.db.transaction((tx) => {
          if (leased.reservedBucket) {
            settleBudget(tx, {
              scope: stillValid.source.scope,
              day: leased.day,
              bucket: leased.reservedBucket,
              reservedAmount: leased.reservedAmount,
              actualSpent: 0,
            });
          }
          tx.update(continuityDistillJobsTable)
            .set({ state: "skipped", leaseUntil: null, reason: "no_completed_entries", updatedAt: params.now })
            .where(and(eq(continuityDistillJobsTable.id, leased.jobId), eq(continuityDistillJobsTable.fence, leased.fence)))
            .run();
        });
        continue;
      }

      // Group noisy identical child subagent/ephemeral receipts without dropping unique failures!
      const effectiveEntries = filterNoisyChildReceipts(params.db, stillValid.source, completed);
      if (effectiveEntries.length === 0) {
        const coveredHi = completed.at(-1)!.ord + 1;
        params.db.transaction((tx) => {
          if (leased.reservedBucket) {
            settleBudget(tx, {
              scope: stillValid.source.scope,
              day: leased.day,
              bucket: leased.reservedBucket,
              reservedAmount: leased.reservedAmount,
              actualSpent: 0,
            });
          }
          tx.update(continuitySourcesTable)
            .set({ covered: Math.min(Math.max(stillValid.source.covered, coveredHi), stillValid.source.head) })
            .where(eq(continuitySourcesTable.id, stillValid.source.id))
            .run();
          tx.update(continuityDistillJobsTable)
            .set({ state: "skipped", leaseUntil: null, reason: "deduplicated_noisy_child", updatedAt: params.now })
            .where(and(eq(continuityDistillJobsTable.id, leased.jobId), eq(continuityDistillJobsTable.fence, leased.fence)))
            .run();
        });
        continue;
      }

      // Chunk into 8k-token windows carrying forward previous handoff.
      const chunks = chunkEntries(effectiveEntries);

      // Transition reading -> verifying.
      params.db.transaction((tx) => {
        tx.update(continuityDistillJobsTable)
          .set({ state: "verifying", leaseUntil: params.now + LEASE_DURATION_MS, updatedAt: params.now })
          .where(and(eq(continuityDistillJobsTable.id, leased.jobId), eq(continuityDistillJobsTable.fence, leased.fence)))
          .run();
      });

      const prevCapRow = params.db.client
        .select()
        .from(continuityCapsulesTable)
        .where(eq(continuityCapsulesTable.sourceId, stillValid.source.id))
        .orderBy(desc(continuityCapsulesTable.hi), desc(continuityCapsulesTable.createdAt))
        .limit(1)
        .get();

      let previousCapsuleId: string | null = prevCapRow?.id ?? null;
      let previousHandoff: CapsuleHandoff | null = prevCapRow ? (JSON.parse(prevCapRow.handoffJson) as CapsuleHandoff) : null;

      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let lastCapsuleId: string | null = null;
      let finalQuality: CapsuleQuality = "verified";

      for (const chunk of chunks) {
        const draft = await extractor.extract({
          scope: stillValid.source.scope,
          source: stillValid.source,
          path: leased.path,
          entries: chunk,
          previousHandoff,
          modelAllowed: leased.modelAllowed,
        });

        totalInputTokens += warmUsage?.inputTokens ?? draft.usage.inputTokens;
        totalOutputTokens += warmUsage?.outputTokens ?? draft.usage.outputTokens;
        if (draft.quality === "limited") finalQuality = "limited";

        const chunkLo = chunk[0]!.ord;
        const chunkHi = chunk.at(-1)!.ord + 1;
        const entryMap = new Map(chunk.map((e) => [e.stableId, e]));

        // Commit chunk capsule + verified byte-anchored evidence + points + FTS5 + cursor advance in ONE transaction!
        const committed = params.db.transaction((tx) => {
          const checkJob = tx
            .select()
            .from(continuityDistillJobsTable)
            .where(eq(continuityDistillJobsTable.id, leased.jobId))
            .get();
          const checkSrc = tx
            .select()
            .from(continuitySourcesTable)
            .where(eq(continuitySourcesTable.id, stillValid.source.id))
            .get();
          if (
            !checkJob ||
            checkJob.fence !== leased.fence ||
            !checkSrc ||
            checkSrc.state !== "active" ||
            (leased.path === "warm" && checkSrc.protected !== 0)
          ) {
            return null;
          }

          const checkDetail = tx
            .select()
            .from(continuitySourceDetailsTable)
            .where(eq(continuitySourceDetailsTable.sourceId, checkSrc.id))
            .get();

          const classificationSnapshot = toSourceView(checkSrc, checkDetail);
          const rangeDigest = canonicalSha256(
            chunk.map((e) => ({ id: e.stableId, ord: e.ord, h: sha256Hex(e.text) })),
          );

          // Dedup check on (source_id, lo, hi, digest, extractor).
          const dupCap = tx
            .select()
            .from(continuityCapsulesTable)
            .where(
              and(
                eq(continuityCapsulesTable.sourceId, checkSrc.id),
                eq(continuityCapsulesTable.lo, chunkLo),
                eq(continuityCapsulesTable.hi, chunkHi),
                eq(continuityCapsulesTable.digest, rangeDigest),
                eq(continuityCapsulesTable.extractor, draft.extractorVersion),
              ),
            )
            .get();
          if (dupCap !== undefined) {
            return { capsuleId: dupCap.id, handoff: JSON.parse(dupCap.handoffJson) as CapsuleHandoff };
          }

          // Check if enriching a previous `limited` capsule for the same range.
          const replacedCap = tx
            .select({ id: continuityCapsulesTable.id })
            .from(continuityCapsulesTable)
            .where(
              and(
                eq(continuityCapsulesTable.sourceId, checkSrc.id),
                eq(continuityCapsulesTable.lo, chunkLo),
                eq(continuityCapsulesTable.hi, chunkHi),
                eq(continuityCapsulesTable.quality, "limited"),
              ),
            )
            .orderBy(desc(continuityCapsulesTable.createdAt))
            .limit(1)
            .get();
          const replacesId = draft.quality === "verified" ? (replacedCap?.id ?? null) : null;

          // Create and verify every UTF-8 byte-range evidence row.
          const pointEvidenceIds: string[][] = [];
          let allCitationsVerified = true;

          for (const pt of draft.points.slice(0, MAX_CAPSULE_POINTS)) {
            const evIds: string[] = [];
            for (const c of pt.citations) {
              const entry = entryMap.get(c.recordId);
              if (entry === undefined) {
                allCitationsVerified = false;
                continue;
              }
              const buf = Buffer.from(entry.text, "utf8");
              if (c.startByte < 0 || c.endByte <= c.startByte || c.endByte > buf.byteLength) {
                allCitationsVerified = false;
                continue;
              }
              const sliceBytes = buf.subarray(c.startByte, c.endByte);
              const digest = sha256Hex(sliceBytes);
              const evId = makeId("ev");
              const rootId = c.rootId ?? evId;
              tx.insert(continuityEvidenceTable)
                .values({
                  id: evId,
                  scope: checkSrc.scope,
                  sourceId: checkSrc.id,
                  refKind: "transcript",
                  recordId: c.recordId,
                  actor: c.actor,
                  occurred: c.occurred,
                  startByte: c.startByte,
                  endByte: c.endByte,
                  digest,
                  rootId,
                  status: "available",
                })
                .run();
              evIds.push(evId);
            }
            pointEvidenceIds.push(evIds);
          }

          const effectiveQuality: CapsuleQuality = allCitationsVerified ? draft.quality : "limited";
          const refsForIdx = (idx: number): string[] => {
            const refs = pointEvidenceIds[idx];
            if (refs && refs.length > 0) return refs;
            const fallback = pointEvidenceIds.find((r) => r.length > 0);
            return fallback ?? [];
          };
          const toLine = (item: { text: string; citationIndex: number } | null): Line | null => {
            if (item === null) return null;
            const refs = refsForIdx(item.citationIndex);
            if (refs.length === 0) return null;
            return { text: item.text.slice(0, 1000), refs };
          };

          const handoff: CapsuleHandoff = {
            goal: toLine(draft.handoff.goal),
            state: toLine(draft.handoff.state),
            verified: draft.handoff.verified.map(toLine).filter((x): x is Line => x !== null).slice(0, 8),
            limits: draft.handoff.limits.map(toLine).filter((x): x is Line => x !== null).slice(0, 8),
            remaining: draft.handoff.remaining.map(toLine).filter((x): x is Line => x !== null).slice(0, 8),
            next: toLine(draft.handoff.next),
          };

          const capId = makeId("cap");
          const evPub = publishEvent(tx, {
            type: "continuity.capsule.created",
            scope: checkSrc.scope,
            entityId: capId,
            rev: 1,
            at: params.now,
            data: {
              sourceId: checkSrc.id,
              lo: chunkLo,
              hi: chunkHi,
              quality: effectiveQuality,
              replacesId,
            },
          });

          tx.insert(continuityCapsulesTable)
            .values({
              id: capId,
              sourceId: checkSrc.id,
              lo: chunkLo,
              hi: chunkHi,
              digest: rangeDigest,
              extractor: draft.extractorVersion,
              path: leased.path,
              quality: effectiveQuality,
              previousId: previousCapsuleId,
              replacesId,
              handoffJson: JSON.stringify({ headline: draft.headline.slice(0, 240), handoff }),
              classificationJson: JSON.stringify(classificationSnapshot),
              createdAt: params.now,
              seq: evPub.seq,
            })
            .run();

          const createdPointIds: string[] = [];
          const createdPointDrafts: ExtractedPointDraft[] = [];

          for (let i = 0; i < draft.points.length && i < MAX_CAPSULE_POINTS; i++) {
            const pt = draft.points[i]!;
            const evIds = pointEvidenceIds[i] ?? [];
            if (evIds.length === 0) continue;
            const ptId = makeId("pt");
            tx.insert(continuityPointsTable)
              .values({
                id: ptId,
                capsuleId: capId,
                scope: checkSrc.scope,
                kind: pt.kind,
                body: pt.text.slice(0, 1000),
                actor: pt.actor,
                atMs: pt.at,
                factJson: pt.fact ? JSON.stringify(pt.fact) : null,
                status: pt.status,
                seq: evPub.seq,
              })
              .run();
            tx.sqlite
              .query("INSERT INTO continuity_points_fts (scope, point_id, body) VALUES (?, ?, ?)")
              .run(checkSrc.scope, ptId, pt.text.slice(0, 1000));

            for (const evId of evIds) {
              tx.insert(continuityEvidenceLinksTable)
                .values({ evidenceId: evId, targetKind: "point", targetId: ptId, polarity: "supports" })
                .onConflictDoNothing()
                .run();
            }
            createdPointIds.push(ptId);
            createdPointDrafts.push(pt);
          }

          // Advance source covered watermark continuously inside the same transaction.
          const newCovered = Math.max(checkSrc.covered, chunkHi);
          tx.update(continuitySourcesTable)
            .set({
              covered: Math.min(newCovered, checkSrc.head),
              prefixHash: prefixHash ?? checkSrc.prefixHash,
            })
            .where(eq(continuitySourcesTable.id, checkSrc.id))
            .run();

          // Invoke workstream / trigger / detector projection hooks inside the same durable transaction!
          params.callbacks?.onCapsuleCreated?.(tx, capId, checkSrc.scope, createdPointIds, createdPointDrafts, params.now);

          return { capsuleId: capId, handoff };
        });

        if (committed === null) break;
        previousCapsuleId = committed.capsuleId;
        previousHandoff = committed.handoff;
        lastCapsuleId = committed.capsuleId;
        capsuleIds.push(committed.capsuleId);
      }

      // Finalize job and settle budgets atomically.
      params.db.transaction((tx) => {
        if (leased.reservedBucket === "observer_tokens") {
          settleBudget(tx, {
            scope: leased.source.scope,
            day: leased.day,
            bucket: "observer_tokens",
            reservedAmount: leased.reservedAmount,
            actualSpent: totalInputTokens + totalOutputTokens,
          });
          recordMetricBucket(tx, leased.source.scope, leased.day, "cold_input_tokens", totalInputTokens);
        } else if (leased.reservedBucket === "warm_calls") {
          settleBudget(tx, {
            scope: leased.source.scope,
            day: leased.day,
            bucket: "warm_calls",
            reservedAmount: leased.reservedAmount,
            actualSpent: 1,
          });
          recordMetricBucket(tx, leased.source.scope, leased.day, "cached_read", warmUsage?.cachedReadTokens ?? 0);
          recordMetricBucket(tx, leased.source.scope, leased.day, "cached_write", warmUsage?.cachedWriteTokens ?? 0);
        } else {
          recordMetricBucket(tx, leased.source.scope, leased.day, "unknown_tokens", totalInputTokens);
        }

        const terminalState: JobState = lastCapsuleId === null ? "skipped" : finalQuality === "limited" ? "limited" : "done";
        tx.update(continuityDistillJobsTable)
          .set({
            state: terminalState,
            capsuleId: lastCapsuleId,
            leaseUntil: null,
            costJson: JSON.stringify({
              inputTokens: totalInputTokens,
              outputTokens: totalOutputTokens,
              cachedReadTokens: warmUsage?.cachedReadTokens ?? 0,
              cachedWriteTokens: warmUsage?.cachedWriteTokens ?? 0,
            }),
            updatedAt: params.now,
          })
          .where(and(eq(continuityDistillJobsTable.id, leased.jobId), eq(continuityDistillJobsTable.fence, leased.fence)))
          .run();

        publishEvent(tx, {
          type: "continuity.distill.changed",
          scope: leased.source.scope,
          entityId: leased.jobId,
          rev: leased.attempts + 1,
          at: params.now,
          data: {
            sourceId: leased.source.id,
            state: terminalState,
            path: leased.path,
            reasonCode: finalQuality === "limited" ? "limited_quality" : null,
          },
        });
      });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 240);
      params.db.transaction((tx) => {
        if (leased.reservedBucket) {
          settleBudget(tx, {
            scope: leased.source.scope,
            day: leased.day,
            bucket: leased.reservedBucket,
            reservedAmount: leased.reservedAmount,
            actualSpent: 0,
          });
        }
        const backoff = BACKOFF_DELAYS_MS[leased.attempts - 1];
        const nextState: JobState = backoff !== undefined ? "scheduled" : "failed";
        tx.update(continuityDistillJobsTable)
          .set({
            state: nextState,
            dueAt: backoff !== undefined ? params.now + backoff : params.now,
            path: leased.path === "warm" ? "observer" : leased.path,
            leaseUntil: null,
            reason: msg,
            updatedAt: params.now,
          })
          .where(and(eq(continuityDistillJobsTable.id, leased.jobId), eq(continuityDistillJobsTable.fence, leased.fence)))
          .run();

        publishEvent(tx, {
          type: "continuity.distill.changed",
          scope: leased.source.scope,
          entityId: leased.jobId,
          rev: leased.attempts + 1,
          at: params.now,
          data: { sourceId: leased.source.id, state: nextState, path: leased.path, reasonCode: "read_or_extract_error" },
        });
      });
    }
  }

  return { processed, capsuleIds, warmAttempted, warmSucceeded };
}

/**
 * Suppress repetitive identical subagent/ephemeral success steps under a shared parent
 * while NEVER dropping any unique failure or error signature (Section 3.4 & 12.1).
 */
function filterNoisyChildReceipts(
  db: PluginDb,
  source: SourceRow,
  entries: readonly TranscriptEntry[],
): TranscriptEntry[] {
  if (source.kind !== "subagent" && source.kind !== "ephemeral") return [...entries];
  if (source.parentId === null) return [...entries];

  const isFailure = (e: TranscriptEntry): boolean =>
    e.artifactState === "failed" ||
    /(?<![\p{L}\p{N}_])(error|fail(?:ed|ure)?|exception|crash|panic|timeout|ошибка|упал)(?![\p{L}\p{N}_])/iu.test(e.text);

  // Always retain every failure entry; deduplicate identical non-failure signatures across siblings of the same parent.
  const seenNonFailure = new Set<string>();
  const siblingCapsules = db.client
    .select({ body: continuityPointsTable.body })
    .from(continuityPointsTable)
    .innerJoin(continuityCapsulesTable, eq(continuityPointsTable.capsuleId, continuityCapsulesTable.id))
    .innerJoin(continuitySourcesTable, eq(continuityCapsulesTable.sourceId, continuitySourcesTable.id))
    .where(and(eq(continuitySourcesTable.scope, source.scope), eq(continuitySourcesTable.parentId, source.parentId)))
    .limit(200)
    .all();

  for (const s of siblingCapsules) {
    seenNonFailure.add(s.body.trim().toLowerCase());
  }

  const kept: TranscriptEntry[] = [];
  for (const entry of entries) {
    if (isFailure(entry)) {
      kept.push(entry);
      continue;
    }
    const sig = entry.text.trim().toLowerCase();
    if (!seenNonFailure.has(sig)) {
      seenNonFailure.add(sig);
      kept.push(entry);
    }
  }
  return kept;
}

/** Read and live-verify a UTF-8 byte-range evidence citation on demand (Section 9.1). */
export async function getVerifiedEvidenceCite(params: {
  readonly db: PluginDb;
  readonly port: SourcePort;
  readonly allowedScopes: readonly string[];
  readonly requestedScope?: string;
  readonly id: string;
  readonly now: number;
}): Promise<Cite> {
  if (!params.db.open) throw fault("UNAVAILABLE", "Continuity database is closed");

  const ev = params.db.client
    .select()
    .from(continuityEvidenceTable)
    .where(eq(continuityEvidenceTable.id, params.id))
    .get();

  if (ev === undefined) throw fault("NOT_FOUND", `Evidence ${params.id} not found`);
  if (params.requestedScope !== undefined && ev.scope !== params.requestedScope) {
    throw fault("NOT_FOUND", `Evidence ${params.id} not found`);
  }
  if (!params.allowedScopes.includes(ev.scope)) {
    throw fault("NOT_FOUND", `Evidence ${params.id} not found`);
  }

  const src = ev.sourceId
    ? params.db.client.select().from(continuitySourcesTable).where(eq(continuitySourcesTable.id, ev.sourceId)).get()
    : undefined;
  const detail = ev.sourceId
    ? params.db.client.select().from(continuitySourceDetailsTable).where(eq(continuitySourceDetailsTable.sourceId, ev.sourceId)).get()
    : undefined;

  const openSession = src && src.state === "active" ? (detail?.openSession ?? null) : null;

  if (ev.status !== "available" || (src !== undefined && src.state === "revoked")) {
    const status: CiteStatus = src?.state === "revoked" ? "revoked" : (ev.status as CiteStatus);
    return {
      id: ev.id,
      source: ev.sourceId,
      record: ev.recordId,
      actor: ev.actor as Actor,
      at: ev.occurred,
      startByte: ev.startByte,
      endByte: ev.endByte,
      digest: ev.digest,
      status,
      quote: null,
      openSession: status === "revoked" ? null : openSession,
    };
  }

  if (src === undefined) {
    return {
      id: ev.id,
      source: null,
      record: ev.recordId,
      actor: ev.actor as Actor,
      at: ev.occurred,
      startByte: ev.startByte,
      endByte: ev.endByte,
      digest: ev.digest,
      status: "missing",
      quote: null,
      openSession: null,
    };
  }

  const read = await params.port.readRecordBytes({
    installation: src.installation,
    nativeId: src.nativeId,
    incarnation: src.incarnation,
    recordId: ev.recordId,
  });

  if (read.status !== "available" || read.bytes === undefined) {
    const nextStatus: CiteStatus = read.status === "available" ? "missing" : read.status;
    params.db.transaction((tx) => {
      tx.update(continuityEvidenceTable)
        .set({ status: nextStatus })
        .where(eq(continuityEvidenceTable.id, ev.id))
        .run();
      publishEvent(tx, {
        type: "continuity.evidence.changed",
        scope: ev.scope,
        entityId: ev.id,
        rev: 1,
        at: params.now,
        data: { status: nextStatus },
      });
    });
    return {
      id: ev.id,
      source: ev.sourceId,
      record: ev.recordId,
      actor: ev.actor as Actor,
      at: ev.occurred,
      startByte: ev.startByte,
      endByte: ev.endByte,
      digest: ev.digest,
      status: nextStatus,
      quote: null,
      openSession: nextStatus === "revoked" ? null : openSession,
    };
  }

  if (ev.endByte > read.bytes.byteLength) {
    params.db.transaction((tx) => {
      tx.update(continuityEvidenceTable)
        .set({ status: "changed" })
        .where(eq(continuityEvidenceTable.id, ev.id))
        .run();
      publishEvent(tx, {
        type: "continuity.evidence.changed",
        scope: ev.scope,
        entityId: ev.id,
        rev: 1,
        at: params.now,
        data: { status: "changed" },
      });
    });
    return {
      id: ev.id,
      source: ev.sourceId,
      record: ev.recordId,
      actor: ev.actor as Actor,
      at: ev.occurred,
      startByte: ev.startByte,
      endByte: ev.endByte,
      digest: ev.digest,
      status: "changed",
      quote: null,
      openSession,
    };
  }

  const slice = read.bytes.subarray(ev.startByte, ev.endByte);
  const actualDigest = sha256Hex(slice);
  if (actualDigest !== ev.digest) {
    params.db.transaction((tx) => {
      tx.update(continuityEvidenceTable)
        .set({ status: "changed" })
        .where(eq(continuityEvidenceTable.id, ev.id))
        .run();
      publishEvent(tx, {
        type: "continuity.evidence.changed",
        scope: ev.scope,
        entityId: ev.id,
        rev: 1,
        at: params.now,
        data: { status: "changed" },
      });
    });
    return {
      id: ev.id,
      source: ev.sourceId,
      record: ev.recordId,
      actor: ev.actor as Actor,
      at: ev.occurred,
      startByte: ev.startByte,
      endByte: ev.endByte,
      digest: ev.digest,
      status: "changed",
      quote: null,
      openSession,
    };
  }

  const quote = maskSensitiveQuote(Buffer.from(slice).toString("utf8")).slice(0, 800);
  return {
    id: ev.id,
    source: ev.sourceId,
    record: ev.recordId,
    actor: ev.actor as Actor,
    at: ev.occurred,
    startByte: ev.startByte,
    endByte: ev.endByte,
    digest: ev.digest,
    status: "available",
    quote,
    openSession,
  };
}

/** Build `CapsuleShort` from a DB row. */
export function toCapsuleShort(row: typeof continuityCapsulesTable.$inferSelect): CapsuleShort {
  const parsed = JSON.parse(row.handoffJson) as { headline?: string; handoff?: CapsuleHandoff };
  return {
    id: row.id,
    source: row.sourceId,
    lo: row.lo,
    hi: row.hi,
    at: row.createdAt,
    path: row.path as DistillPath,
    quality: row.quality as CapsuleQuality,
    headline: (parsed.headline ?? "Capsule").slice(0, 240),
    prev: row.previousId,
    replaces: row.replacesId,
  };
}

/** Build full `Capsule` view including points, evidence refs, and linked workstreams. */
export function getCapsuleFull(
  db: PluginDb,
  allowedScopes: readonly string[],
  id: string,
  requestedScope?: string,
): Capsule {
  const row = db.client.select().from(continuityCapsulesTable).where(eq(continuityCapsulesTable.id, id)).get();
  if (row === undefined) throw fault("NOT_FOUND", `Capsule ${id} not found`);
  const src = db.client.select().from(continuitySourcesTable).where(eq(continuitySourcesTable.id, row.sourceId)).get();
  if (src === undefined) throw fault("NOT_FOUND", `Capsule ${id} not found`);
  if (requestedScope !== undefined && src.scope !== requestedScope) throw fault("NOT_FOUND", `Capsule ${id} not found`);
  if (!allowedScopes.includes(src.scope)) throw fault("NOT_FOUND", `Capsule ${id} not found`);

  const short = toCapsuleShort(row);
  const parsed = JSON.parse(row.handoffJson) as { headline?: string; handoff: CapsuleHandoff };
  const classification = JSON.parse(row.classificationJson) as Capsule["classification"];

  const ptRows = db.client
    .select()
    .from(continuityPointsTable)
    .where(eq(continuityPointsTable.capsuleId, row.id))
    .orderBy(asc(continuityPointsTable.atMs), asc(continuityPointsTable.id))
    .limit(MAX_CAPSULE_POINTS)
    .all();

  const points: Point[] = [];
  const streamSet = new Set<string>();

  for (const pt of ptRows) {
    if (pt.status === "withdrawn") continue;
    const refs = db.client
      .select({ evidenceId: continuityEvidenceLinksTable.evidenceId })
      .from(continuityEvidenceLinksTable)
      .where(and(eq(continuityEvidenceLinksTable.targetKind, "point"), eq(continuityEvidenceLinksTable.targetId, pt.id)))
      .all()
      .map((r) => r.evidenceId);
    if (refs.length === 0) continue;

    points.push({
      id: pt.id,
      kind: pt.kind as PointKind,
      text: pt.body,
      at: pt.atMs,
      actor: pt.actor as Actor,
      refs,
      fact: pt.factJson ? (JSON.parse(pt.factJson) as Fact) : null,
      status: pt.status as PointStatus,
    });

    const wsLinks = db.client
      .select({ streamId: continuityWorkstreamLinksTable.streamId })
      .from(continuityWorkstreamLinksTable)
      .where(
        and(
          eq(continuityWorkstreamLinksTable.kind, "point"),
          eq(continuityWorkstreamLinksTable.ref, pt.id),
          inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
        ),
      )
      .all();
    for (const l of wsLinks) streamSet.add(l.streamId);
  }

  return {
    ...short,
    classification,
    handoff: parsed.handoff,
    points,
    streams: [...streamSet].slice(0, 64),
  };
}
