/**
 * Merging a pull request: the one forge action that cannot be taken back.
 *
 * The merge is asked with the head the caller expects, so a head that moved is refused by the server
 * and not merged blind. A merge the server takes for later (an automatic merge when the pipeline
 * succeeds, a place in a merge train) is recorded in `forge_merges` as armed, with the server's id
 * and the action that calls it off.
 *
 * Before the request leaves, `forge.pr.merge.started` is committed atomically with the `merging`
 * claim in `forge_merges` and `forge_merge_operations`. A call that was cut off is checked against
 * `forge_merge_operations` and the pull request on the server.
 */

import { and, asc, eq, gt, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { IntegrityError, ValidationError, decodeCursor, encodeCursor, hashCursorFilter, recordId } from "@niwa-labs/niwa/core";
import type { ActionContext, RecordType } from "@niwa-labs/niwa/core";

/** Outcome of probing an in-flight merge or cancellation against GitLab. */
export type MergeProbeResult<T> =
  | { readonly status: "completed"; readonly value: T }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "unknown" };
import type { DrizzleDb, PluginDb } from "@niwa-labs/niwa/plugin";

import { forgePrMergeCancel } from "./actions.ts";
import type { MergeOutcome, PendingMerge } from "./actions.ts";
import { forgeMergeOperationsTable, forgeMergesTable } from "./db.ts";
import type { MergePhase } from "./db.ts";
import { ForgeError } from "./gitlab.ts";
import type { GitLab } from "./gitlab.ts";
import { finalShaOf } from "./normalize.ts";
import type { GitLabMr } from "./normalize.ts";
import { mergeKey, CancelRefused, CancelStarted, MergeRefused, MergeArmed, MergeDisarmed, MergeStarted, MergeSettled } from "./record-types.ts";
import type { MergeMethod, MergeWhen, PrRef, Repo } from "./record-types.ts";
import { projectPath } from "./servers.ts";
import type { RepoName } from "./targets.ts";

/** The server's own name of a merge request: `<host>/<path>!<n>`. */
export function externalIdOf(pr: PrRef): string {
  return `${pr.repo.host}/${pr.repo.path}!${String(pr.number)}`;
}

/** The statuses a server refuses a merge with: not mergeable, a head that moved, nothing to do. */
const REFUSALS = new Set([405, 406, 409, 422]);

/** These failures occur before transmission or explicitly reject the HTTP request. */
function definitelyRejected(error: unknown): error is ForgeError {
  if (!(error instanceof ForgeError)) return false;
  return ["unknown-secret", "unsafe-secret", "rate-limited"].includes(error.code)
    || (error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408);
}

/** The commit a merged pull request left on its base; the head it was merged at when the server names none. */
function mergedSha(mr: GitLabMr, expectHead: string): string {
  return finalShaOf(mr) ?? expectHead;
}

export interface MergeAsk {
  readonly pr: PrRef;
  readonly expectHead: string;
  readonly method: MergeMethod;
  readonly when: MergeWhen;
}

function mergeRowPr(row: typeof forgeMergesTable.$inferSelect): PrRef {
  return {
    repo: { host: row.host, path: row.path, projectId: row.projectId },
    number: row.prNumber,
  };
}

class MergeStateError extends Error {
  override name = "MergeStateError";
  constructor(
    readonly code: "merge-busy" | "stale-merge",
    message: string,
  ) {
    super(message);
  }
}

function assertOwned(
  row: typeof forgeMergesTable.$inferSelect | undefined,
  operation: string,
  ...phases: MergePhase[]
): typeof forgeMergesTable.$inferSelect {
  if (row === undefined || !phases.includes(row.phase as MergePhase) || row.operation !== operation) {
    throw new MergeStateError(
      "stale-merge",
      `the merge is ${row?.phase ?? "open"} under operation ${row?.operation ?? ""}`,
    );
  }
  return row;
}

function recordOpOutcome(client: DrizzleDb, operation: string, outcomeType: string, outcome: unknown): void {
  client
    .update(forgeMergeOperationsTable)
    .set({ outcomeType, outcomeJson: JSON.stringify(outcome) })
    .where(eq(forgeMergeOperationsTable.operation, operation))
    .run();
}

