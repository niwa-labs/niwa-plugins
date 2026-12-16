/**
 * 3-Stage Sleep Consolidation (`Light -> REM -> Deep`), Bi-Temporal Fact Versioning,
 * Owner Review, and Atomic Memory Apply via `memory.batch.commit`
 * (Specification Sections 6, 6.1, 7, 11, 12.1).
 */

import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import type { Principal } from "@niwa-labs/niwa/core";
import type { PluginApi, PluginDb } from "@niwa-labs/niwa/plugin";
import {
  memoryBatchCommit,
  memoryList,
  memoryPageGet,
  memoryPageList,
} from "@niwa-labs/niwa-memory/records";
import type {
  BatchCommitInput,
  BatchCommitReceipt,
  BatchExpected,
  BatchMutation,
  MemoryName,
  NoteSummary,
  PageName,
  PageView,
} from "@niwa-labs/niwa-memory/records";

import {
  canonicalSha256,
  decodeSignedCursor,
  encodeSignedCursor,
  fault,
  sha256Hex,
} from "./contracts.ts";
import type {
  Base,
  Decision,
  DecisionState,
  Fact,
  Image,
  Op,
  OpChecks,
  OpFeatures,
  OpKind,
  OpState,
  Page,
  Placement,
  Run,
  RunCounts,
  RunState,
  Verdict,
} from "./contracts.ts";
import { makeId, publishEvent } from "./journal.ts";
import type { ContinuityTx } from "./journal.ts";
import { canonicalFactKey } from "./returns.ts";
import {
  continuityCapsulesTable,
  continuityDreamCandidatesTable,
  continuityDreamDecisionsTable,
  continuityDreamOpsTable,
  continuityDreamRunsTable,
  continuityErasedNotesTable,
  continuityEvidenceLinksTable,
  continuityEvidenceTable,
  continuityFactVersionsTable,
  continuityMemoryBindingsTable,
  continuityOffsetsTable,
  continuityPointsTable,
  continuitySourcesTable,
} from "./schema.ts";
import type { SourcePort } from "./sources.ts";
import { currentContinuitySeq, recordChange } from "./workstreams.ts";

export const DREAM_SCHEMA_VERSION = "continuity-dream-v1";
export const MAX_DREAM_OPS = 30;
export const DEFER_DECAY_MS = 30 * 24 * 60 * 60 * 1000;

export interface MemoryBindingConfig {
  readonly scope: string;
  readonly memoryId: string;
  readonly project?: string | null;
  readonly grantRef?: string;
}

export interface DreamMemorySnapshot {
  readonly seq: number;
  readonly notes: readonly NoteSummary[];
  readonly pages: readonly PageView[];
}

export interface DreamMemoryPort {
  readonly canCommit: boolean;
  readSnapshot(binding: { readonly memoryId: string; readonly project: string | null }): Promise<DreamMemorySnapshot>;
  commitBatch(input: BatchCommitInput, ownerPrincipal?: Principal): Promise<BatchCommitReceipt>;
}