/** Ask the server to merge, and say how it went. */
export async function merge(gitlab: GitLab, ask: MergeAsk, ctx: Pick<ActionContext, "db" | "operationId">): Promise<MergeOutcome> {
  const { pr, expectHead, method, when } = ask;
  const externalId = externalIdOf(pr);
  const operation = ctx.operationId;
  const key = mergeKey(pr);

  ctx.db.transaction((tx) => {
    const existing = tx.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
    if (existing !== undefined && existing.phase !== "open") {
      throw new MergeStateError("merge-busy", `the merge is ${existing.phase}`);
    }
    tx.emit(MergeStarted, { operation, pr, expectHead, method, when });
    tx.insert(forgeMergesTable)
      .values({
        mergeKey: key,
        host: pr.repo.host,
        path: pr.repo.path,
        projectId: pr.repo.projectId,
        prNumber: pr.number,
        phase: "merging",
        operation,
        basedOn: null,
        mode: null,
        externalId,
        expectHead,
        method,
        whenMode: when,
      })
      .onConflictDoUpdate({
        target: forgeMergesTable.mergeKey,
        set: {
          path: pr.repo.path,
          phase: "merging",
          operation,
          basedOn: null,
          mode: null,
          externalId,
          expectHead,
          method,
          whenMode: when,
        },
      })
      .run();
    tx.insert(forgeMergeOperationsTable)
      .values({
        operation,
        kind: "merge",
        prJson: JSON.stringify(pr),
        expectHead,
        method,
        whenMode: when,
        basedOn: null,
        mode: null,
        outcomeType: null,
        outcomeJson: null,
      })
      .onConflictDoNothing()
      .run();
  });

  const refused = (why: string, failed = false): MergeOutcome => {
    ctx.db.transaction((tx) => {
      const row = tx.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
      assertOwned(row, operation, "merging");
      const data = { pr, operation, reason: why, terminal: false, failed };
      tx.emit(MergeRefused, data);
      tx.update(forgeMergesTable).set({ phase: "open", operation }).where(eq(forgeMergesTable.mergeKey, key)).run();
      recordOpOutcome(tx.client, operation, "refused", data);
    });
    return { outcome: "refused", why };
  };

  const mrPath = projectPath(pr.repo, `/merge_requests/${String(pr.number)}`);
  try {
    if (when === "train") {
      await gitlab.send("POST", projectPath(pr.repo, `/merge_trains/merge_requests/${String(pr.number)}`), {
        sha: expectHead,
        squash: method === "squash",
      });
      ctx.db.transaction((tx) => {
        const row = tx.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
        assertOwned(row, operation, "merging");
        const data = { pr, operation, mode: "train" as const, externalId, expectHead };
        tx.emit(MergeArmed, data);
        tx.update(forgeMergesTable)
          .set({ phase: "armed", operation, mode: "train", externalId, expectHead })
          .where(eq(forgeMergesTable.mergeKey, key))
          .run();
        recordOpOutcome(tx.client, operation, "armed", data);
      });
      return { outcome: "queued", externalId, cancel: forgePrMergeCancel.name };
    }
    const mr = await gitlab.send<GitLabMr>("PUT", `${mrPath}/merge`, {
      sha: expectHead,
      squash: method === "squash",
      ...(when === "pipeline" ? { merge_when_pipeline_succeeds: true } : {}),
    });
    if (mr.state === "merged") {
      const sha = mergedSha(mr, expectHead);
      ctx.db.transaction((tx) => {
        const row = tx.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
        assertOwned(row, operation, "merging");
        const data = { pr, operation, externalId, outcome: "merged" as const, mergeSha: sha };
        tx.emit(MergeSettled, data);
        tx.update(forgeMergesTable).set({ phase: "merged", operation }).where(eq(forgeMergesTable.mergeKey, key)).run();
        recordOpOutcome(tx.client, operation, "settled", data);
      });
      return { outcome: "merged", sha, externalId };
    }
    if (mr.merge_when_pipeline_succeeds === true) {
      ctx.db.transaction((tx) => {
        const row = tx.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
        assertOwned(row, operation, "merging");
        const data = { pr, operation, mode: "auto-merge" as const, externalId, expectHead };
        tx.emit(MergeArmed, data);
        tx.update(forgeMergesTable)
          .set({ phase: "armed", operation, mode: "auto-merge", externalId, expectHead })
          .where(eq(forgeMergesTable.mergeKey, key))
          .run();
        recordOpOutcome(tx.client, operation, "armed", data);
      });
      return { outcome: "armed", externalId, cancel: forgePrMergeCancel.name };
    }
    return refused(`the server answered the merge with a pull request that is ${mr.state} and not merged`);
  } catch (error) {
    if (definitelyRejected(error)) {
      if (error.status !== undefined && REFUSALS.has(error.status)) return refused(error.message);
      refused(error.message, true);
    }
    throw error;
  }
}

/** What the module needs to check a merge that was cut off. */
export interface CheckPlace {
  readonly db: Pick<PluginDb, "open" | "client" | "transaction">;
  readonly gitlab: (host: string) => GitLab;
}

/** Claims still waiting for a confirmed result, including after a host restart. */
export function unresolvedClaims(db: PluginDb): Array<{ pr: PrRef; operation: string; cancel: boolean }> {
  if (!db.open) return [];
  const rows = db.client
    .select()
    .from(forgeMergesTable)
    .where(inArray(forgeMergesTable.phase, ["merging", "cancelling"]))
    .all();
  return rows.map((row) => ({
    pr: mergeRowPr(row),
    operation: row.operation,
    cancel: row.phase === "cancelling",
  }));
}

/** What happened to a merge that was cut off. */
export async function checkMerge(place: CheckPlace, operationId: string): Promise<MergeProbeResult<MergeOutcome>> {
  if (!place.db.open) return { status: "unknown" };
  const op = place.db.client
    .select()
    .from(forgeMergeOperationsTable)
    .where(and(eq(forgeMergeOperationsTable.operation, operationId), eq(forgeMergeOperationsTable.kind, "merge")))
    .get();
  if (op === undefined) return { status: "failed", error: "the merge was never asked of the server" };

  const pr = JSON.parse(op.prJson) as PrRef;
  const expectHead = op.expectHead!;
  const when = op.whenMode as MergeWhen;
  const externalId = externalIdOf(pr);

  if (op.outcomeType === "armed" && op.outcomeJson !== null) {
    const { mode } = MergeArmed.schema.parse(JSON.parse(op.outcomeJson));
    return { status: "completed", value: { outcome: mode === "train" ? "queued" : "armed", externalId, cancel: forgePrMergeCancel.name } };
  }
  if (op.outcomeType === "refused" && op.outcomeJson !== null) {
    const { reason, failed } = MergeRefused.schema.parse(JSON.parse(op.outcomeJson));
    return failed ? { status: "failed", error: reason } : { status: "completed", value: { outcome: "refused", why: reason } };
  }
  if (op.outcomeType === "settled" && op.outcomeJson !== null) {
    const settled = MergeSettled.schema.parse(JSON.parse(op.outcomeJson));
    return { status: "completed", value: { outcome: "merged", sha: settled.mergeSha ?? expectHead, externalId } };
  }

  const gitlab = place.gitlab(pr.repo.host);
  const mr = await gitlab.get<GitLabMr>(projectPath(pr.repo, `/merge_requests/${pr.number}`));
  const resultId = recordId(`forge:merge-outcome:${operationId}`);
  const key = mergeKey(pr);

  const settleOutcome = <T>(
    type: RecordType<T>,
    data: T,
    outcomeType: string,
    update: Partial<typeof forgeMergesTable.$inferInsert>,
  ): void => {
    try {
      place.db.transaction((tx) => {
        const row = tx.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
        assertOwned(row, operationId, "merging");
        tx.emit(type, data, { id: resultId });
        tx.update(forgeMergesTable).set(update).where(eq(forgeMergesTable.mergeKey, key)).run();
        recordOpOutcome(tx.client, operationId, outcomeType, data);
      });
    } catch (error) {
      if (!(error instanceof IntegrityError) && !(error instanceof MergeStateError && error.code === "stale-merge")) throw error;
    }
  };

  if (mr.state === "merged" && mr.sha === expectHead) {
    const sha = mergedSha(mr, expectHead);
    settleOutcome(MergeSettled, { operation: operationId, pr, externalId, outcome: "merged", mergeSha: sha }, "settled", {
      phase: "merged",
      operation: operationId,
    });
    return { status: "completed", value: { outcome: "merged", sha, externalId } };
  }
  if (mr.state !== "opened" || mr.sha !== expectHead) {
    const reason = `the pull request is ${mr.state} at ${mr.sha}, expected ${expectHead}`;
    const terminal = mr.state === "merged";
    settleOutcome(MergeRefused, { operation: operationId, pr, reason, terminal, failed: true }, "refused", {
      phase: terminal ? "merged" : "open",
      operation: operationId,
    });
    return { status: "failed", error: reason };
  }
  const armed = (mode: "auto-merge" | "train"): MergeProbeResult<MergeOutcome> => {
    settleOutcome(MergeArmed, { operation: operationId, pr, mode, externalId, expectHead }, "armed", {
      phase: "armed",
      operation: operationId,
      mode,
      externalId,
      expectHead,
    });
    return { status: "completed", value: { outcome: mode === "train" ? "queued" : "armed", externalId, cancel: forgePrMergeCancel.name } };
  };
  if (when === "pipeline" && mr.merge_when_pipeline_succeeds === true) return armed("auto-merge");
  if (when === "train" && (await inTrain(gitlab, pr))) return armed("train");
  return { status: "unknown" };
}