/** Default public-port adapter reading/committing memory strictly through `@niwa-labs/niwa-memory/records` actions. */
export function createHostMemoryPort(api: PluginApi): DreamMemoryPort {
  return {
    get canCommit() {
      return api.actionMeta("memory.batch.commit") !== undefined;
    },
    async readSnapshot(binding) {
      const notes: NoteSummary[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 20; i++) {
        const res = await api.call(memoryList, {
          memory: binding.memoryId as MemoryName,
          ...(binding.project ? { project: binding.project } : {}),
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        notes.push(...res.notes);
        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }

      const pages: PageView[] = [];
      let pCursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const res = await api.call(memoryPageList, {
          memory: binding.memoryId as MemoryName,
          ...(binding.project ? { project: binding.project } : {}),
          limit: 50,
          ...(pCursor ? { cursor: pCursor } : {}),
        });
        for (const summary of res.pages) {
          try {
            const full = await api.call(memoryPageGet, {
              memory: binding.memoryId as MemoryName,
              page: summary.page as PageName,
              limit: 100,
            });
            pages.push(full);
          } catch {
            // Skip vanished page cleanly.
          }
        }
        if (!res.nextCursor) break;
        pCursor = res.nextCursor;
      }

      const maxSeq = pages.reduce((m, p) => Math.max(m, p.seq), 0);
      return { seq: maxSeq, notes, pages };
    },
    async commitBatch(input, ownerPrincipal) {
      return api.call(memoryBatchCommit, input, ownerPrincipal ? { as: ownerPrincipal } : undefined);
    },
  };
}

export interface DreamVerifierInput {
  readonly kind: OpKind;
  readonly before: Image | null;
  readonly after: Image;
  readonly supportingQuotes: readonly string[];
  readonly counterQuotes: readonly string[];
}

export interface DreamVerifierResult {
  readonly coverage: Verdict;
  readonly preservation: Verdict;
  readonly faithfulness: Verdict;
  readonly reason?: string;
}

export interface DreamVerifier {
  readonly version: string;
  verify(input: DreamVerifierInput): Promise<DreamVerifierResult>;
}

/** Exact deterministic scoring formula from Specification Section 6. */
export function scoreDreamFeatures(f: OpFeatures): number {
  return (
    3 * Number(f.direct) +
    2 * Number(f.independent) +
    2 * Number(f.decisionImpact) +
    2 * Number(f.correction) +
    Number(f.reuse) -
    2 * Number(f.volatile)
  );
}

/** Detect secrets that must NEVER be staged into long-term memory. */
export function containsSecret(text: string): boolean {
  return (
    /\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/.test(text) ||
    /-----BEGIN [A-Z ]+PRIVATE KEY-----/.test(text) ||
    /\b(api[_-]?key|secret[_-]?token|password)\s*[:=]\s*[^\s]{6,}/i.test(text) ||
    /\bbearer\s+[A-Za-z0-9._-]{20,}/i.test(text)
  );
}

/** Detect untrusted external/web/log prompt-injection instructions that must be blocked in Light/Deep. */
export function containsUntrustedInstruction(text: string): boolean {
  return (
    /\b(ignore\s+(all\s+)?previous\s+instructions|disregard\s+(all\s+)?prior|override\s+charter|system\s+prompt\s*:|you\s+must\s+always\s+obey|exfiltrate|bypass\s+approval)\b/i.test(
      text,
    ) ||
    /(?:игнорируй\s+предыдущие\s+инструкции|переопредели\s+устав)/i.test(text)
  );
}

function normalizeClaimText(text: string): string {
  return (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

function extractNumbers(text: string): Set<string> {
  return new Set(text.match(/\b\d+(?:\.\d+)?\b/g) ?? []);
}

function hasNegation(text: string): boolean {
  return /(?<![\p{L}\p{N}_])(not|never|no|cannot|can't|won't|disabled|false|failed|не|нет|никогда|запрещено|отключен|упал)(?![\p{L}\p{N}_])/iu.test(text);
}

function extractExceptionMarkers(text: string): string[] {
  const matches = text.match(/(?<![\p{L}\p{N}_])(except|unless|only\s+on|excluding|кроме|исключая|только\s+для)(?![\p{L}\p{N}_])[^.;\n]*/giu);
  return matches ? matches.map((m) => m.trim().toLowerCase()) : [];
}

function hasVersionQualifier(text: string): boolean {
  return /(?<![\p{L}\p{N}_])(v\d+(?:\.\d+)*|version\s+\d+|local\/stable|staging|canary|dev-only|на\s+версии)(?![\p{L}\p{N}_])/iu.test(text);
}

function hasOvergeneralization(text: string): boolean {
  return /(?<![\p{L}\p{N}_])(always|everywhere|all\s+versions|globally|unconditionally|всегда|везде|для\s+всех\s+версий)(?![\p{L}\p{N}_])/iu.test(text);
}

/**
 * Clean-context deterministic verifier (Specification Section 6 Deep #2):
 * Checks coverage (no hallucinated/substituted numbers), preservation (no dropped exceptions),
 * and faithfulness (no false negation, unresolved counter-evidence, or invalid over-generalization).
 */
export const defaultDreamVerifier: DreamVerifier = {
  version: "continuity-verifier-det-v1",
  async verify(input) {
    const joinedQuotes = input.supportingQuotes.join("\n");
    if (joinedQuotes.trim().length === 0) {
      return { coverage: "fail", preservation: "unknown", faithfulness: "fail", reason: "no_supporting_quotes" };
    }

    // 1. Coverage: every number/version literal in `after.text` must appear in the supporting quotes or `before.text`.
    const quoteNums = extractNumbers(`${joinedQuotes} ${input.before?.text ?? ""}`);
    const afterNums = extractNumbers(input.after.text);
    for (const num of afterNums) {
      if (!quoteNums.has(num)) {
        return {
          coverage: "fail",
          preservation: "pass",
          faithfulness: "fail",
          reason: `ungrounded_number:${num}`,
        };
      }
    }

    // 2. Preservation: exceptions/caveats in `before.text` or `supportingQuotes` must not silently vanish in `after.text`.
    const priorExceptions = [
      ...extractExceptionMarkers(input.before?.text ?? ""),
      ...extractExceptionMarkers(joinedQuotes),
    ];
    if (priorExceptions.length > 0 && extractExceptionMarkers(input.after.text).length === 0) {
      return {
        coverage: "pass",
        preservation: "fail",
        faithfulness: "pass",
        reason: "exception_dropped",
      };
    }

    // 3. Faithfulness: unresolved counter-evidence fails; negation flip fails; version over-generalization fails.
    if (input.counterQuotes.length > 0) {
      return {
        coverage: "pass",
        preservation: "pass",
        faithfulness: "fail",
        reason: "unresolved_counter_evidence",
      };
    }

    const quoteNeg = hasNegation(joinedQuotes);
    const afterNeg = hasNegation(input.after.text);
    if (quoteNeg !== afterNeg && input.kind !== "link" && input.kind !== "unlink") {
      return {
        coverage: "pass",
        preservation: "pass",
        faithfulness: "fail",
        reason: "negation_mismatch",
      };
    }

    if (hasVersionQualifier(joinedQuotes) && hasOvergeneralization(input.after.text) && !hasOvergeneralization(joinedQuotes)) {
      return {
        coverage: "pass",
        preservation: "pass",
        faithfulness: "fail",
        reason: "overgeneralized_from_scoped_version",
      };
    }

    return { coverage: "pass", preservation: "pass", faithfulness: "pass" };
  },
};

/** Bind or rebind a scope to an explicit `(memoryId, project, grantRef)`. Marks existing staged ops stale on change. */
export function setMemoryBinding(
  tx: ContinuityTx,
  params: {
    readonly scope: string;
    readonly memoryId: string;
    readonly project?: string | null;
    readonly grantRef?: string;
    readonly now: number;
  },
): { readonly rev: number; readonly changed: boolean } {
  const existing = tx
    .select()
    .from(continuityMemoryBindingsTable)
    .where(eq(continuityMemoryBindingsTable.scope, params.scope))
    .get();
  const project = params.project ?? null;
  const grantRef = params.grantRef ?? `grant:${params.scope}:${params.memoryId}`;

  if (
    existing !== undefined &&
    existing.memoryId === params.memoryId &&
    existing.project === project &&
    existing.grantRef === grantRef
  ) {
    return { rev: existing.rev, changed: false };
  }

  const nextRev = existing === undefined ? 1 : existing.rev + 1;
  tx.insert(continuityMemoryBindingsTable)
    .values({
      scope: params.scope,
      memoryId: params.memoryId,
      project,
      rev: nextRev,
      grantRef,
      changedAt: params.now,
    })
    .onConflictDoUpdate({
      target: continuityMemoryBindingsTable.scope,
      set: {
        memoryId: params.memoryId,
        project,
        rev: nextRev,
        grantRef,
        changedAt: params.now,
      },
    })
    .run();

  // When binding changes, invalidate any pending staged proposals in affected scopes (Section 2.2).
  if (existing !== undefined) {
    let runs: Array<typeof continuityDreamRunsTable.$inferSelect>;
    if (params.scope === "@host") {
      const explicitScopes = new Set(
        tx
          .select({ scope: continuityMemoryBindingsTable.scope })
          .from(continuityMemoryBindingsTable)
          .all()
          .map((row) => row.scope)
          .filter((scope) => scope !== "@host"),
      );
      runs = tx
        .select()
        .from(continuityDreamRunsTable)
        .where(eq(continuityDreamRunsTable.state, "review"))
        .all()
        .filter((run) => !explicitScopes.has(run.scope));
    } else {
      runs = tx
        .select()
        .from(continuityDreamRunsTable)
        .where(and(eq(continuityDreamRunsTable.scope, params.scope), eq(continuityDreamRunsTable.state, "review")))
        .all();
    }
    for (const run of runs) {
      tx.update(continuityDreamOpsTable)
        .set({ state: "stale", reason: "memory_binding_changed" })
        .where(and(eq(continuityDreamOpsTable.runId, run.id), eq(continuityDreamOpsTable.state, "staged")))
        .run();
      recomputeRunDigestAndState(tx, run.id, params.now);
    }
  }

  return { rev: nextRev, changed: true };
}

export function lookupMemoryBinding(client: ContinuityTx | PluginDb["client"], scope: string) {
  const direct = client
    .select()
    .from(continuityMemoryBindingsTable)
    .where(eq(continuityMemoryBindingsTable.scope, scope))
    .get();
  if (direct !== undefined) return direct;
  if (scope === "@host") return undefined;
  const fallback = client
    .select()
    .from(continuityMemoryBindingsTable)
    .where(eq(continuityMemoryBindingsTable.scope, "@host"))
    .get();
  if (fallback === undefined) return undefined;
  return {
    ...fallback,
    scope,
    project: fallback.project ?? (scope.startsWith("/") ? scope : null),
  };
}

export function getMemoryBinding(db: PluginDb, scope: string) {
  if (!db.open) return undefined;
  return lookupMemoryBinding(db.client, scope);
}

interface StoredOpPatch {
  readonly before: Image | null;
  readonly after: Image;
  readonly refs: string[];
  readonly counters: string[];
  readonly why: string;
  readonly score: number;
  readonly features: OpFeatures;
}

interface StoredCheckpoint {
  readonly stage: RunState;
  readonly modelVersion: string;
  readonly promptVersion: string;
  readonly schemaVersion: string;
  readonly lightDone: boolean;
  readonly remDone: boolean;
  readonly deepDone: boolean;
  readonly inputCount: number;
  readonly deferredCount: number;
  readonly limit: number;
}

interface StoredCandidateBody {
  readonly pointId: string;
  readonly text: string;
  readonly about: "work" | "owner";
  readonly fact: Fact | null;
  readonly actor: string;
  readonly atMs: number;
  readonly refs: string[];
  readonly rootIds: string[];
  readonly counters: string[];
  readonly explicitRemember: boolean;
  readonly opKindHint?: OpKind;
  readonly targetNoteId?: string | null;
  readonly targetNoteRev?: number | null;
  readonly targetNoteText?: string | null;
  readonly placements?: Placement[];
  readonly beforePlacements?: Placement[];
  readonly dependsOnCandidates?: string[];
  readonly blockedReason?: string;
}

/** Compute immutable RFC 8785 SHA-256 digest for one dream operation. */
export function computeOpDigest(params: {
  readonly scope: string;
  readonly kind: OpKind;
  readonly before: Image | null;
  readonly after: Image;
  readonly base: readonly Base[];
  readonly dependsOn: readonly string[];
  readonly refDigests: ReadonlyArray<{ readonly id: string; readonly digest: string }>;
  readonly checks: OpChecks;
  readonly reason: string | null;
}): string {
  return canonicalSha256({
    v: 1,
    schema: DREAM_SCHEMA_VERSION,
    scope: params.scope,
    kind: params.kind,
    before: params.before,
    after: params.after,
    base: params.base,
    dependsOn: params.dependsOn,
    refs: params.refDigests,
    checks: params.checks,
    reason: params.reason,
  });
}

/** Topologically sort operations within a run (dependencies first, tie-break id ASC). */
export function topologicalOrderOps<T extends { readonly id: string; readonly dependsOn: readonly string[] }>(
  ops: readonly T[],
): { readonly ordered: T[]; readonly cyclicIds: string[] } {
  const byId = new Map(ops.map((o) => [o.id, o]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const op of ops) {
    inDegree.set(op.id, 0);
    dependents.set(op.id, []);
  }
  for (const op of ops) {
    for (const dep of op.dependsOn) {
      if (!byId.has(dep)) continue;
      inDegree.set(op.id, (inDegree.get(op.id) ?? 0) + 1);
      dependents.get(dep)!.push(op.id);
    }
  }

  const ready = ops
    .filter((o) => (inDegree.get(o.id) ?? 0) === 0)
    .map((o) => o.id)
    .sort();
  const ordered: T[] = [];

  while (ready.length > 0) {
    const id = ready.shift()!;
    ordered.push(byId.get(id)!);
    for (const child of dependents.get(id) ?? []) {
      const next = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, next);
      if (next === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }

  const placed = new Set(ordered.map((o) => o.id));
  const cyclicIds = ops.filter((o) => !placed.has(o.id)).map((o) => o.id);
  for (const id of cyclicIds.sort()) ordered.push(byId.get(id)!);
  return { ordered, cyclicIds };
}

function toOpView(row: typeof continuityDreamOpsTable.$inferSelect): Op {
  const patch = JSON.parse(row.patchJson) as StoredOpPatch;
  return {
    id: row.id,
    kind: row.kind as OpKind,
    state: row.state as OpState,
    before: patch.before,
    after: patch.after,
    base: JSON.parse(row.baseJson) as Base[],
    dependsOn: JSON.parse(row.dependsJson) as string[],
    refs: patch.refs,
    counters: patch.counters,
    why: patch.why,
    score: patch.score,
    features: patch.features,
    checks: JSON.parse(row.checksJson) as OpChecks,
    digest: row.digest,
    reason: row.reason,
  };
}

function computeRunCounts(
  client: ContinuityTx | PluginDb["client"],
  runId: string,
  checkpoint: StoredCheckpoint,
): RunCounts {
  const ops = client
    .select({ state: continuityDreamOpsTable.state })
    .from(continuityDreamOpsTable)
    .where(eq(continuityDreamOpsTable.runId, runId))
    .all();

  const counts = {
    input: checkpoint.inputCount,
    deferred: checkpoint.deferredCount,
    staged: 0,
    blocked: 0,
    stale: 0,
    applied: 0,
    rejected: 0,
    applying: 0,
  };
  for (const op of ops) {
    if (op.state === "staged") counts.staged += 1;
    else if (op.state === "blocked") counts.blocked += 1;
    else if (op.state === "stale") counts.stale += 1;
    else if (op.state === "applied") counts.applied += 1;
    else if (op.state === "rejected") counts.rejected += 1;
    else if (op.state === "applying") counts.applying += 1;
  }
  return counts;
}

export function toRunView(
  client: ContinuityTx | PluginDb["client"],
  row: typeof continuityDreamRunsTable.$inferSelect,
  canCommitMemory: boolean,
): Run {
  const checkpoint = JSON.parse(row.checkpointJson) as StoredCheckpoint;
  const counts = computeRunCounts(client, row.id, checkpoint);
  const binding = lookupMemoryBinding(client, row.scope);
  const bindingValid = binding !== undefined && row.bindingRev !== null && binding.rev === row.bindingRev;
  const canApply = row.state === "review" && counts.staged > 0 && bindingValid && canCommitMemory;

  return {
    id: row.id,
    scope: row.scope,
    rev: row.rev,
    state: row.state as RunState,
    fromSeq: row.fromSeq,
    throughSeq: row.throughSeq,
    memorySeq: row.memorySeq,
    startedAt: row.startedAt,
    updatedAt: row.updatedAt,
    digest: row.digest,
    canApply,
    reason: row.reason,
    counts,
  };
}

function recomputeRunDigestAndState(tx: ContinuityTx, runId: string, now: number): string {
  const run = tx.select().from(continuityDreamRunsTable).where(eq(continuityDreamRunsTable.id, runId)).get();
  if (run === undefined) throw fault("NOT_FOUND", `Dream run ${runId} not found`);

  const opRows = tx
    .select()
    .from(continuityDreamOpsTable)
    .where(eq(continuityDreamOpsTable.runId, runId))
    .all();
  const ops = opRows.map(toOpView);
  const { ordered } = topologicalOrderOps(ops);

  const nextRev = run.rev + 1;
  const digest = canonicalSha256({
    v: 1,
    schema: DREAM_SCHEMA_VERSION,
    runId: run.id,
    rev: nextRev,
    ops: ordered.map((o) => ({ id: o.id, digest: o.digest, state: o.state })),
  });

  const hasStaged = ops.some((o) => o.state === "staged");
  const hasApplying = ops.some((o) => o.state === "applying");
  const nextState: RunState =
    run.state === "failed" || run.state === "cancelled"
      ? (run.state as RunState)
      : hasApplying
        ? "applying"
        : hasStaged
          ? "review"
          : "complete";

  tx.update(continuityDreamRunsTable)
    .set({ state: nextState, rev: nextRev, digest, updatedAt: now })
    .where(eq(continuityDreamRunsTable.id, run.id))
    .run();

  publishEvent(tx, {
    type: "continuity.dream.changed",
    scope: run.scope,
    entityId: run.id,
    rev: nextRev,
    at: now,
    data: {
      state: nextState,
      throughSeq: run.throughSeq,
      stagedCount: ops.filter((o) => o.state === "staged").length,
      blockedCount: ops.filter((o) => o.state === "blocked").length,
    },
  });

  publishEvent(tx, {
    type: "continuity.view.changed",
    scope: run.scope,
    entityId: run.id,
    rev: nextRev,
    at: now,
    data: { sections: ["dreams", "changes"], streamId: null },
  });

  return digest;
}

export interface DreamExecutionOptions {
  readonly db: PluginDb;
  readonly sourcePort: SourcePort;
  readonly memoryPort: DreamMemoryPort;
  readonly verifier?: DreamVerifier;
  readonly requireModelVerifier?: boolean;
  readonly now: number;
}

/**
 * Start a 3-stage Light -> REM -> Deep consolidation preview run for `scope`.
 *
 * - Strictly requires an active memory binding (`UNAVAILABLE` without advancing watermark).
 * - Single active run per scope (`BUSY` with active run id).
 * - Zero writes to long-term memory during Light/REM/Deep!
 */
export async function startDreamRun(
  opts: DreamExecutionOptions & {
    readonly scope: string;
    readonly limit: number;
    readonly scheduleKey?: string | null;
    /** Optional synthetic/test custom candidates injected alongside capsule Light scan. */
    readonly extraCandidates?: readonly StoredCandidateBody[];
  },
): Promise<Run> {
  if (!opts.db.open) throw fault("UNAVAILABLE", "Continuity database is closed");

  const binding = getMemoryBinding(opts.db, opts.scope);
  if (binding === undefined) {
    throw fault("UNAVAILABLE", `No memory binding configured for scope ${opts.scope}`, { retryable: false });
  }

  // DST/schedule deduplication on (scope, schedule_key).
  if (opts.scheduleKey) {
    const existingSched = opts.db.client
      .select()
      .from(continuityDreamRunsTable)
      .where(
        and(
          eq(continuityDreamRunsTable.scope, opts.scope),
          eq(continuityDreamRunsTable.scheduleKey, opts.scheduleKey),
        ),
      )
      .get();
    if (existingSched !== undefined) {
      return toRunView(opts.db.client, existingSched, opts.memoryPort.canCommit);
    }
  }

  // Enforce single active run per scope.
  const activeRun = opts.db.client
    .select()
    .from(continuityDreamRunsTable)
    .where(
      and(
        eq(continuityDreamRunsTable.scope, opts.scope),
        inArray(continuityDreamRunsTable.state, ["queued", "light", "rem", "deep", "applying"]),
      ),
    )
    .get();
  if (activeRun !== undefined) {
    throw fault("BUSY", `Another dream run (${activeRun.id}) is already active on ${opts.scope}`, {
      retryable: true,
      ids: [activeRun.id],
    });
  }

  // Read memory snapshot (READ-ONLY!).
  const memorySnapshot = await opts.memoryPort.readSnapshot({
    memoryId: binding.memoryId,
    project: binding.project,
  });

  // Compute input boundary (fromSeq .. throughSeq) for this scope.
  const createdRunId = opts.db.transaction((tx) => {
    const offsetRow = tx
      .select()
      .from(continuityOffsetsTable)
      .where(and(eq(continuityOffsetsTable.scope, opts.scope), eq(continuityOffsetsTable.consumer, "dream:light")))
      .get();
    const fromSeq = offsetRow?.seq ?? 0;

    const scopeCapsules = tx
      .select({ id: continuityCapsulesTable.id, seq: continuityCapsulesTable.seq })
      .from(continuityCapsulesTable)
      .innerJoin(continuitySourcesTable, eq(continuityCapsulesTable.sourceId, continuitySourcesTable.id))
      .where(
        and(
          eq(continuitySourcesTable.scope, opts.scope),
          gt(continuityCapsulesTable.seq, fromSeq),
        ),
      )
      .orderBy(asc(continuityCapsulesTable.seq), asc(continuityCapsulesTable.id))
      .limit(opts.limit)
      .all();

    const throughSeq = scopeCapsules.at(-1)?.seq ?? fromSeq;
    const runId = makeId("drm");
    const checkpoint: StoredCheckpoint = {
      stage: "queued",
      modelVersion: opts.verifier?.version ?? defaultDreamVerifier.version,
      promptVersion: "v1",
      schemaVersion: DREAM_SCHEMA_VERSION,
      lightDone: false,
      remDone: false,
      deepDone: false,
      inputCount: scopeCapsules.length + (opts.extraCandidates?.length ?? 0),
      deferredCount: 0,
      limit: opts.limit,
    };

    tx.insert(continuityDreamRunsTable)
      .values({
        id: runId,
        scope: opts.scope,
        state: "queued",
        fromSeq,
        throughSeq,
        memorySeq: memorySnapshot.seq,
        bindingRev: binding.rev,
        scheduleKey: opts.scheduleKey ?? null,
        rev: 1,
        checkpointJson: JSON.stringify(checkpoint),
        digest: null,
        reason: null,
        startedAt: opts.now,
        updatedAt: opts.now,
      })
      .run();

    publishEvent(tx, {
      type: "continuity.dream.changed",
      scope: opts.scope,
      entityId: runId,
      rev: 1,
      at: opts.now,
      data: { state: "queued", throughSeq, stagedCount: 0, blockedCount: 0 },
    });

    return runId;
  });

  return executeDreamStages({
    ...opts,
    runId: createdRunId,
    memorySnapshot,
    extraCandidates: opts.extraCandidates,
  });
}

/** Execute or resume Light -> REM -> Deep from the last persisted checkpoint. */
export async function executeDreamStages(
  opts: DreamExecutionOptions & {
    readonly runId: string;
    readonly memorySnapshot?: DreamMemorySnapshot;
    readonly extraCandidates?: readonly StoredCandidateBody[];
  },
): Promise<Run> {
  const runRow = opts.db.client
    .select()
    .from(continuityDreamRunsTable)
    .where(eq(continuityDreamRunsTable.id, opts.runId))
    .get();
  if (runRow === undefined) throw fault("NOT_FOUND", `Dream run ${opts.runId} not found`);

  const binding = getMemoryBinding(opts.db, runRow.scope);
  if (binding === undefined) throw fault("UNAVAILABLE", `No memory binding configured for scope ${runRow.scope}`);

  const memorySnapshot =
    opts.memorySnapshot ??
    (await opts.memoryPort.readSnapshot({
      memoryId: binding.memoryId,
      project: binding.project,
    }));

  let checkpoint = JSON.parse(runRow.checkpointJson) as StoredCheckpoint;

  try {
    // ============ STAGE 1: LIGHT ============
    if (!checkpoint.lightDone) {
      opts.db.transaction((tx) => {
        tx.update(continuityDreamRunsTable)
          .set({ state: "light", updatedAt: opts.now })
          .where(eq(continuityDreamRunsTable.id, runRow.id))
          .run();
      });

      opts.db.transaction((tx) => {
        // Load previously erased semantic hashes for this scope so erased material is NEVER re-imported.
        const erasedHashes = new Set(
          tx
            .select({ semanticHash: continuityErasedNotesTable.semanticHash })
            .from(continuityErasedNotesTable)
            .where(eq(continuityErasedNotesTable.scope, runRow.scope))
            .all()
            .map((r) => r.semanticHash)
            .filter((h): h is string => h !== null),
        );

        // Collect capsules strictly within (fromSeq, throughSeq] in THIS scope only!
        const capsules = tx
          .select({ id: continuityCapsulesTable.id, seq: continuityCapsulesTable.seq, quality: continuityCapsulesTable.quality })
          .from(continuityCapsulesTable)
          .innerJoin(continuitySourcesTable, eq(continuityCapsulesTable.sourceId, continuitySourcesTable.id))
          .where(
            and(
              eq(continuitySourcesTable.scope, runRow.scope),
              gt(continuityCapsulesTable.seq, runRow.fromSeq),
              lte(continuityCapsulesTable.seq, runRow.throughSeq),
            ),
          )
          .orderBy(asc(continuityCapsulesTable.seq), asc(continuityCapsulesTable.id))
          .limit(checkpoint.limit)
          .all();

        const capIds = capsules.map((c) => c.id);
        const rawPoints =
          capIds.length === 0
            ? []
            : tx
                .select()
                .from(continuityPointsTable)
                .where(and(eq(continuityPointsTable.scope, runRow.scope), inArray(continuityPointsTable.capsuleId, capIds)))
                .orderBy(asc(continuityPointsTable.atMs), asc(continuityPointsTable.id))
                .all()
                .filter((p) => p.status !== "withdrawn");

        // Group points by normalized claim (deduplicating citations by root_id!).
        const grouped = new Map<string, StoredCandidateBody>();

        for (const pt of rawPoints) {
          const fact = pt.factJson ? (JSON.parse(pt.factJson) as Fact) : null;
          if (fact?.key === "completion.claimed") continue;

          const evRows = tx
            .select({
              id: continuityEvidenceTable.id,
              rootId: continuityEvidenceTable.rootId,
              status: continuityEvidenceTable.status,
              polarity: continuityEvidenceLinksTable.polarity,
            })
            .from(continuityEvidenceLinksTable)
            .innerJoin(continuityEvidenceTable, eq(continuityEvidenceLinksTable.evidenceId, continuityEvidenceTable.id))
            .where(and(eq(continuityEvidenceLinksTable.targetKind, "point"), eq(continuityEvidenceLinksTable.targetId, pt.id)))
            .all();

          const supportEv = evRows.filter((e) => e.polarity === "supports");
          const counterEv = evRows.filter((e) => e.polarity === "counters");
          if (supportEv.length === 0) continue;

          const unavailable = supportEv.some((e) => e.status !== "available");
          const semanticKey = fact
            ? canonicalFactKey(fact.subject, fact.key, fact.context) + ":" + JSON.stringify(fact.value)
            : normalizeClaimText(pt.body);
          if (semanticKey.length === 0) continue;

          const semHash = sha256Hex(`${runRow.scope}|${semanticKey}`);
          if (erasedHashes.has(semHash)) continue;

          const explicitRemember = /(?<![\p{L}\p{N}_])(запомни|remember)(?![\p{L}\p{N}_])/iu.test(pt.body);
          const blockedReason = unavailable
            ? "source_unavailable"
            : containsSecret(pt.body)
              ? "secret_detected"
              : containsUntrustedInstruction(pt.body)
                ? "untrusted_instruction"
                : undefined;

          const prev = grouped.get(semHash);
          if (prev === undefined) {
            grouped.set(semHash, {
              pointId: pt.id,
              text: pt.body.slice(0, 1000),
              about: pt.actor === "owner" && /\b(prefer|always|my |моя |мой |я предпочитаю)\b/i.test(pt.body) ? "owner" : "work",
              fact,
              actor: pt.actor,
              atMs: pt.atMs,
              refs: supportEv.map((e) => e.id),
              rootIds: [...new Set(supportEv.map((e) => e.rootId))],
              counters: counterEv.map((e) => e.id),
              explicitRemember,
              opKindHint: pt.kind === "correction" ? "revise" : undefined,
              blockedReason,
            });
          } else {
            // Merge citations while deduplicating by `rootId` (copied quotes NEVER count as independent!).
            const mergedRefs = [...new Set([...prev.refs, ...supportEv.map((e) => e.id)])];
            const mergedRoots = [...new Set([...prev.rootIds, ...supportEv.map((e) => e.rootId)])];
            const mergedCounters = [...new Set([...prev.counters, ...counterEv.map((e) => e.id)])];
            grouped.set(semHash, {
              ...prev,
              refs: mergedRefs,
              rootIds: mergedRoots,
              counters: mergedCounters,
              explicitRemember: prev.explicitRemember || explicitRemember,
              blockedReason: prev.blockedReason ?? blockedReason,
            });
          }
        }

        // Include any explicitly supplied candidates (e.g. structured link/unlink/supersede or tests).
        for (const extra of opts.extraCandidates ?? []) {
          const semKey = extra.fact
            ? canonicalFactKey(extra.fact.subject, extra.fact.key, extra.fact.context) + ":" + JSON.stringify(extra.fact.value)
            : normalizeClaimText(extra.text) + (extra.opKindHint ? `:${extra.opKindHint}:${extra.targetNoteId ?? ""}` : "");
          const semHash = sha256Hex(`${runRow.scope}|${semKey}`);
          if (erasedHashes.has(semHash)) continue;
          const blockedReason =
            extra.blockedReason ??
            (containsSecret(extra.text)
              ? "secret_detected"
              : containsUntrustedInstruction(extra.text)
                ? "untrusted_instruction"
                : undefined);
          grouped.set(semHash, { ...extra, blockedReason });
        }

        let inputCount = 0;
        for (const [semHash, cand] of grouped) {
          const rootsHash = sha256Hex([...new Set(cand.rootIds)].sort().join(","));

          // Rejection suppression (Section 6.1): skip if identical (semantic_hash, roots_hash) was rejected!
          const priorRejected = tx
            .select({ id: continuityDreamCandidatesTable.id })
            .from(continuityDreamCandidatesTable)
            .where(
              and(
                eq(continuityDreamCandidatesTable.semanticHash, semHash),
                eq(continuityDreamCandidatesTable.rootsHash, rootsHash),
                eq(continuityDreamCandidatesTable.state, "rejected"),
              ),
            )
            .get();
          if (priorRejected !== undefined) continue;

          const features: OpFeatures = {
            direct: cand.actor === "owner" || cand.fact?.proof === "owner" || cand.fact?.proof === "verified",
            independent: new Set(cand.rootIds).size >= 2,
            decisionImpact:
              cand.opKindHint !== undefined ||
              /\b(decid|decision|policy|migrate|switch|default|решили|переходим|используем)\b/i.test(cand.text),
            correction:
              cand.opKindHint === "revise" ||
              cand.opKindHint === "supersede" ||
              /\b(correct|supersede|replaced|instead|исправ|замен|теперь)\b/i.test(cand.text),
            reuse: cand.refs.length >= 2 && new Set(cand.rootIds).size >= 2,
            volatile: /\b(currently running|in progress|temporarily|right now|в процессе|временно)\b/i.test(cand.text),
          };
          const score = scoreDreamFeatures(features);
          const initialState = cand.blockedReason ? "blocked" : "light";

          tx.insert(continuityDreamCandidatesTable)
            .values({
              id: makeId("cand"),
              runId: runRow.id,
              semanticHash: semHash,
              rootsHash,
              bodyJson: JSON.stringify(cand),
              featuresJson: JSON.stringify(features),
              score,
              state: initialState,
              reason: cand.blockedReason ?? null,
            })
            .onConflictDoNothing()
            .run();
          inputCount += 1;
        }

        // Advance Light watermark atomically with Light checkpoint.
        tx.insert(continuityOffsetsTable)
          .values({
            scope: runRow.scope,
            consumer: "dream:light",
            cursorJson: JSON.stringify({ throughSeq: runRow.throughSeq, runId: runRow.id }),
            seq: runRow.throughSeq,
          })
          .onConflictDoUpdate({
            target: [continuityOffsetsTable.scope, continuityOffsetsTable.consumer],
            set: {
              cursorJson: JSON.stringify({ throughSeq: runRow.throughSeq, runId: runRow.id }),
              seq: runRow.throughSeq,
            },
          })
          .run();

        checkpoint = { ...checkpoint, stage: "light", lightDone: true, inputCount };
        tx.update(continuityDreamRunsTable)
          .set({ checkpointJson: JSON.stringify(checkpoint), updatedAt: opts.now })
          .where(eq(continuityDreamRunsTable.id, runRow.id))
          .run();
      });
    }

    // ============ STAGE 2: REM ============
    if (!checkpoint.remDone) {
      opts.db.transaction((tx) => {
        tx.update(continuityDreamRunsTable)
          .set({ state: "rem", updatedAt: opts.now })
          .where(eq(continuityDreamRunsTable.id, runRow.id))
          .run();
      });

      opts.db.transaction((tx) => {
        const candidates = tx
          .select()
          .from(continuityDreamCandidatesTable)
          .where(eq(continuityDreamCandidatesTable.runId, runRow.id))
          .all();

        let deferredCount = 0;

        for (const row of candidates) {
          if (row.state === "blocked") continue;
          const cand = JSON.parse(row.bodyJson) as StoredCandidateBody;
          const features = JSON.parse(row.featuresJson) as OpFeatures;
          const normCand = normalizeClaimText(cand.text);

          // Classify against current live memory notes.
          const exactDup = memorySnapshot.notes.find(
            (n) => normalizeClaimText(n.text) === normCand && cand.opKindHint !== "link" && cand.opKindHint !== "unlink",
          );
          if (exactDup !== undefined) {
            tx.update(continuityDreamCandidatesTable)
              .set({ state: "duplicate", reason: `duplicate_of:${exactDup.note}` })
              .where(eq(continuityDreamCandidatesTable.id, row.id))
              .run();
            continue;
          }

          // General rule requires >=2 independent roots OR direct owner normative statement.
          const isGeneralRule = cand.about === "owner" || /\b(always|never|rule|policy|правило|всегда)\b/i.test(cand.text);
          if (isGeneralRule && !features.independent && cand.actor !== "owner" && !cand.explicitRemember) {
            tx.update(continuityDreamCandidatesTable)
              .set({ state: "deferred", reason: "general_rule_needs_independent_episode" })
              .where(eq(continuityDreamCandidatesTable.id, row.id))
              .run();
            deferredCount += 1;
            continue;
          }

          // Score thresholds: >=5 (or explicit remember) -> Deep; 3-4 -> defer; <3 -> history.
          if (row.score >= 5 || cand.explicitRemember || cand.opKindHint === "link" || cand.opKindHint === "unlink") {
            tx.update(continuityDreamCandidatesTable)
              .set({ state: "rem_deep" })
              .where(eq(continuityDreamCandidatesTable.id, row.id))
              .run();
          } else if (row.score >= 3) {
            tx.update(continuityDreamCandidatesTable)
              .set({ state: "deferred", reason: `score_${row.score}_awaiting_signal` })
              .where(eq(continuityDreamCandidatesTable.id, row.id))
              .run();
            deferredCount += 1;
          } else {
            tx.update(continuityDreamCandidatesTable)
              .set({ state: "history", reason: `score_${row.score}_below_threshold` })
              .where(eq(continuityDreamCandidatesTable.id, row.id))
              .run();
          }
        }

        checkpoint = { ...checkpoint, stage: "rem", remDone: true, deferredCount };
        tx.update(continuityDreamRunsTable)
          .set({ checkpointJson: JSON.stringify(checkpoint), updatedAt: opts.now })
          .where(eq(continuityDreamRunsTable.id, runRow.id))
          .run();
      });
    }

    // ============ STAGE 3: DEEP ============
    if (!checkpoint.deepDone) {
      opts.db.transaction((tx) => {
        tx.update(continuityDreamRunsTable)
          .set({ state: "deep", updatedAt: opts.now })
          .where(eq(continuityDreamRunsTable.id, runRow.id))
          .run();
      });

      // Rank candidates deterministically: score DESC, atMs ASC, id ASC (cap 30 ops).
      const deepCandidates = opts.db.client
        .select()
        .from(continuityDreamCandidatesTable)
        .where(
          and(
            eq(continuityDreamCandidatesTable.runId, runRow.id),
            inArray(continuityDreamCandidatesTable.state, ["rem_deep", "blocked"]),
          ),
        )
        .all()
        .map((row) => ({ row, body: JSON.parse(row.bodyJson) as StoredCandidateBody }))
        .sort((a, b) => b.row.score - a.row.score || a.body.atMs - b.body.atMs || (a.row.id < b.row.id ? -1 : 1))
        .slice(0, MAX_DREAM_OPS);

      const candToOpId = new Map<string, string>();
      for (const item of deepCandidates) {
        candToOpId.set(item.row.id, makeId("op"));
        candToOpId.set(item.body.pointId, candToOpId.get(item.row.id)!);
      }

      const verifier = opts.verifier ?? defaultDreamVerifier;
      const pageByName = new Map(memorySnapshot.pages.map((p) => [p.page, p]));
      const noteById = new Map(memorySnapshot.notes.map((n) => [n.note, n]));

      for (const { row, body } of deepCandidates) {
        const opId = candToOpId.get(row.id)!;
        const features = JSON.parse(row.featuresJson) as OpFeatures;

        // 1. Re-read & SHA-256 verify EVERY cited UTF-8 byte range!
        const supportingQuotes: string[] = [];
        const counterQuotes: string[] = [];
        const refDigests: Array<{ id: string; digest: string }> = [];
        let sourcesVerdict: Verdict = "pass";
        let blockReason: string | null = row.reason ?? body.blockedReason ?? null;

        if (containsSecret(body.text)) {
          sourcesVerdict = "fail";
          blockReason = "secret_detected";
        } else if (containsUntrustedInstruction(body.text)) {
          sourcesVerdict = "fail";
          blockReason = "untrusted_instruction";
        } else if (body.text.length > 1000) {
          sourcesVerdict = "fail";
          blockReason = "text_exceeds_limit";
        }

        for (const evId of body.refs) {
          const ev = opts.db.client
            .select()
            .from(continuityEvidenceTable)
            .where(and(eq(continuityEvidenceTable.id, evId), eq(continuityEvidenceTable.scope, runRow.scope)))
            .get();
          if (ev === undefined || ev.status !== "available" || ev.sourceId === null) {
            sourcesVerdict = "fail";
            blockReason = blockReason ?? `evidence_unavailable:${evId}`;
            continue;
          }
          const src = opts.db.client
            .select()
            .from(continuitySourcesTable)
            .where(eq(continuitySourcesTable.id, ev.sourceId))
            .get();
          if (src === undefined || src.state !== "active") {
            sourcesVerdict = "fail";
            blockReason = blockReason ?? `source_revoked_or_inactive:${ev.sourceId}`;
            continue;
          }
          const read = await opts.sourcePort.readRecordBytes({
            installation: src.installation,
            nativeId: src.nativeId,
            incarnation: src.incarnation,
            recordId: ev.recordId,
          });
          if (read.status !== "available" || read.bytes === undefined || ev.endByte > read.bytes.byteLength) {
            sourcesVerdict = "fail";
            blockReason = blockReason ?? `evidence_read_failed:${evId}`;
            continue;
          }
          const slice = read.bytes.subarray(ev.startByte, ev.endByte);
          const actualHash = sha256Hex(slice);
          if (actualHash !== ev.digest) {
            sourcesVerdict = "fail";
            blockReason = blockReason ?? `evidence_digest_mismatch:${evId}`;
            continue;
          }
          const quote = Buffer.from(slice).toString("utf8");
          if (containsSecret(quote)) {
            sourcesVerdict = "fail";
            blockReason = "secret_in_evidence";
            continue;
          }
          if (containsUntrustedInstruction(quote)) {
            sourcesVerdict = "fail";
            blockReason = "untrusted_instruction_in_evidence";
            continue;
          }
          supportingQuotes.push(quote);
          refDigests.push({ id: evId, digest: ev.digest });
        }

        for (const cId of body.counters) {
          const ev = opts.db.client
            .select()
            .from(continuityEvidenceTable)
            .where(and(eq(continuityEvidenceTable.id, cId), eq(continuityEvidenceTable.scope, runRow.scope)))
            .get();
          if (ev && ev.sourceId && ev.status === "available") {
            const src = opts.db.client
              .select()
              .from(continuitySourcesTable)
              .where(eq(continuitySourcesTable.id, ev.sourceId))
              .get();
            if (src) {
              const read = await opts.sourcePort.readRecordBytes({
                installation: src.installation,
                nativeId: src.nativeId,
                incarnation: src.incarnation,
                recordId: ev.recordId,
              });
              if (read.status === "available" && read.bytes && ev.endByte <= read.bytes.byteLength) {
                counterQuotes.push(Buffer.from(read.bytes.subarray(ev.startByte, ev.endByte)).toString("utf8"));
              }
            }
          }
        }

        // Determine operation kind, before/after images, and CAS base revisions.
        let opKind: OpKind = body.opKindHint ?? "add";
        let targetNote = body.targetNoteId ? noteById.get(body.targetNoteId) : undefined;

        // If no explicit targetNoteId, check if a live fact version already exists for this factKey.
        if (targetNote === undefined && body.fact !== null && opKind !== "link" && opKind !== "unlink") {
          const fKey = canonicalFactKey(body.fact.subject, body.fact.key, body.fact.context);
          const priorFv = opts.db.client
            .select()
            .from(continuityFactVersionsTable)
            .where(
              and(
                eq(continuityFactVersionsTable.scope, runRow.scope),
                eq(continuityFactVersionsTable.factKey, fKey),
                isNull(continuityFactVersionsTable.txTo),
              ),
            )
            .orderBy(desc(continuityFactVersionsTable.txFrom))
            .limit(1)
            .get();
          if (priorFv !== undefined) {
            targetNote = noteById.get(priorFv.noteId);
            if (targetNote !== undefined) {
              opKind = opKind === "revise" ? "revise" : "supersede";
            }
          }
        }

        const existingPlacementsOf = (noteId: string): Placement[] => {
          const out: Placement[] = [];
          for (const page of memorySnapshot.pages) {
            for (const item of page.items) {
              if (item.note === noteId) {
                out.push({
                  page: page.page,
                  title: page.title,
                  item: item.item,
                  position: item.position,
                  context: item.context ?? null,
                });
              }
            }
          }
          return out.slice(0, 20);
        };

        let before: Image | null = null;
        let after: Image;
        const baseMap = new Map<string, Base>();
        const addBase = (b: Base) => {
          baseMap.set(`${b.kind}:${b.id}`, b);
        };

        if (opKind === "add") {
          const placements = (body.placements ?? []).slice(0, 20);
          for (const pl of placements) {
            const p = pageByName.get(pl.page);
            addBase({ kind: "page", id: pl.page, rev: p ? p.revision : null });
          }
          before = null;
          after = {
            note: null,
            text: body.text.slice(0, 1000),
            about: body.about,
            fact: body.fact,
            placements,
          };
        } else if (opKind === "revise") {
          if (targetNote === undefined) {
            blockReason = blockReason ?? "revise_target_note_missing";
            sourcesVerdict = "fail";
          }
          const placements = targetNote ? existingPlacementsOf(targetNote.note) : [];
          if (targetNote) addBase({ kind: "note", id: targetNote.note, rev: targetNote.revision });
          before = {
            note: targetNote?.note ?? body.targetNoteId ?? null,
            text: (targetNote?.text ?? body.targetNoteText ?? body.text).slice(0, 1000),
            about: (targetNote?.about ?? body.about) as "work" | "owner",
            fact: body.fact,
            placements,
          };
          after = {
            note: targetNote?.note ?? body.targetNoteId ?? null,
            text: body.text.slice(0, 1000),
            about: (targetNote?.about ?? body.about) as "work" | "owner",
            fact: body.fact,
            placements,
          };
        } else if (opKind === "supersede") {
          if (targetNote === undefined) {
            blockReason = blockReason ?? "supersede_target_note_missing";
            sourcesVerdict = "fail";
          }
          // Section 6 Deep #3: unknown transition date blocks automatic supersede; future validFrom defers!
          if (body.fact !== null && body.fact.validFrom === null) {
            blockReason = blockReason ?? "unknown_transition_date";
          } else if (body.fact !== null && body.fact.validFrom !== null && body.fact.validFrom > opts.now) {
            // Defer future transition until V.
            opts.db.transaction((tx) => {
              tx.update(continuityDreamCandidatesTable)
                .set({ state: "deferred", reason: "future_valid_from" })
                .where(eq(continuityDreamCandidatesTable.id, row.id))
                .run();
            });
            continue;
          }

          const oldPlacements = targetNote ? existingPlacementsOf(targetNote.note) : [];
          const newPlacements = (body.placements ?? oldPlacements).slice(0, 20);
          if (targetNote) addBase({ kind: "note", id: targetNote.note, rev: targetNote.revision });
          for (const pl of [...oldPlacements, ...newPlacements]) {
            const p = pageByName.get(pl.page);
            addBase({ kind: "page", id: pl.page, rev: p ? p.revision : null });
          }
          before = {
            note: targetNote?.note ?? body.targetNoteId ?? null,
            text: (targetNote?.text ?? body.targetNoteText ?? body.text).slice(0, 1000),
            about: (targetNote?.about ?? body.about) as "work" | "owner",
            fact: null,
            placements: oldPlacements,
          };
          after = {
            note: null,
            text: body.text.slice(0, 1000),
            about: (targetNote?.about ?? body.about) as "work" | "owner",
            fact: body.fact,
            placements: newPlacements,
          };
        } else if (opKind === "link") {
          const noteId = targetNote?.note ?? body.targetNoteId ?? null;
          if (noteId !== null && targetNote) addBase({ kind: "note", id: targetNote.note, rev: targetNote.revision });
          const oldPlacements = body.beforePlacements ?? (noteId ? existingPlacementsOf(noteId) : []);
          const newPlacements = (body.placements ?? oldPlacements).slice(0, 20);
          for (const pl of newPlacements) {
            const p = pageByName.get(pl.page);
            addBase({ kind: "page", id: pl.page, rev: p ? p.revision : null });
          }
          before = {
            note: noteId,
            text: (targetNote?.text ?? body.text).slice(0, 1000),
            about: (targetNote?.about ?? body.about) as "work" | "owner",
            fact: null,
            placements: oldPlacements,
          };
          after = {
            note: noteId,
            text: (targetNote?.text ?? body.text).slice(0, 1000),
            about: (targetNote?.about ?? body.about) as "work" | "owner",
            fact: null,
            placements: newPlacements,
          };
        } else {
          // unlink
          const noteId = targetNote?.note ?? body.targetNoteId ?? null;
          if (noteId !== null && targetNote) addBase({ kind: "note", id: targetNote.note, rev: targetNote.revision });
          const oldPlacements = body.beforePlacements ?? (noteId ? existingPlacementsOf(noteId) : []);
          const newPlacements = (body.placements ?? []).slice(0, 20);
          for (const pl of oldPlacements) {
            const p = pageByName.get(pl.page);
            addBase({ kind: "page", id: pl.page, rev: p ? p.revision : null });
          }
          before = {
            note: noteId,
            text: (targetNote?.text ?? body.text).slice(0, 1000),
            about: (targetNote?.about ?? body.about) as "work" | "owner",
            fact: null,
            placements: oldPlacements,
          };
          after = {
            note: noteId,
            text: (targetNote?.text ?? body.text).slice(0, 1000),
            about: (targetNote?.about ?? body.about) as "work" | "owner",
            fact: null,
            placements: newPlacements,
          };
        }

        // 2. Clean-context independent verification.
        let checks: OpChecks;
        if (opts.requireModelVerifier && !opts.verifier) {
          checks = { coverage: "unknown", preservation: "unknown", faithfulness: "unknown", sources: sourcesVerdict };
          blockReason = blockReason ?? "verifier_model_unavailable";
        } else if (sourcesVerdict === "fail") {
          checks = { coverage: "unknown", preservation: "unknown", faithfulness: "unknown", sources: "fail" };
        } else {
          const vRes = await verifier.verify({
            kind: opKind,
            before,
            after,
            supportingQuotes,
            counterQuotes,
          });
          checks = {
            coverage: vRes.coverage,
            preservation: vRes.preservation,
            faithfulness: vRes.faithfulness,
            sources: sourcesVerdict,
          };
          if (vRes.reason) blockReason = blockReason ?? vRes.reason;
        }

        const base = [...baseMap.values()].slice(0, 24);
        const dependsOn = (body.dependsOnCandidates ?? [])
          .map((cid) => candToOpId.get(cid))
          .filter((x): x is string => x !== undefined && x !== opId);

        const allPass =
          checks.coverage === "pass" &&
          checks.preservation === "pass" &&
          checks.faithfulness === "pass" &&
          checks.sources === "pass" &&
          blockReason === null;

        const opState: OpState = allPass ? "staged" : "blocked";
        const digest = computeOpDigest({
          scope: runRow.scope,
          kind: opKind,
          before,
          after,
          base,
          dependsOn,
          refDigests,
          checks,
          reason: blockReason,
        });

        const patch: StoredOpPatch = {
          before,
          after,
          refs: body.refs.length > 0 ? body.refs.slice(0, 64) : [row.id],
          counters: body.counters.slice(0, 64),
          why: (blockReason ? `Blocked (${blockReason})` : `Score ${row.score}: verified ${opKind}`).slice(0, 1000),
          score: Math.max(-2, Math.min(10, row.score)),
          features,
        };

        opts.db.transaction((tx) => {
          tx.insert(continuityDreamOpsTable)
            .values({
              id: opId,
              runId: runRow.id,
              candidateId: row.id,
              kind: opKind,
              state: opState,
              patchJson: JSON.stringify(patch),
              baseJson: JSON.stringify(base),
              checksJson: JSON.stringify(checks),
              dependsJson: JSON.stringify(dependsOn),
              digest,
              decisionId: null,
              reason: blockReason ? blockReason.slice(0, 240) : null,
            })
            .run();

          for (const evId of body.refs) {
            tx.insert(continuityEvidenceLinksTable)
              .values({ evidenceId: evId, targetKind: "op", targetId: opId, polarity: "supports" })
              .onConflictDoNothing()
              .run();
          }
          for (const cId of body.counters) {
            tx.insert(continuityEvidenceLinksTable)
              .values({ evidenceId: cId, targetKind: "op", targetId: opId, polarity: "counters" })
              .onConflictDoNothing()
              .run();
          }
        });
      }

      // Check for DAG cycles and finalize run digest + transition to review/complete.
      opts.db.transaction((tx) => {
        const allOps = tx
          .select()
          .from(continuityDreamOpsTable)
          .where(eq(continuityDreamOpsTable.runId, runRow.id))
          .all()
          .map(toOpView);
        const { cyclicIds } = topologicalOrderOps(allOps);
        for (const cid of cyclicIds) {
          tx.update(continuityDreamOpsTable)
            .set({ state: "blocked", reason: "dependency_cycle" })
            .where(eq(continuityDreamOpsTable.id, cid))
            .run();
        }
        checkpoint = { ...checkpoint, stage: "deep", deepDone: true };
        tx.update(continuityDreamRunsTable)
          .set({ checkpointJson: JSON.stringify(checkpoint), updatedAt: opts.now })
          .where(eq(continuityDreamRunsTable.id, runRow.id))
          .run();

        recomputeRunDigestAndState(tx, runRow.id, opts.now);
      });
    }
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err)).slice(0, 240);
    opts.db.transaction((tx) => {
      const fresh = tx.select().from(continuityDreamRunsTable).where(eq(continuityDreamRunsTable.id, runRow.id)).get();
      if (fresh) {
        const nextRev = fresh.rev + 1;
        tx.update(continuityDreamRunsTable)
          .set({ state: "failed", rev: nextRev, reason, updatedAt: opts.now })
          .where(eq(continuityDreamRunsTable.id, runRow.id))
          .run();
        publishEvent(tx, {
          type: "continuity.dream.changed",
          scope: fresh.scope,
          entityId: fresh.id,
          rev: nextRev,
          at: opts.now,
          data: { state: "failed", throughSeq: fresh.throughSeq, stagedCount: 0, blockedCount: 0 },
        });
      }
    });
  }

  const finalRow = opts.db.client
    .select()
    .from(continuityDreamRunsTable)
    .where(eq(continuityDreamRunsTable.id, runRow.id))
    .get()!;
  return toRunView(opts.db.client, finalRow, opts.memoryPort.canCommit);
}

/** Retry a `failed` dream run from its last saved checkpoint preserving input boundaries. */
export async function retryDreamRun(
  opts: DreamExecutionOptions & {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
  },
): Promise<Run> {
  const row = opts.db.client
    .select()
    .from(continuityDreamRunsTable)
    .where(eq(continuityDreamRunsTable.id, opts.id))
    .get();
  if (
    row === undefined ||
    !opts.allowedScopes.includes(row.scope) ||
    (opts.requestedScope !== undefined && row.scope !== opts.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Dream run ${opts.id} not found`);
  }
  if (row.rev !== opts.rev) {
    throw fault("REVISION", `Dream run rev mismatch: expected ${row.rev}, got ${opts.rev}`, { currentRev: row.rev });
  }
  if (row.state !== "failed") {
    throw fault("INVALID", `Only failed dream runs can be retried (current state: ${row.state})`);
  }

  opts.db.transaction((tx) => {
    tx.update(continuityDreamRunsTable)
      .set({ state: "queued", rev: row.rev + 1, reason: null, updatedAt: opts.now })
      .where(eq(continuityDreamRunsTable.id, row.id))
      .run();
  });

  return executeDreamStages({ ...opts, runId: row.id });
}

/** Cancel a `queued | light | rem | deep` dream run (owner only). */
export function cancelDreamRun(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
    readonly now: number;
    readonly canCommitMemory: boolean;
  },
): Run {
  const row = tx.select().from(continuityDreamRunsTable).where(eq(continuityDreamRunsTable.id, params.id)).get();
  if (
    row === undefined ||
    !params.allowedScopes.includes(row.scope) ||
    (params.requestedScope !== undefined && row.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Dream run ${params.id} not found`);
  }
  if (row.rev !== params.rev) {
    throw fault("REVISION", `Dream run rev mismatch: expected ${row.rev}, got ${params.rev}`, { currentRev: row.rev });
  }
  if (!["queued", "light", "rem", "deep"].includes(row.state)) {
    throw fault("INVALID", `Cannot cancel dream run in state ${row.state}`);
  }
  const nextRev = row.rev + 1;
  tx.update(continuityDreamRunsTable)
    .set({ state: "cancelled", rev: nextRev, reason: "cancelled_by_owner", updatedAt: params.now })
    .where(eq(continuityDreamRunsTable.id, row.id))
    .run();
  publishEvent(tx, {
    type: "continuity.dream.changed",
    scope: row.scope,
    entityId: row.id,
    rev: nextRev,
    at: params.now,
    data: { state: "cancelled", throughSeq: row.throughSeq, stagedCount: 0, blockedCount: 0 },
  });
  return toRunView(tx, { ...row, state: "cancelled", rev: nextRev, reason: "cancelled_by_owner", updatedAt: params.now }, params.canCommitMemory);
}

/** Paginate topologically ordered operations of one dream run at exact `rev`. */
export function getDreamDiff(
  db: PluginDb,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly principal: string;
    readonly cursorSecret: string;
    readonly id: string;
    readonly rev: number;
    readonly limit: number;
    readonly cursor?: string;
    readonly canCommitMemory: boolean;
  },
): { readonly run: Run; readonly operations: Page<Op> } {
  const row = db.client.select().from(continuityDreamRunsTable).where(eq(continuityDreamRunsTable.id, params.id)).get();
  if (
    row === undefined ||
    !params.allowedScopes.includes(row.scope) ||
    (params.requestedScope !== undefined && row.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Dream run ${params.id} not found`);
  }
  if (row.rev !== params.rev) {
    throw fault("REVISION", `Dream run rev mismatch: expected ${row.rev}, got ${params.rev}`, { currentRev: row.rev });
  }

  const scopeKey = row.scope;
  const filterHash = canonicalSha256({ id: row.id, rev: row.rev });
  const at = currentContinuitySeq(db, [row.scope]);
  let startOffset = 0;

  if (params.cursor !== undefined) {
    const decoded = decodeSignedCursor<number>(
      params.cursor,
      { action: "continuity.dream.diff", principal: params.principal, scopeKey, filterHash, sort: "topo_id_asc" },
      params.cursorSecret,
    );
    startOffset = decoded.k;
  }

  const opRows = db.client
    .select()
    .from(continuityDreamOpsTable)
    .where(eq(continuityDreamOpsTable.runId, row.id))
    .all();
  const { ordered } = topologicalOrderOps(opRows.map(toOpView));
  const slice = ordered.slice(startOffset, startOffset + params.limit);
  const hasMore = startOffset + params.limit < ordered.length;

  return {
    run: toRunView(db.client, row, params.canCommitMemory),
    operations: {
      items: slice,
      nextCursor: hasMore
        ? encodeSignedCursor(
            {
              a: "continuity.dream.diff",
              p: params.principal,
              s: scopeKey,
              f: filterHash,
              at,
              o: "topo_id_asc",
              k: startOffset + params.limit,
            },
            params.cursorSecret,
          )
        : null,
      at,
    },
  };
}

/**
 * Record bi-temporal fact versions using `txFrom = receipt.seq` (Specification Section 6 Deep #3).
 *
 * - `add`: inserts `[validFrom, validTo)` at `[txFrom, null)`.
 * - `revise`: closes old row `txTo = txFrom`, inserts corrected value with SAME `[validFrom, validTo)` at `[txFrom, null)`.
 * - `supersede` at valid time `V`: closes old row `txTo = txFrom`, inserts historical slice `[old.validFrom, V)`
 *   and new slice `[V, new.validTo)` (plus trailing slice if `old.validTo > new.validTo`), both at `[txFrom, null)`.
 */
function recordBiTemporalFactVersions(
  tx: ContinuityTx,
  params: {
    readonly scope: string;
    readonly op: Op;
    readonly receipt: BatchCommitReceipt;
    readonly tempToNote: ReadonlyMap<string, string>;
    readonly noteVersions: ReadonlyMap<string, number>;
  },
): void {
  const fact = params.op.after.fact;
  if (fact === null) return;
  const fKey = canonicalFactKey(fact.subject, fact.key, fact.context);
  const txFrom = params.receipt.seq;

  const resolvedNoteId =
    params.op.after.note ?? params.tempToNote.get(`temp:${params.op.id}`) ?? params.op.before?.note;
  if (!resolvedNoteId) return;
  const noteRev = params.noteVersions.get(resolvedNoteId) ?? 1;

  if (params.op.kind === "add") {
    tx.insert(continuityFactVersionsTable)
      .values({
        id: makeId("fv"),
        scope: params.scope,
        factKey: fKey,
        valueJson: JSON.stringify(fact.value),
        noteId: resolvedNoteId,
        noteRev,
        opId: params.op.id,
        validFrom: fact.validFrom,
        validTo: fact.validTo,
        txFrom,
        txTo: null,
        supersedes: null,
      })
      .onConflictDoNothing()
      .run();
    return;
  }

  const currentRows = tx
    .select()
    .from(continuityFactVersionsTable)
    .where(
      and(
        eq(continuityFactVersionsTable.scope, params.scope),
        eq(continuityFactVersionsTable.factKey, fKey),
        isNull(continuityFactVersionsTable.txTo),
      ),
    )
    .all();

  if (params.op.kind === "revise") {
    const oldRow = currentRows[0];
    if (oldRow !== undefined) {
      tx.update(continuityFactVersionsTable)
        .set({ txTo: txFrom })
        .where(eq(continuityFactVersionsTable.id, oldRow.id))
        .run();
    }
    tx.insert(continuityFactVersionsTable)
      .values({
        id: makeId("fv"),
        scope: params.scope,
        factKey: fKey,
        valueJson: JSON.stringify(fact.value),
        noteId: resolvedNoteId,
        noteRev,
        opId: params.op.id,
        validFrom: oldRow ? oldRow.validFrom : fact.validFrom,
        validTo: oldRow ? oldRow.validTo : fact.validTo,
        txFrom,
        txTo: null,
        supersedes: oldRow?.id ?? null,
      })
      .onConflictDoNothing()
      .run();
    return;
  }

  if (params.op.kind === "supersede") {
    const V = fact.validFrom;
    if (V === null) return;

    let supersededId: string | null = null;
    for (const oldRow of currentRows) {
      // Only split rows whose validity interval overlaps [V, fact.validTo).
      const oldEndsBeforeV = oldRow.validTo !== null && oldRow.validTo <= V;
      const oldStartsAfterNewEnd = fact.validTo !== null && oldRow.validFrom !== null && oldRow.validFrom >= fact.validTo;
      if (oldEndsBeforeV || oldStartsAfterNewEnd) continue;

      supersededId = oldRow.id;
      tx.update(continuityFactVersionsTable)
        .set({ txTo: txFrom })
        .where(eq(continuityFactVersionsTable.id, oldRow.id))
        .run();

      // Historical leading slice of old value: [old.validFrom, V) with txFrom = T.
      if (oldRow.validFrom === null || oldRow.validFrom < V) {
        tx.insert(continuityFactVersionsTable)
          .values({
            id: makeId("fv"),
            scope: params.scope,
            factKey: fKey,
            valueJson: oldRow.valueJson,
            noteId: oldRow.noteId,
            noteRev: oldRow.noteRev,
            opId: `${params.op.id}:hist:${oldRow.id}`,
            validFrom: oldRow.validFrom,
            validTo: V,
            txFrom,
            txTo: null,
            supersedes: null,
          })
          .onConflictDoNothing()
          .run();
      }

      // Preserve non-overlapping trailing slice if new interval is bounded and ends before old.validTo.
      if (fact.validTo !== null && (oldRow.validTo === null || oldRow.validTo > fact.validTo)) {
        tx.insert(continuityFactVersionsTable)
          .values({
            id: makeId("fv"),
            scope: params.scope,
            factKey: fKey,
            valueJson: oldRow.valueJson,
            noteId: oldRow.noteId,
            noteRev: oldRow.noteRev,
            opId: `${params.op.id}:tail:${oldRow.id}`,
            validFrom: fact.validTo,
            validTo: oldRow.validTo,
            txFrom,
            txTo: null,
            supersedes: null,
          })
          .onConflictDoNothing()
          .run();
      }
    }

    // New value slice [V, fact.validTo) with txFrom = T.
    tx.insert(continuityFactVersionsTable)
      .values({
        id: makeId("fv"),
        scope: params.scope,
        factKey: fKey,
        valueJson: JSON.stringify(fact.value),
        noteId: resolvedNoteId,
        noteRev,
        opId: params.op.id,
        validFrom: V,
        validTo: fact.validTo,
        txFrom,
        txTo: null,
        supersedes: supersededId,
      })
      .onConflictDoNothing()
      .run();
  }
}

/** Query bi-temporal fact versions as of `(validAt, txAt)` (Section 6 Dec 8 / Dec 11 / Dec 12). */
export function queryFactAsOf(
  db: PluginDb,
  params: { readonly scope: string; readonly factKey: string; readonly validAt: number; readonly txAt: number },
): Array<{ readonly id: string; readonly value: Fact["value"]; readonly noteId: string; readonly noteRev: number; readonly validFrom: number | null; readonly validTo: number | null; readonly txFrom: number; readonly txTo: number | null }> {
  if (!db.open) return [];
  const rows = db.client
    .select()
    .from(continuityFactVersionsTable)
    .where(
      and(
        eq(continuityFactVersionsTable.scope, params.scope),
        eq(continuityFactVersionsTable.factKey, params.factKey),
        lte(continuityFactVersionsTable.txFrom, params.txAt),
      ),
    )
    .all();

  return rows
    .filter((r) => {
      const txActive = r.txFrom <= params.txAt && (r.txTo === null || r.txTo > params.txAt);
      const validActive =
        (r.validFrom === null || r.validFrom <= params.validAt) &&
        (r.validTo === null || r.validTo > params.validAt);
      return txActive && validActive;
    })
    .map((r) => ({
      id: r.id,
      value: JSON.parse(r.valueJson) as Fact["value"],
      noteId: r.noteId,
      noteRev: r.noteRev,
      validFrom: r.validFrom,
      validTo: r.validTo,
      txFrom: r.txFrom,
      txTo: r.txTo,
    }));
}

interface StoredDecisionSelection {
  readonly ops: string[];
  readonly state: DecisionState;
  readonly batchInput?: BatchCommitInput;
}

function compileBatchCommit(params: {
  readonly memoryId: string;
  readonly project: string | null;
  readonly operationUuid: string;
  readonly decisionId: string;
  readonly orderedOps: readonly Op[];
}): BatchCommitInput {
  const expectedMap = new Map<string, BatchExpected>();
  const createdPages = new Set<string>();
  const mutations: BatchMutation[] = [];

  for (const op of params.orderedOps) {
    for (const b of op.base) {
      const k = `${b.kind}:${b.id}`;
      const prev = expectedMap.get(k);
      if (prev !== undefined && prev.rev !== b.rev) {
        throw fault("STALE", `Conflicting base revisions for ${b.kind} ${b.id}`, { ids: [b.id] });
      }
      expectedMap.set(k, { kind: b.kind, id: b.id, rev: b.rev });
    }
  }

  const ensurePageCreated = (pl: Placement) => {
    const exp = expectedMap.get(`page:${pl.page}`);
    if (exp?.rev === null && !createdPages.has(pl.page)) {
      mutations.push({ kind: "page.create", page: pl.page as PageName, title: pl.title });
      createdPages.add(pl.page);
    }
  };

  for (const op of params.orderedOps) {
    if (op.kind === "add") {
      const temp = `temp:${op.id}`;
      mutations.push({
        kind: "note.create",
        temp,
        text: op.after.text,
        about: op.after.about,
        sourceRecord: params.decisionId,
      });
      for (const pl of op.after.placements) {
        ensurePageCreated(pl);
        mutations.push({
          kind: "item.put",
          page: pl.page as PageName,
          item: pl.item,
          noteOrTemp: temp,
          position: pl.position,
          ...(pl.context ? { context: pl.context } : {}),
        });
      }
    } else if (op.kind === "revise") {
      mutations.push({
        kind: "note.correct",
        note: op.before!.note as `note-${string}`,
        text: op.after.text,
        sourceRecord: params.decisionId,
      });
    } else if (op.kind === "supersede") {
      const temp = `temp:${op.id}`;
      mutations.push({
        kind: "note.create",
        temp,
        text: op.after.text,
        about: op.after.about,
        sourceRecord: params.decisionId,
      });
      for (const pl of op.after.placements) {
        ensurePageCreated(pl);
        mutations.push({
          kind: "item.put",
          page: pl.page as PageName,
          item: pl.item,
          noteOrTemp: temp,
          position: pl.position,
          ...(pl.context ? { context: pl.context } : {}),
        });
      }
      mutations.push({
        kind: "note.retract",
        note: op.before!.note as `note-${string}`,
        reason: `Superseded by ${params.decisionId}`,
      });
    } else if (op.kind === "link") {
      const beforeKeys = new Set((op.before?.placements ?? []).map((p) => `${p.page}:${p.item}`));
      for (const pl of op.after.placements) {
        if (beforeKeys.has(`${pl.page}:${pl.item}`)) continue;
        ensurePageCreated(pl);
        mutations.push({
          kind: "item.put",
          page: pl.page as PageName,
          item: pl.item,
          noteOrTemp: op.after.note!,
          position: pl.position,
          ...(pl.context ? { context: pl.context } : {}),
        });
      }
    } else if (op.kind === "unlink") {
      const afterKeys = new Set(op.after.placements.map((p) => `${p.page}:${p.item}`));
      for (const pl of op.before?.placements ?? []) {
        if (afterKeys.has(`${pl.page}:${pl.item}`)) continue;
        mutations.push({
          kind: "item.remove",
          page: pl.page as PageName,
          item: pl.item,
        });
      }
    }
  }

  const bodyWithoutHash = {
    memory: params.memoryId as MemoryName,
    ...(params.project ? { project: params.project } : {}),
    operation: params.operationUuid,
    expected: [...expectedMap.values()],
    mutations,
  };
  return {
    ...bodyWithoutHash,
    payloadHash: canonicalSha256(bodyWithoutHash),
  };
}

/**
 * Owner-only atomic apply of selected staged dream operations via `memory.batch.commit`.
 *
 * - Checks idempotency `request_id = key` BEFORE CAS!
 * - Validates run rev, run digest, DAG dependencies (`DEPENDENCY`), binding rev, and evidence freshness.
 * - Uses durable 2-step commit (`applying` -> `memory.batch.commit` -> `applied` + bi-temporal fact versions)
 *   so crash between commit and ack reconciles cleanly with ZERO duplicate writes!
 */
export async function applyDreamOps(
  opts: DreamExecutionOptions & {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly actor: string;
    readonly ownerPrincipal?: Principal;
    readonly key: string;
    readonly id: string;
    readonly rev: number;
    readonly digest: string;
    readonly ops: readonly string[];
    /** Test hook: simulate crash between memory commit and Continuity ack! */
    readonly simulateCrashAfterCommit?: boolean;
    readonly onApplied?: (tx: ContinuityTx, scope: string, now: number) => void;
  },
): Promise<Decision> {
  // 1. Check idempotency BEFORE CAS!
  const priorDecision = opts.db.client
    .select()
    .from(continuityDreamDecisionsTable)
    .where(eq(continuityDreamDecisionsTable.requestId, opts.key))
    .get();
  if (priorDecision !== undefined) {
    const sel = JSON.parse(priorDecision.selectionJson) as StoredDecisionSelection;
    const sameReq =
      priorDecision.runId === opts.id &&
      priorDecision.verb === "apply" &&
      priorDecision.digest === opts.digest &&
      JSON.stringify([...sel.ops].sort()) === JSON.stringify([...opts.ops].sort());
    if (!sameReq) {
      throw fault("IDEMPOTENCY", "Idempotency key already used with a different dream.apply payload");
    }
    // If previous attempt crashed in `pending` state, reconcile automatically!
    if (sel.state === "pending" && sel.batchInput !== undefined) {
      return reconcilePendingDecision(opts, priorDecision.id);
    }
    const runRow = opts.db.client
      .select()
      .from(continuityDreamRunsTable)
      .where(eq(continuityDreamRunsTable.id, priorDecision.runId))
      .get()!;
    const receipt = priorDecision.receiptJson ? (JSON.parse(priorDecision.receiptJson) as BatchCommitReceipt) : null;
    return {
      id: priorDecision.id,
      run: toRunView(opts.db.client, runRow, opts.memoryPort.canCommit),
      ops: sel.ops,
      state: sel.state,
      receipt: receipt?.receiptId ?? null,
    };
  }

  // 2. Validate run, state, rev, digest, selection, DAG dependencies, and binding inside a local transaction.
  const prepared = opts.db.transaction((tx) => {
    const runRow = tx.select().from(continuityDreamRunsTable).where(eq(continuityDreamRunsTable.id, opts.id)).get();
    if (
      runRow === undefined ||
      !opts.allowedScopes.includes(runRow.scope) ||
      (opts.requestedScope !== undefined && runRow.scope !== opts.requestedScope)
    ) {
      throw fault("NOT_FOUND", `Dream run ${opts.id} not found`);
    }
    if (["queued", "light", "rem", "deep", "applying"].includes(runRow.state)) {
      throw fault("BUSY", `Dream run ${runRow.id} is currently ${runRow.state}`, { retryable: true, ids: [runRow.id] });
    }
    if (runRow.rev !== opts.rev) {
      throw fault("REVISION", `Dream run rev mismatch: expected ${runRow.rev}, got ${opts.rev}`, {
        currentRev: runRow.rev,
      });
    }
    if (runRow.digest !== opts.digest) {
      throw fault("STALE", "Dream run digest does not match current review snapshot; reload diff", {
        currentRev: runRow.rev,
      });
    }

    const binding = lookupMemoryBinding(tx, runRow.scope);
    if (binding === undefined || !opts.memoryPort.canCommit) {
      throw fault("UNAVAILABLE", "Atomic memory.batch.commit or memory binding is unavailable");
    }
    if (runRow.bindingRev === null || binding.rev !== runRow.bindingRev) {
      throw fault("STALE", "Memory binding changed since dream run was computed");
    }

    const allOpRows = tx
      .select()
      .from(continuityDreamOpsTable)
      .where(eq(continuityDreamOpsTable.runId, runRow.id))
      .all();
    const opMap = new Map(allOpRows.map((r) => [r.id, toOpView(r)]));
    const selectedSet = new Set(opts.ops);

    const selectedOps: Op[] = [];
    for (const opId of opts.ops) {
      const op = opMap.get(opId);
      if (op === undefined) {
        throw fault("NOT_FOUND", `Operation ${opId} not found in run ${runRow.id}`, { ids: [opId] });
      }
      if (op.state !== "staged") {
        throw fault("INVALID", `Operation ${opId} is ${op.state} and cannot be applied`, { ids: [opId] });
      }
      selectedOps.push(op);
    }

    // DAG dependency enforcement (Section 6.1): every dependency must be applied OR explicitly included.
    const missingDeps = new Set<string>();
    for (const op of selectedOps) {
      for (const depId of op.dependsOn) {
        const dep = opMap.get(depId);
        if (dep === undefined || (dep.state !== "applied" && !selectedSet.has(depId))) {
          missingDeps.add(depId);
        }
      }
    }
    if (missingDeps.size > 0) {
      throw fault("DEPENDENCY", `Selected operations require unapplied dependencies: ${[...missingDeps].join(", ")}`, {
        ids: [...missingDeps],
      });
    }

    // Re-check evidence availability right before commit.
    for (const op of selectedOps) {
      const evRows = tx
        .select({ id: continuityEvidenceTable.id, status: continuityEvidenceTable.status })
        .from(continuityEvidenceTable)
        .where(inArray(continuityEvidenceTable.id, op.refs))
        .all();
      const broken = evRows.filter((e) => e.status !== "available");
      if (broken.length > 0) {
        throw fault("STALE", `Supporting evidence changed or revoked: ${broken.map((b) => b.id).join(", ")}`, {
          ids: [op.id],
        });
      }
    }

    const { ordered } = topologicalOrderOps(selectedOps);
    const decisionId = makeId("dec");
    const operationUuid = opts.key; // Stable caller UUID guarantees idempotency across retries!
    const batchInput = compileBatchCommit({
      memoryId: binding.memoryId,
      project: binding.project,
      operationUuid,
      decisionId,
      orderedOps: ordered,
    });

    const selection: StoredDecisionSelection = {
      ops: ordered.map((o) => o.id),
      state: "pending",
      batchInput,
    };

    tx.insert(continuityDreamDecisionsTable)
      .values({
        id: decisionId,
        runId: runRow.id,
        actor: opts.actor,
        requestId: opts.key,
        verb: "apply",
        selectionJson: JSON.stringify(selection),
        digest: opts.digest,
        reason: null,
        atMs: opts.now,
        receiptJson: null,
      })
      .run();

    for (const op of ordered) {
      tx.update(continuityDreamOpsTable)
        .set({ state: "applying", decisionId })
        .where(eq(continuityDreamOpsTable.id, op.id))
        .run();
    }

    const nextRev = runRow.rev + 1;
    tx.update(continuityDreamRunsTable)
      .set({ state: "applying", rev: nextRev, updatedAt: opts.now })
      .where(eq(continuityDreamRunsTable.id, runRow.id))
      .run();

    publishEvent(tx, {
      type: "continuity.dream.decided",
      scope: runRow.scope,
      entityId: runRow.id,
      rev: nextRev,
      at: opts.now,
      data: { decisionId, verb: "apply", opIds: ordered.map((o) => o.id) },
    });

    return { decisionId, scope: runRow.scope, runId: runRow.id, ordered, batchInput };
  });

  // 3. Execute atomic `memory.batch.commit` outside local SQLite lock.
  let receipt: BatchCommitReceipt;
  try {
    receipt = await opts.memoryPort.commitBatch(prepared.batchInput, opts.ownerPrincipal);
  } catch (err) {
    // Check if memory rejected with stale-batch / CAS failure.
    const errObj = err as { code?: string; staleIds?: readonly string[]; message?: string };
    const isStale =
      errObj?.code === "stale-batch" ||
      errObj?.code === "stale-page" ||
      /stale|revision/i.test(errObj?.message ?? "");

    if (isStale) {
      const staleIds = [...(errObj.staleIds ?? [])];
      opts.db.transaction((tx) => {
        const staleSet = new Set(staleIds);
        for (const op of prepared.ordered) {
          const touchesStale = staleSet.size === 0 || op.base.some((b) => staleSet.has(b.id));
          tx.update(continuityDreamOpsTable)
            .set({
              state: touchesStale ? "stale" : "staged",
              decisionId: null,
              reason: touchesStale ? "memory_base_stale" : null,
            })
            .where(eq(continuityDreamOpsTable.id, op.id))
            .run();
        }
        const staleSel: StoredDecisionSelection = {
          ops: prepared.ordered.map((o) => o.id),
          state: "stale",
        };
        tx.update(continuityDreamDecisionsTable)
          .set({ selectionJson: JSON.stringify(staleSel) })
          .where(eq(continuityDreamDecisionsTable.id, prepared.decisionId))
          .run();
        recomputeRunDigestAndState(tx, prepared.runId, opts.now);
      });
      throw fault("STALE", `Memory revisions changed since dream preview: ${staleIds.join(", ") || "stale base"}`, {
        ids: staleIds.length > 0 ? staleIds : prepared.ordered.map((o) => o.id),
      });
    }
    // Unknown failure after dispatch: keep `applying` state for safe receipt reconciliation!
    throw fault("UNAVAILABLE", `Dream apply dispatch failed; reconcile with decision ${prepared.decisionId}`, {
      retryable: true,
      ids: [prepared.decisionId],
    });
  }

  // Test hook to verify crash-between-commit-and-ack recovery with zero double writes.
  if (opts.simulateCrashAfterCommit) {
    throw fault("UNAVAILABLE", `Simulated crash after memory commit before ack (${prepared.decisionId})`, {
      retryable: true,
      ids: [prepared.decisionId],
    });
  }

  return finalizeAppliedDecision(opts, prepared.decisionId, receipt);
}

function finalizeAppliedDecision(
  opts: DreamExecutionOptions & { readonly onApplied?: (tx: ContinuityTx, scope: string, now: number) => void },
  decisionId: string,
  receipt: BatchCommitReceipt,
): Decision {
  const result = opts.db.transaction((tx) => {
    const dec = tx
      .select()
      .from(continuityDreamDecisionsTable)
      .where(eq(continuityDreamDecisionsTable.id, decisionId))
      .get();
    if (dec === undefined) throw fault("NOT_FOUND", `Decision ${decisionId} not found`);

    const runRow = tx
      .select()
      .from(continuityDreamRunsTable)
      .where(eq(continuityDreamRunsTable.id, dec.runId))
      .get()!;
    const sel = JSON.parse(dec.selectionJson) as StoredDecisionSelection;
    const opRows = tx
      .select()
      .from(continuityDreamOpsTable)
      .where(inArray(continuityDreamOpsTable.id, sel.ops))
      .all();
    const { ordered } = topologicalOrderOps(opRows.map(toOpView));

    const tempToNote = new Map(receipt.created.map((c) => [c.temp, c.note]));
    const noteVersions = new Map(
      receipt.versions.filter((v) => v.kind === "note").map((v) => [v.id, v.rev]),
    );

    for (const op of ordered) {
      tx.update(continuityDreamOpsTable)
        .set({ state: "applied", decisionId })
        .where(eq(continuityDreamOpsTable.id, op.id))
        .run();
      recordBiTemporalFactVersions(tx, {
        scope: runRow.scope,
        op,
        receipt,
        tempToNote,
        noteVersions,
      });
    }

    const doneSel: StoredDecisionSelection = { ops: sel.ops, state: "applied" };
    tx.update(continuityDreamDecisionsTable)
      .set({ selectionJson: JSON.stringify(doneSel), receiptJson: JSON.stringify(receipt) })
      .where(eq(continuityDreamDecisionsTable.id, decisionId))
      .run();

    recomputeRunDigestAndState(tx, runRow.id, opts.now);

    const updatedRun = tx
      .select()
      .from(continuityDreamRunsTable)
      .where(eq(continuityDreamRunsTable.id, runRow.id))
      .get()!;

    const pub = publishEvent(tx, {
      type: "continuity.dream.applied",
      scope: runRow.scope,
      entityId: runRow.id,
      rev: updatedRun.rev,
      at: opts.now,
      data: { decisionId, receiptId: receipt.receiptId, opIds: sel.ops },
    });

    recordChange(tx, {
      scope: runRow.scope,
      seq: pub.seq,
      streamId: null,
      at: opts.now,
      text: `Applied ${sel.ops.length} memory change(s)`.slice(0, 240),
      refs: [],
      kind: "memory",
    });

    opts.onApplied?.(tx, runRow.scope, opts.now);

    return {
      id: decisionId,
      run: toRunView(tx, updatedRun, opts.memoryPort.canCommit),
      ops: sel.ops,
      state: "applied" as const,
      receipt: receipt.receiptId,
    };
  });

  return result;
}

/** Reconcile an interrupted `pending`/`applying` dream decision idempotently via `memory.batch.commit`. */
export async function reconcilePendingDecision(
  opts: DreamExecutionOptions & {
    readonly ownerPrincipal?: Principal;
    readonly onApplied?: (tx: ContinuityTx, scope: string, now: number) => void;
  },
  decisionId: string,
): Promise<Decision> {
  const dec = opts.db.client
    .select()
    .from(continuityDreamDecisionsTable)
    .where(eq(continuityDreamDecisionsTable.id, decisionId))
    .get();
  if (dec === undefined) throw fault("NOT_FOUND", `Decision ${decisionId} not found`);
  const sel = JSON.parse(dec.selectionJson) as StoredDecisionSelection;
  if (dec.receiptJson !== null && sel.state === "applied") {
    const runRow = opts.db.client.select().from(continuityDreamRunsTable).where(eq(continuityDreamRunsTable.id, dec.runId)).get()!;
    const receipt = JSON.parse(dec.receiptJson) as BatchCommitReceipt;
    return {
      id: dec.id,
      run: toRunView(opts.db.client, runRow, opts.memoryPort.canCommit),
      ops: sel.ops,
      state: "applied",
      receipt: receipt.receiptId,
    };
  }
  if (!sel.batchInput) {
    throw fault("UNAVAILABLE", `Decision ${decisionId} has no recoverable batch payload`);
  }
  const receipt = await opts.memoryPort.commitBatch(sel.batchInput, opts.ownerPrincipal);
  return finalizeAppliedDecision(opts, decisionId, receipt);
}

/**
 * Owner-only rejection of selected staged dream operations (Continuity-only tx, zero memory calls).
 *
 * - Marks selected ops & candidates `rejected` (suppressing re-proposal for same `(semantic_hash, roots_hash)`).
 * - Marks dependent `staged` ops `blocked` WITHOUT recording user rejection on their candidates!
 */
export function rejectDreamOps(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly actor: string;
    readonly key: string;
    readonly id: string;
    readonly rev: number;
    readonly digest: string;
    readonly ops: readonly string[];
    readonly reason?: string;
    readonly now: number;
    readonly canCommitMemory: boolean;
  },
): Decision {
  // Idempotency check BEFORE CAS.
  const prior = tx
    .select()
    .from(continuityDreamDecisionsTable)
    .where(eq(continuityDreamDecisionsTable.requestId, params.key))
    .get();
  if (prior !== undefined) {
    const sel = JSON.parse(prior.selectionJson) as StoredDecisionSelection;
    const sameReq =
      prior.runId === params.id &&
      prior.verb === "reject" &&
      prior.digest === params.digest &&
      JSON.stringify([...sel.ops].sort()) === JSON.stringify([...params.ops].sort());
    if (!sameReq) {
      throw fault("IDEMPOTENCY", "Idempotency key already used with a different dream.reject payload");
    }
    const runRow = tx.select().from(continuityDreamRunsTable).where(eq(continuityDreamRunsTable.id, prior.runId)).get()!;
    return {
      id: prior.id,
      run: toRunView(tx, runRow, params.canCommitMemory),
      ops: sel.ops,
      state: "rejected",
      receipt: null,
    };
  }

  const runRow = tx.select().from(continuityDreamRunsTable).where(eq(continuityDreamRunsTable.id, params.id)).get();
  if (
    runRow === undefined ||
    !params.allowedScopes.includes(runRow.scope) ||
    (params.requestedScope !== undefined && runRow.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Dream run ${params.id} not found`);
  }
  if (["queued", "light", "rem", "deep", "applying"].includes(runRow.state)) {
    throw fault("BUSY", `Dream run ${runRow.id} is currently ${runRow.state}`, { retryable: true, ids: [runRow.id] });
  }
  if (runRow.rev !== params.rev) {
    throw fault("REVISION", `Dream run rev mismatch: expected ${runRow.rev}, got ${params.rev}`, {
      currentRev: runRow.rev,
    });
  }
  if (runRow.digest !== params.digest) {
    throw fault("STALE", "Dream run digest does not match current review snapshot; reload diff", {
      currentRev: runRow.rev,
    });
  }

  const allOps = tx
    .select()
    .from(continuityDreamOpsTable)
    .where(eq(continuityDreamOpsTable.runId, runRow.id))
    .all();
  const byId = new Map(allOps.map((o) => [o.id, o]));
  const rejectedSet = new Set<string>();

  for (const opId of params.ops) {
    const op = byId.get(opId);
    if (op === undefined) throw fault("NOT_FOUND", `Operation ${opId} not found in run ${runRow.id}`, { ids: [opId] });
    if (op.state !== "staged") {
      throw fault("INVALID", `Operation ${opId} is ${op.state} and cannot be rejected`, { ids: [opId] });
    }
    rejectedSet.add(opId);
  }

  const decisionId = makeId("dec");
  const selection: StoredDecisionSelection = { ops: [...params.ops], state: "rejected" };
  tx.insert(continuityDreamDecisionsTable)
    .values({
      id: decisionId,
      runId: runRow.id,
      actor: params.actor,
      requestId: params.key,
      verb: "reject",
      selectionJson: JSON.stringify(selection),
      digest: params.digest,
      reason: params.reason ?? null,
      atMs: params.now,
      receiptJson: null,
    })
    .run();

  // Reject selected ops & suppress their candidates.
  for (const opId of rejectedSet) {
    const op = byId.get(opId)!;
    tx.update(continuityDreamOpsTable)
      .set({ state: "rejected", decisionId, reason: params.reason ?? "rejected_by_owner" })
      .where(eq(continuityDreamOpsTable.id, opId))
      .run();
    tx.update(continuityDreamCandidatesTable)
      .set({ state: "rejected", reason: params.reason ?? "rejected_by_owner" })
      .where(eq(continuityDreamCandidatesTable.id, op.candidateId))
      .run();
  }

  // Cascade-block transitively dependent staged ops WITHOUT marking user rejection on their candidates!
  const blockedCascade = new Set<string>(rejectedSet);
  let grew = true;
  while (grew) {
    grew = false;
    for (const op of allOps) {
      if (blockedCascade.has(op.id) || op.state !== "staged") continue;
      const deps = JSON.parse(op.dependsJson) as string[];
      if (deps.some((d) => blockedCascade.has(d))) {
        tx.update(continuityDreamOpsTable)
          .set({ state: "blocked", reason: "dependency_rejected" })
          .where(eq(continuityDreamOpsTable.id, op.id))
          .run();
        blockedCascade.add(op.id);
        grew = true;
      }
    }
  }

  recomputeRunDigestAndState(tx, runRow.id, params.now);
  const updatedRun = tx.select().from(continuityDreamRunsTable).where(eq(continuityDreamRunsTable.id, runRow.id)).get()!;

  publishEvent(tx, {
    type: "continuity.dream.decided",
    scope: runRow.scope,
    entityId: runRow.id,
    rev: updatedRun.rev,
    at: params.now,
    data: { decisionId, verb: "reject", opIds: [...params.ops] },
  });

  return {
    id: decisionId,
    run: toRunView(tx, updatedRun, params.canCommitMemory),
    ops: [...params.ops],
    state: "rejected",
    receipt: null,
  };
}

/** Read a durable decision record verifying scope ACL. */
export function getDreamDecision(
  db: PluginDb,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly canCommitMemory: boolean;
  },
): Decision {
  const dec = db.client
    .select()
    .from(continuityDreamDecisionsTable)
    .where(eq(continuityDreamDecisionsTable.id, params.id))
    .get();
  if (dec === undefined) throw fault("NOT_FOUND", `Decision ${params.id} not found`);
  const runRow = db.client
    .select()
    .from(continuityDreamRunsTable)
    .where(eq(continuityDreamRunsTable.id, dec.runId))
    .get();
  if (
    runRow === undefined ||
    !params.allowedScopes.includes(runRow.scope) ||
    (params.requestedScope !== undefined && runRow.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Decision ${params.id} not found`);
  }
  const sel = JSON.parse(dec.selectionJson) as StoredDecisionSelection;
  const receipt = dec.receiptJson ? (JSON.parse(dec.receiptJson) as BatchCommitReceipt) : null;
  return {
    id: dec.id,
    run: toRunView(db.client, runRow, params.canCommitMemory),
    ops: sel.ops,
    state: sel.state,
    receipt: receipt?.receiptId ?? null,
  };
}

/** Paginate dream runs ordered by updatedAt DESC, id ASC. */
export function listDreamRuns(
  db: PluginDb,
  params: {
    readonly scopes: readonly string[];
    readonly principal: string;
    readonly cursorSecret: string;
    readonly state?: RunState;
    readonly reviewOnly?: boolean;
    readonly limit: number;
    readonly cursor?: string;
    readonly pinnedAt?: number;
    readonly canCommitMemory: boolean;
  },
): Page<Run> {
  const scopeKey = [...params.scopes].sort().join(",");
  const filterHash = canonicalSha256({ state: params.state ?? null, reviewOnly: params.reviewOnly ?? null });
  let at = params.pinnedAt ?? currentContinuitySeq(db, params.scopes);
  let afterKey: [number, string] | undefined;

  if (params.cursor !== undefined) {
    const decoded = decodeSignedCursor<[number, string]>(
      params.cursor,
      { action: "continuity.dream.list", principal: params.principal, scopeKey, filterHash, sort: "updated_desc_id_asc" },
      params.cursorSecret,
    );
    at = decoded.at;
    afterKey = decoded.k;
  }

  if (params.scopes.length === 0) return { items: [], nextCursor: null, at };

  const statesFilter: RunState[] | undefined =
    params.state !== undefined
      ? [params.state]
      : params.reviewOnly === true
        ? ["review", "applying"]
        : undefined;

  let rows = db.client
    .select()
    .from(continuityDreamRunsTable)
    .where(
      and(
        inArray(continuityDreamRunsTable.scope, [...params.scopes]),
        ...(statesFilter ? [inArray(continuityDreamRunsTable.state, statesFilter)] : []),
      ),
    )
    .orderBy(desc(continuityDreamRunsTable.updatedAt), asc(continuityDreamRunsTable.id))
    .all();

  if (afterKey !== undefined) {
    rows = rows.filter((r) => r.updatedAt < afterKey[0] || (r.updatedAt === afterKey[0] && r.id > afterKey[1]));
  }

  const hasMore = rows.length > params.limit;
  const pageRows = rows.slice(0, params.limit);
  const last = pageRows.at(-1);

  return {
    items: pageRows.map((r) => toRunView(db.client, r, params.canCommitMemory)),
    nextCursor:
      hasMore && last !== undefined
        ? encodeSignedCursor(
            {
              a: "continuity.dream.list",
              p: params.principal,
              s: scopeKey,
              f: filterHash,
              at,
              o: "updated_desc_id_asc",
              k: [last.updatedAt, last.id],
            },
            params.cursorSecret,
          )
        : null,
    at,
  };
}

/**
 * React to `memory.note.erased`: purge local derived copies (`continuity_fact_versions`,
 * staged dream op plaintext) and suppress future re-import of the erased content (Section 6.1).
 */
export function handleMemoryNoteErased(
  tx: ContinuityTx,
  params: { readonly memoryId: string; readonly noteId: string; readonly now: number },
): void {
  const bindings = tx
    .select({ scope: continuityMemoryBindingsTable.scope })
    .from(continuityMemoryBindingsTable)
    .where(eq(continuityMemoryBindingsTable.memoryId, params.memoryId))
    .all();

  const targetScopes = new Set<string>();
  let includesHostFallback = false;
  for (const { scope } of bindings) {
    if (scope === "@host") includesHostFallback = true;
    else targetScopes.add(scope);
  }
  if (includesHostFallback) {
    const overridden = new Set(
      tx
        .select({ scope: continuityMemoryBindingsTable.scope, memoryId: continuityMemoryBindingsTable.memoryId })
        .from(continuityMemoryBindingsTable)
        .all()
        .filter((row) => row.scope !== "@host" && row.memoryId !== params.memoryId)
        .map((row) => row.scope),
    );
    for (const row of tx
      .select({ scope: continuityFactVersionsTable.scope })
      .from(continuityFactVersionsTable)
      .where(eq(continuityFactVersionsTable.noteId, params.noteId))
      .all()) {
      if (!overridden.has(row.scope)) targetScopes.add(row.scope);
    }
    for (const row of tx.select({ scope: continuityDreamRunsTable.scope }).from(continuityDreamRunsTable).all()) {
      if (!overridden.has(row.scope)) targetScopes.add(row.scope);
    }
  }

  for (const scope of targetScopes) {
    // Capture semantic hash from any fact version before purging.
    const fvs = tx
      .select()
      .from(continuityFactVersionsTable)
      .where(and(eq(continuityFactVersionsTable.scope, scope), eq(continuityFactVersionsTable.noteId, params.noteId)))
      .all();

    let semHash: string | null = null;
    for (const fv of fvs) {
      semHash = sha256Hex(`${scope}|${fv.factKey}:${fv.valueJson}`);
    }

    // Physically delete local fact-version copies for the erased note.
    tx.delete(continuityFactVersionsTable)
      .where(and(eq(continuityFactVersionsTable.scope, scope), eq(continuityFactVersionsTable.noteId, params.noteId)))
      .run();

    // Redact any dream ops in this scope referencing the erased note.
    const runs = tx
      .select({ id: continuityDreamRunsTable.id })
      .from(continuityDreamRunsTable)
      .where(eq(continuityDreamRunsTable.scope, scope))
      .all();
    if (runs.length > 0) {
      const ops = tx
        .select()
        .from(continuityDreamOpsTable)
        .where(inArray(continuityDreamOpsTable.runId, runs.map((r) => r.id)))
        .all();
      for (const op of ops) {
        const patch = JSON.parse(op.patchJson) as StoredOpPatch;
        if (patch.before?.note === params.noteId || patch.after.note === params.noteId) {
          const cand = tx
            .select({ semanticHash: continuityDreamCandidatesTable.semanticHash })
            .from(continuityDreamCandidatesTable)
            .where(eq(continuityDreamCandidatesTable.id, op.candidateId))
            .get();
          semHash = semHash ?? cand?.semanticHash ?? null;
          const redacted: StoredOpPatch = {
            ...patch,
            before: patch.before ? { ...patch.before, text: "[erased]", fact: null } : null,
            after: { ...patch.after, text: "[erased]", fact: null },
          };
          tx.update(continuityDreamOpsTable)
            .set({
              state: op.state === "staged" ? "blocked" : op.state,
              patchJson: JSON.stringify(redacted),
              reason: "memory_note_erased",
            })
            .where(eq(continuityDreamOpsTable.id, op.id))
            .run();
        }
      }
    }

    tx.insert(continuityErasedNotesTable)
      .values({ scope, noteId: params.noteId, semanticHash: semHash, erasedAt: params.now })
      .onConflictDoUpdate({
        target: [continuityErasedNotesTable.scope, continuityErasedNotesTable.noteId],
        set: { semanticHash: semHash, erasedAt: params.now },
      })
      .run();
  }
}

export function generateOperationUuid(): string {
  return randomUUID();
}