/**
 * The merges the server took for later and has not made or dropped yet: armed, and neither called
 * off nor followed by a merge or a close of the pull request.
 */
function armedMerges(db: PluginDb, repo?: Repo): Array<PendingMerge & { operation: string }> {
  if (!db.open) return [];
  const cond =
    repo === undefined
      ? eq(forgeMergesTable.phase, "armed")
      : and(
          eq(forgeMergesTable.host, repo.host),
          eq(forgeMergesTable.projectId, repo.projectId),
          eq(forgeMergesTable.phase, "armed"),
        );
  const rows = db.client.select().from(forgeMergesTable).where(cond).all();
  return rows.map((row) => {
    const pr = mergeRowPr(row);
    const input = { repo: { host: pr.repo.host, path: pr.repo.path }, number: pr.number };
    return {
      pr,
      operation: row.operation,
      mode: row.mode as "auto-merge" | "train",
      externalId: row.externalId ?? externalIdOf(pr),
      expectHead: row.expectHead!,
      cancel: { action: forgePrMergeCancel.name, input },
    };
  });
}

const PendingMergeCursorKey = z.strictObject({
  host: z.string(),
  path: z.string(),
  projectId: z.number().int(),
  prNumber: z.number().int(),
});

export function pendingMerges(db: PluginDb): PendingMerge[] {
  return armedMerges(db).map(({ operation: _operation, ...pending }) => pending);
}

/** Paginated list of pending merges, optionally filtered to one repository (`20/100`). */
export function pendingMergesPage(
  db: PluginDb,
  opts: { readonly repo?: RepoName | undefined; readonly limit?: number | undefined; readonly cursor?: string | undefined } = {},
): { readonly items: PendingMerge[]; readonly nextCursor?: string; readonly hasMore?: true } {
  const limit = opts.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ValidationError("limit must be an integer between 1 and 100");
  }
  const filterHash = hashCursorFilter({
    repo: opts.repo === undefined ? null : `${opts.repo.host}/${opts.repo.path}`,
  });
  const decoded =
    opts.cursor === undefined
      ? undefined
      : decodeCursor(opts.cursor, { action: "forge.pr.merge.pending", filterHash, keySchema: PendingMergeCursorKey });

  if (!db.open) return { items: [] };

  const conds = [eq(forgeMergesTable.phase, "armed")];
  if (opts.repo !== undefined) {
    conds.push(eq(forgeMergesTable.host, opts.repo.host));
    conds.push(eq(forgeMergesTable.path, opts.repo.path));
  }
  if (decoded !== undefined) {
    const k = decoded.key;
    conds.push(
      or(
        gt(forgeMergesTable.host, k.host),
        and(eq(forgeMergesTable.host, k.host), gt(forgeMergesTable.path, k.path)),
        and(eq(forgeMergesTable.host, k.host), eq(forgeMergesTable.path, k.path), gt(forgeMergesTable.projectId, k.projectId)),
        and(
          eq(forgeMergesTable.host, k.host),
          eq(forgeMergesTable.path, k.path),
          eq(forgeMergesTable.projectId, k.projectId),
          gt(forgeMergesTable.prNumber, k.prNumber),
        ),
      )!,
    );
  }

  const rows = db.client
    .select()
    .from(forgeMergesTable)
    .where(conds.length === 1 ? conds[0]! : and(...conds))
    .orderBy(asc(forgeMergesTable.host), asc(forgeMergesTable.path), asc(forgeMergesTable.projectId), asc(forgeMergesTable.prNumber))
    .limit(limit + 1)
    .all();

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items: PendingMerge[] = pageRows.map((row) => {
    const pr = mergeRowPr(row);
    const input = { repo: { host: pr.repo.host, path: pr.repo.path }, number: pr.number };
    return {
      pr,
      mode: row.mode as "auto-merge" | "train",
      externalId: row.externalId ?? externalIdOf(pr),
      expectHead: row.expectHead!,
      cancel: { action: forgePrMergeCancel.name, input },
    };
  });

  if (!hasMore || pageRows.length === 0) return { items };
  const last = pageRows.at(-1)!;
  const nextCursor = encodeCursor({
    a: "forge.pr.merge.pending",
    f: filterHash,
    k: { host: last.host, path: last.path, projectId: last.projectId, prNumber: last.prNumber },
  });
  return { items, nextCursor, hasMore: true };
}

/** Whether a pull request has a place in the merge train. */
export async function inTrain(gitlab: GitLab, pr: PrRef): Promise<boolean> {
  try {
    await gitlab.get(projectPath(pr.repo, `/merge_trains/merge_requests/${String(pr.number)}`));
    return true;
  } catch (error) {
    if (error instanceof ForgeError && error.code === "not-found") return false;
    throw error;
  }
}

/** Whether an answer to a cancel says the server did not do it: a refusal in the body of a success. */
function refusedInBody(answer: unknown): boolean {
  return typeof answer === "object" && answer !== null && (answer as { status?: unknown }).status === "error";
}

type CancelClaim = {
  readonly operation: string;
  readonly pr: PrRef;
  readonly basedOn: string;
  readonly mode: "auto-merge" | "train";
};

/**
 * Call off a merge the server took for later: the automatic merge, or the place in the train.
 */
export async function cancelMerge(
  gitlab: GitLab,
  pr: PrRef,
  ctx: Pick<ActionContext, "db" | "operationId">,
): Promise<boolean> {
  const key = mergeKey(pr);
  const claim = ctx.db.transaction((tx): CancelClaim | null => {
    const row = tx.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
    if (row === undefined || row.phase !== "armed") return null;
    const mode = row.mode as "auto-merge" | "train";
    const built: CancelClaim = { operation: ctx.operationId, pr, basedOn: row.operation, mode };
    tx.emit(CancelStarted, built);
    tx.update(forgeMergesTable)
      .set({ phase: "cancelling", operation: ctx.operationId, basedOn: row.operation })
      .where(eq(forgeMergesTable.mergeKey, key))
      .run();
    tx.insert(forgeMergeOperationsTable)
      .values({
        operation: ctx.operationId,
        kind: "cancel",
        prJson: JSON.stringify(pr),
        expectHead: null,
        method: null,
        whenMode: null,
        basedOn: row.operation,
        mode,
        outcomeType: null,
        outcomeJson: null,
      })
      .onConflictDoNothing()
      .run();
    return built;
  });

  if (claim === null) return false;

  const path =
    claim.mode === "train"
      ? projectPath(pr.repo, `/merge_trains/merge_requests/${pr.number}`)
      : projectPath(pr.repo, `/merge_requests/${pr.number}/cancel_merge_when_pipeline_succeeds`);
  let accepted: boolean;
  try {
    accepted = !refusedInBody(await gitlab.send(claim.mode === "train" ? "DELETE" : "POST", path));
  } catch (error) {
    if (!definitelyRejected(error)) throw error;
    if (error.code !== "not-found" && error.status !== 406 && error.status !== 405) {
      ctx.db.transaction((tx) => {
        const row = tx.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
        assertOwned(row, claim.operation, "cancelling");
        const data = { pr, operation: claim.operation, basedOn: claim.basedOn, error: error.message };
        tx.emit(CancelRefused, data);
        tx.update(forgeMergesTable)
          .set({ phase: "armed", operation: claim.basedOn, basedOn: null })
          .where(eq(forgeMergesTable.mergeKey, key))
          .run();
        recordOpOutcome(tx.client, claim.operation, "cancel_refused", data);
      });
      throw error;
    }
    accepted = false;
  }

  const result = await observeCancel(gitlab, claim, (commit) => ctx.db.transaction(commit), accepted);
  return result.status === "completed" && result.value.cancelled;
}

type CancelTxCommit = (fn: (tx: {
  client: DrizzleDb;
  emit<T>(type: RecordType<T>, data: T, opts?: { id?: ReturnType<typeof recordId> }): unknown;
}) => void) => void;

async function observeCancel(
  gitlab: GitLab,
  claim: CancelClaim,
  runTx: CancelTxCommit,
  accepted?: boolean,
  explicitId?: ReturnType<typeof recordId>,
): Promise<MergeProbeResult<{ cancelled: boolean }>> {
  const { pr, operation, mode, basedOn } = claim;
  const externalId = externalIdOf(pr);
  const key = mergeKey(pr);
  const mr = await gitlab.get<GitLabMr>(projectPath(pr.repo, `/merge_requests/${pr.number}`));

  const commit = <T>(
    type: RecordType<T>,
    data: T,
    outcomeType: string,
    update: Partial<typeof forgeMergesTable.$inferInsert>,
  ): void => {
    try {
      runTx((tx) => {
        const row = tx.client.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
        assertOwned(row, operation, "cancelling");
        tx.emit(type, data, explicitId === undefined ? undefined : { id: explicitId });
        tx.client.update(forgeMergesTable).set(update).where(eq(forgeMergesTable.mergeKey, key)).run();
        recordOpOutcome(tx.client, operation, outcomeType, data);
      });
    } catch (error) {
      if (!(error instanceof IntegrityError) && !(error instanceof MergeStateError && error.code === "stale-merge")) throw error;
    }
  };

  if (mr.state === "merged" || mr.state === "closed") {
    const mergeSha = finalShaOf(mr);
    commit(
      MergeSettled,
      { pr, operation, externalId, outcome: mr.state, ...(mergeSha ? { mergeSha } : {}) },
      "settled",
      { phase: mr.state === "merged" ? "merged" : "open", operation, basedOn: null },
    );
    return { status: "completed", value: { cancelled: false } };
  }
  if (mr.state !== "opened") return { status: "unknown" };
  const armed = mr.merge_when_pipeline_succeeds === true || (mode === "train" && (await inTrain(gitlab, pr)));
  if (!armed) {
    const cancelled = accepted !== false;
    commit(MergeDisarmed, { pr, operation, externalId, cancelled }, "disarmed", {
      phase: "open",
      operation,
      basedOn: null,
    });
    return { status: "completed", value: { cancelled } };
  }
  if (accepted === undefined) return { status: "unknown" };
  commit(CancelRefused, { pr, operation, basedOn }, "cancel_refused", {
    phase: "armed",
    operation: basedOn,
    basedOn: null,
  });
  return { status: "completed", value: { cancelled: false } };
}

export async function checkCancel(place: CheckPlace, operation: string): Promise<MergeProbeResult<{ cancelled: boolean }>> {
  if (!place.db.open) return { status: "unknown" };
  const op = place.db.client
    .select()
    .from(forgeMergeOperationsTable)
    .where(and(eq(forgeMergeOperationsTable.operation, operation), eq(forgeMergeOperationsTable.kind, "cancel")))
    .get();
  if (op === undefined) return { status: "completed", value: { cancelled: false } };

  if (op.outcomeType === "cancel_refused" && op.outcomeJson !== null) {
    const { error } = CancelRefused.schema.parse(JSON.parse(op.outcomeJson));
    if (error) return { status: "failed", error };
    return { status: "completed", value: { cancelled: false } };
  }
  if (op.outcomeType === "disarmed" && op.outcomeJson !== null) {
    const { cancelled } = MergeDisarmed.schema.parse(JSON.parse(op.outcomeJson));
    return { status: "completed", value: { cancelled } };
  }
  if (op.outcomeType === "settled") {
    return { status: "completed", value: { cancelled: false } };
  }

  const pr = JSON.parse(op.prJson) as PrRef;
  const claim: CancelClaim = {
    operation,
    pr,
    basedOn: op.basedOn!,
    mode: op.mode as "auto-merge" | "train",
  };
  return observeCancel(
    place.gitlab(pr.repo.host),
    claim,
    (fn) => place.db.transaction((tx) => fn(tx)),
    undefined,
    recordId(`forge:cancel-outcome:${operation}`),
  );
}

/** How a record is written for the merges: a record of the module's own type under an id of its own. */
export type MergeWriter = <T>(type: RecordType<T>, data: T, id: string) => Promise<void>;

/**
 * Settle the merges listed as pending on one repository against the server, one read of each pull
 * request: merged or closed there, it is settled; open and no longer armed or in the train, it is
 * disarmed; open and armed, it stays pending.
 */
export async function settleMerges(
  place: { gitlab: GitLab; db: PluginDb },
  repo: Repo,
): Promise<number> {
  const { gitlab, db } = place;
  let written = 0;
  for (const one of armedMerges(db, repo)) {
    let mr: GitLabMr;
    try {
      mr = await gitlab.get<GitLabMr>(projectPath(repo, `/merge_requests/${String(one.pr.number)}`));
    } catch (error) {
      if (error instanceof ForgeError && error.code === "not-found") continue;
      throw error;
    }
    const key = mergeKey(one.pr);
    const id = (what: string) => recordId(`forge:merge:${one.operation}:${what}`);
    if (mr.state === "merged" || mr.state === "closed") {
      const mergeSha = mr.state === "merged" ? finalShaOf(mr) : undefined;
      try {
        db.transaction((tx) => {
          const row = tx.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
          assertOwned(row, one.operation, "armed");
          const data = { pr: one.pr, operation: one.operation, externalId: one.externalId, outcome: mr.state as "merged" | "closed", ...(mergeSha === undefined ? {} : { mergeSha }) };
          tx.emit(MergeSettled, data, { id: id("settled") });
          tx.update(forgeMergesTable)
            .set({ phase: mr.state === "merged" ? "merged" : "open", operation: one.operation, basedOn: null })
            .where(eq(forgeMergesTable.mergeKey, key))
            .run();
        });
        written += 1;
      } catch (error) {
        if (!(error instanceof IntegrityError) && !(error instanceof MergeStateError && error.code === "stale-merge")) throw error;
      }
      continue;
    }
    if (mr.state !== "opened") continue;
    const dropped = one.mode === "auto-merge" ? mr.merge_when_pipeline_succeeds !== true : !(await inTrain(gitlab, one.pr));
    if (dropped) {
      try {
        db.transaction((tx) => {
          const row = tx.select().from(forgeMergesTable).where(eq(forgeMergesTable.mergeKey, key)).get();
          assertOwned(row, one.operation, "armed");
          const data = { pr: one.pr, operation: one.operation, cancelled: false, externalId: one.externalId };
          tx.emit(MergeDisarmed, data, { id: id("disarmed") });
          tx.update(forgeMergesTable)
            .set({ phase: "open", operation: one.operation, basedOn: null })
            .where(eq(forgeMergesTable.mergeKey, key))
            .run();
        });
        written += 1;
      } catch (error) {
        if (!(error instanceof IntegrityError) && !(error instanceof MergeStateError && error.code === "stale-merge")) throw error;
      }
    }
  }
  return written;
}
