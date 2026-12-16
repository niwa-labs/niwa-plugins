/**
 * Pure-server surface sources, glance slices, and UI module manifest for `@niwa-labs/niwa-forge`.
 *
 * Strictly React-free: imports only `@niwa-labs/niwa/surface/contract` and server-side forge modules.
 * Every PR update invalidates only the affected `(repo, number)` composite key (`<host>/<path>#<number>`)
 * and `lookup(keys, at)` queries only those exact rows from `forge_prs`, `forge_pr_pipelines`,
 * `forge_merges`, `forge_pr_reviews`, and `forge_pr_comments`.
 */

import { fileURLToPath } from "node:url";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { PluginDb } from "@niwa-labs/niwa/plugin";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Batch,
  type Change,
  type Commit,
  type Dispose,
  type Item,
  type Measure,
  type ReadContext,
  type ReadSnapshot,
  type ResolvedScope,
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import type { PrPipeline, PrState, RepoStatus } from "./actions.ts";
import {
  forgeMergesTable,
  forgePrCommentsTable,
  forgePrPipelinesTable,
  forgePrReviewsTable,
  forgePrsTable,
  forgeReposTable,
  type MergePhase,
} from "./db.ts";
import { PIPELINES_SHOWN } from "./prs.ts";
import {
  CancelRefused,
  CancelStarted,
  ChecksObserved,
  MergeArmed,
  MergeDisarmed,
  MergeRefused,
  MergeSettled,
  MergeStarted,
  PipelineObserved,
  PrClosed,
  PrComment,
  PrHead,
  PrMerged,
  PrOpened,
  PrReview,
  PrUpdated,
  RepoUnwatched,
  RepoWatched,
  type ChecksState,
  type PipelineKind,
  type RunState,
} from "./record-types.ts";

/** Composite PR key: `<host>/<path>#<number>`. */
export type ForgePrKey = string;

/** Build the canonical composite PR source key for `(repo, number)`. */
export function forgePrKey(repo: string, number: number): ForgePrKey {
  return `${repo}#${String(number)}`;
}

/** Build the canonical composite PR source key from `(host, path, number)`. */
export function forgePrKeyOf(host: string, path: string, number: number): ForgePrKey {
  return `${host}/${path}#${String(number)}`;
}

/** Parse `<host>/<path>#<number>` into its components, or null if malformed. */
export function parseForgePrKey(
  key: string,
): { readonly host: string; readonly path: string; readonly repo: string; readonly number: number } | null {
  const hash = key.lastIndexOf("#");
  if (hash <= 0) return null;
  const repo = key.slice(0, hash);
  const rawNum = key.slice(hash + 1);
  if (!/^[1-9][0-9]*$/.test(rawNum)) return null;
  const number = Number(rawNum);
  if (!Number.isSafeInteger(number)) return null;
  const slash = repo.indexOf("/");
  if (slash <= 0 || slash >= repo.length - 1) return null;
  const host = repo.slice(0, slash);
  const path = repo.slice(slash + 1);
  return { host, path, repo, number };
}

export interface ForgeMergeSummary {
  readonly phase: MergePhase;
  readonly mode?: "auto-merge" | "train";
  readonly externalId?: string;
  readonly expectHead?: string;
  readonly method?: string;
  readonly whenMode?: string;
}

export interface ForgeReviewSummary {
  readonly approvals: number;
  readonly unapprovals: number;
  readonly comments: number;
  readonly discussionCount: number;
  readonly latestSeq: number;
  readonly latestReviewer?: string;
  readonly latestReviewState?: "approved" | "unapproved";
  readonly latestCommentAuthor?: string;
}

export interface ForgePrRow {
  readonly key: ForgePrKey;
  readonly repo: string;
  readonly host: string;
  readonly path: string;
  readonly projectId: number;
  readonly number: number;
  /** False only for synthetic rows representing an active merge on an unwatched/unsynced PR. */
  readonly hasPrRow: boolean;
  readonly state: PrState;
  readonly title: string;
  readonly branch: string;
  readonly base: string;
  readonly draft: boolean;
  readonly author?: string;
  readonly head?: string;
  readonly checks: ChecksState;
  readonly changedSeq: number;
  readonly pipelines: readonly PrPipeline[];
  readonly pipelinesTotal: number;
  readonly merge?: ForgeMergeSummary;
  readonly reviews: ForgeReviewSummary;
}

export interface ForgePollRow {
  readonly repoKey: string;
  readonly host: string;
  readonly path: string;
  readonly projectId: number;
  readonly lastPassAt?: number;
  readonly lastOkAt?: number;
  readonly lastError?: string;
  readonly eventsMissed?: boolean;
}

type PollListener = (event: Change<string>, generation: number) => void;

/** Lightweight in-memory notification hub paired with forge's poller status map. */
export class ForgePollNotifier {
  #gen = 0;
  readonly #listeners = new Set<PollListener>();

  generation(): number {
    return this.#gen;
  }

  notify(repoKey: string): void {
    this.#gen += 1;
    const change: Change<string> = { kind: "keys", keys: [repoKey] };
    for (const listener of this.#listeners) {
      listener(change, this.#gen);
    }
  }

  listen(emit: PollListener): Dispose {
    this.#listeners.add(emit);
    return () => {
      this.#listeners.delete(emit);
    };
  }
}

export interface ForgeSurfaceDeps {
  readonly db: PluginDb;
  readonly statuses: ReadonlyMap<string, Omit<RepoStatus, "repo">>;
  readonly pollNotifier: ForgePollNotifier;
  readonly uiEntry?: string;
}

export interface ForgeSurfaceBundle {
  readonly prsSource: Source<ForgePrKey, ForgePrRow, ForgePrRow>;
  readonly pollSource: Source<string, ForgePollRow, ForgePollRow>;
  readonly sources: readonly Source<any, any, any>[];
  readonly slices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
}

const ACTIVE_MERGE_PHASES = new Set<string>(["armed", "merging", "cancelling"]);

const PR_RECORD_TYPES = new Set<string>([
  PrOpened.name,
  PrUpdated.name,
  PrHead.name,
  PrReview.name,
  PrComment.name,
  PrMerged.name,
  PrClosed.name,
  ChecksObserved.name,
  MergeStarted.name,
  MergeRefused.name,
  CancelStarted.name,
  CancelRefused.name,
  MergeArmed.name,
  MergeDisarmed.name,
  MergeSettled.name,
]);

function shortRepoPath(path: string): string {
  const parts = path.split("/");
  return parts.at(-1) || path;
}

function prKeyFromData(type: string, data: unknown): ForgePrKey | null {
  if (data === null || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;

  if (type === PipelineObserved.name) {
    const repo = obj["repo"];
    const pr = obj["pr"];
    if (
      typeof pr === "number" &&
      Number.isSafeInteger(pr) &&
      pr > 0 &&
      repo !== null &&
      typeof repo === "object"
    ) {
      const r = repo as Record<string, unknown>;
      if (typeof r["host"] === "string" && typeof r["path"] === "string") {
        return forgePrKeyOf(r["host"], r["path"], pr);
      }
    }
    return null;
  }

  if (PR_RECORD_TYPES.has(type) || type.startsWith("forge.pr.") || type.startsWith("forge.merge.")) {
    const pr = obj["pr"];
    if (pr !== null && typeof pr === "object") {
      const p = pr as Record<string, unknown>;
      const repo = p["repo"];
      const number = p["number"];
      if (
        typeof number === "number" &&
        Number.isSafeInteger(number) &&
        number > 0 &&
        repo !== null &&
        typeof repo === "object"
      ) {
        const r = repo as Record<string, unknown>;
        if (typeof r["host"] === "string" && typeof r["path"] === "string") {
          return forgePrKeyOf(r["host"], r["path"], number);
        }
      }
    }
  }
  return null;
}

function repoKeyFromData(data: unknown): string | null {
  if (data === null || typeof data !== "object") return null;
  const repo = (data as Record<string, unknown>)["repo"];
  if (repo === null || typeof repo !== "object") return null;
  const r = repo as Record<string, unknown>;
  if (typeof r["host"] === "string" && typeof r["path"] === "string") {
    return `${r["host"]}/${r["path"]}`;
  }
  return null;
}

function emptyReviews(): ForgeReviewSummary {
  return {
    approvals: 0,
    unapprovals: 0,
    comments: 0,
    discussionCount: 0,
    latestSeq: 0,
  };
}

function mergeSummaryOf(row: typeof forgeMergesTable.$inferSelect): ForgeMergeSummary {
  const mode =
    row.mode === "auto-merge" || row.mode === "train" ? row.mode : undefined;
  return {
    phase: row.phase as MergePhase,
    ...(mode === undefined ? {} : { mode }),
    ...(row.externalId === null ? {} : { externalId: row.externalId }),
    ...(row.expectHead === null ? {} : { expectHead: row.expectHead }),
    ...(row.method === null ? {} : { method: row.method }),
    ...(row.whenMode === null ? {} : { whenMode: row.whenMode }),
  };
}

function enrichPrRows(
  db: PluginDb,
  prRows: readonly (typeof forgePrsTable.$inferSelect)[],
  mergeRows: readonly (typeof forgeMergesTable.$inferSelect)[],
): ForgePrRow[] {
  const mergesByComposite = new Map<string, typeof forgeMergesTable.$inferSelect>();
  for (const m of mergeRows) {
    mergesByComposite.set(forgePrKeyOf(m.host, m.path, m.prNumber), m);
  }

  const out: ForgePrRow[] = [];
  const seenKeys = new Set<string>();

  for (const row of prRows) {
    const repo = `${row.host}/${row.path}`;
    const key = forgePrKey(repo, row.number);
    seenKeys.add(key);

    const prCond = and(
      eq(forgePrPipelinesTable.host, row.host),
      eq(forgePrPipelinesTable.projectId, row.projectId),
      eq(forgePrPipelinesTable.prNumber, row.number),
    );
    const countRow = db.client
      .select({ total: sql<number>`count(*)` })
      .from(forgePrPipelinesTable)
      .where(prCond)
      .get();
    const pipelinesTotal = Number(countRow?.total ?? 0);
    const pipelineRows = db.client
      .select()
      .from(forgePrPipelinesTable)
      .where(prCond)
      .orderBy(desc(forgePrPipelinesTable.pipeline))
      .limit(PIPELINES_SHOWN)
      .all();
    const pipelines: PrPipeline[] = pipelineRows.map((p) => ({
      pipeline: p.pipeline,
      kind: p.kind as PipelineKind,
      state: p.state as RunState,
      sourceSha: p.sourceSha,
      ...(p.targetSha === null ? {} : { targetSha: p.targetSha }),
      ...(p.mergeSha === null ? {} : { mergeSha: p.mergeSha }),
    }));

    const reviewRows = db.client
      .select()
      .from(forgePrReviewsTable)
      .where(
        and(
          eq(forgePrReviewsTable.host, row.host),
          eq(forgePrReviewsTable.projectId, row.projectId),
          eq(forgePrReviewsTable.prNumber, row.number),
        ),
      )
      .all();
    const commentRows = db.client
      .select()
      .from(forgePrCommentsTable)
      .where(
        and(
          eq(forgePrCommentsTable.host, row.host),
          eq(forgePrCommentsTable.projectId, row.projectId),
          eq(forgePrCommentsTable.prNumber, row.number),
        ),
      )
      .all();

    let approvals = 0;
    let unapprovals = 0;
    let latestSeq = 0;
    let latestReviewer: string | undefined;
    let latestReviewState: "approved" | "unapproved" | undefined;
    for (const r of reviewRows) {
      if (r.state === "approved") approvals += 1;
      else if (r.state === "unapproved") unapprovals += 1;
      if (r.seq >= latestSeq) {
        latestSeq = r.seq;
        latestReviewer = r.reviewer;
        latestReviewState = r.state === "approved" || r.state === "unapproved" ? r.state : undefined;
      }
    }

    const discussions = new Set<string>();
    let latestCommentSeq = 0;
    let latestCommentAuthor: string | undefined;
    for (const c of commentRows) {
      if (c.discussion !== null) discussions.add(c.discussion);
      if (c.seq >= latestCommentSeq) {
        latestCommentSeq = c.seq;
        latestCommentAuthor = c.author;
      }
      if (c.seq > latestSeq) latestSeq = c.seq;
    }

    const mergeRow = mergesByComposite.get(key);
    out.push({
      key,
      repo,
      host: row.host,
      path: row.path,
      projectId: row.projectId,
      number: row.number,
      hasPrRow: true,
      state: row.state as PrState,
      title: row.title,
      branch: row.branch,
      base: row.base,
      draft: row.draft !== 0,
      ...(row.author === null ? {} : { author: row.author }),
      ...(row.head === null ? {} : { head: row.head }),
      checks: row.checks as ChecksState,
      changedSeq: row.changedSeq,
      pipelines,
      pipelinesTotal,
      ...(mergeRow === undefined ? {} : { merge: mergeSummaryOf(mergeRow) }),
      reviews: {
        approvals,
        unapprovals,
        comments: commentRows.length,
        discussionCount: discussions.size,
        latestSeq,
        ...(latestReviewer === undefined ? {} : { latestReviewer }),
        ...(latestReviewState === undefined ? {} : { latestReviewState }),
        ...(latestCommentAuthor === undefined ? {} : { latestCommentAuthor }),
      },
    });
  }

  for (const m of mergeRows) {
    if (!ACTIVE_MERGE_PHASES.has(m.phase)) continue;
    const repo = `${m.host}/${m.path}`;
    const key = forgePrKey(repo, m.prNumber);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push({
      key,
      repo,
      host: m.host,
      path: m.path,
      projectId: m.projectId,
      number: m.prNumber,
      hasPrRow: false,
      state: "open",
      title: `${repo}!${String(m.prNumber)}`,
      branch: "",
      base: "",
      draft: false,
      ...(m.expectHead === null ? {} : { head: m.expectHead }),
      checks: "none",
      changedSeq: 0,
      pipelines: [],
      pipelinesTotal: 0,
      merge: mergeSummaryOf(m),
      reviews: emptyReviews(),
    });
  }

  return out;
}

function redactPrForPublicLine(row: ForgePrRow): ForgePrRow {
  return {
    key: row.key,
    repo: row.repo,
    host: row.host,
    path: row.path,
    projectId: row.projectId,
    number: row.number,
    hasPrRow: row.hasPrRow,
    state: row.state,
    title: `PR #${String(row.number)}`,
    branch: "",
    base: "",
    draft: row.draft,
    ...(row.head === undefined ? {} : { head: row.head }),
    checks: row.checks,
    changedSeq: row.changedSeq,
    pipelines: row.pipelines,
    pipelinesTotal: row.pipelinesTotal,
    ...(row.merge === undefined
      ? {}
      : {
          merge: {
            phase: row.merge.phase,
            ...(row.merge.mode === undefined ? {} : { mode: row.merge.mode }),
            ...(row.merge.expectHead === undefined ? {} : { expectHead: row.merge.expectHead }),
          },
        }),
    reviews: {
      approvals: row.reviews.approvals,
      unapprovals: row.reviews.unapprovals,
      comments: row.reviews.comments,
      discussionCount: row.reviews.discussionCount,
      latestSeq: row.reviews.latestSeq,
    },
  };
}

function redactPollForPublicLine(row: ForgePollRow): ForgePollRow {
  return {
    repoKey: row.repoKey,
    host: row.host,
    path: row.path,
    projectId: row.projectId,
    ...(row.lastPassAt === undefined ? {} : { lastPassAt: row.lastPassAt }),
    ...(row.lastOkAt === undefined ? {} : { lastOkAt: row.lastOkAt }),
    ...(row.lastError === undefined ? {} : { lastError: "poll error" }),
    ...(row.eventsMissed === undefined ? {} : { eventsMissed: row.eventsMissed }),
  };
}

/** Build the pure-server forge surface sources, glance slices, and UI module manifest. */
export function createForgeSurface(deps: ForgeSurfaceDeps): ForgeSurfaceBundle {
  const { db, statuses, pollNotifier } = deps;
  const uiEntry = deps.uiEntry ?? fileURLToPath(new URL("./ui/index.tsx", import.meta.url));

  const prsSource = defineSource<ForgePrKey, ForgePrRow, ForgePrRow>({
    id: "forge.prs",
    warmPartitions: ["default"],
    key: (row) => row.key,
    affected(commit: Commit): readonly Change<ForgePrKey>[] {
      const seen = new Set<ForgePrKey>();
      for (const rec of commit.records) {
        const key = prKeyFromData(rec.type, rec.data);
        if (key !== null) seen.add(key);
      }
      return seen.size === 0 ? [] : [{ kind: "keys", keys: [...seen] }];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<ForgePrRow> {
      if (!db.open) {
        return { rows: [], rev: `seq:${String(at.seq)}`, observedAt: at.at };
      }
      const prRows = db.client.select().from(forgePrsTable).all();
      const mergeRows = db.client.select().from(forgeMergesTable).all();
      const rows = enrichPrRows(db, prRows, mergeRows);
      return { rows, rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys: readonly ForgePrKey[], at: ReadSnapshot): Batch<ForgePrRow> {
      if (!db.open || keys.length === 0) {
        return { rows: [], rev: `seq:${String(at.seq)}`, observedAt: at.at };
      }
      const parsed = keys
        .map((k) => parseForgePrKey(k))
        .filter((k): k is NonNullable<typeof k> => k !== null);
      if (parsed.length === 0) {
        return { rows: [], rev: `seq:${String(at.seq)}`, observedAt: at.at };
      }

      const prConds = parsed.map((k) =>
        and(eq(forgePrsTable.host, k.host), eq(forgePrsTable.path, k.path), eq(forgePrsTable.number, k.number))!,
      );
      const prWhere = prConds.length === 1 ? prConds[0]! : or(...prConds)!;
      const prRows = db.client.select().from(forgePrsTable).where(prWhere).all();

      const mergeConds = parsed.map((k) =>
        and(
          eq(forgeMergesTable.host, k.host),
          eq(forgeMergesTable.path, k.path),
          eq(forgeMergesTable.prNumber, k.number),
        )!,
      );
      const mergeWhere = mergeConds.length === 1 ? mergeConds[0]! : or(...mergeConds)!;
      const mergeRows = db.client.select().from(forgeMergesTable).where(mergeWhere).all();

      const rows = enrichPrRows(db, prRows, mergeRows);
      return { rows, rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: ForgePrRow): ForgePrRow | null {
      if (!auth.isOwner && !auth.canCall("forge.pr.list")) return null;
      return auth.audience === "publicLine" ? redactPrForPublicLine(row) : row;
    },
    inScope(scope: ResolvedScope): boolean {
      return scope.kind !== "empty";
    },
  });

  const pollSource = defineSource<string, ForgePollRow, ForgePollRow>({
    id: "forge.poll",
    warmPartitions: ["default"],
    key: (row) => row.repoKey,
    affected(commit: Commit): readonly Change<string>[] {
      const seen = new Set<string>();
      for (const rec of commit.records) {
        if (rec.type === RepoWatched.name || rec.type === RepoUnwatched.name) {
          const key = repoKeyFromData(rec.data);
          if (key !== null) seen.add(key);
        }
      }
      return seen.size === 0 ? [] : [{ kind: "keys", keys: [...seen] }];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<ForgePollRow> {
      const gen = pollNotifier.generation();
      if (!db.open) {
        return { rows: [], rev: `seq:${String(at.seq)}:gen:${String(gen)}`, observedAt: at.at };
      }
      const repoRows = db.client.select().from(forgeReposTable).all();
      const rows: ForgePollRow[] = repoRows.map((row) => ({
        repoKey: row.repoKey,
        host: row.host,
        path: row.path,
        projectId: row.projectId,
        ...statuses.get(row.repoKey),
      }));
      return { rows, rev: `seq:${String(at.seq)}:gen:${String(gen)}`, observedAt: at.at };
    },
    lookup(keys: readonly string[], at: ReadSnapshot): Batch<ForgePollRow> {
      const gen = pollNotifier.generation();
      if (!db.open || keys.length === 0) {
        return { rows: [], rev: `seq:${String(at.seq)}:gen:${String(gen)}`, observedAt: at.at };
      }
      const repoRows = db.client
        .select()
        .from(forgeReposTable)
        .where(inArray(forgeReposTable.repoKey, [...keys]))
        .all();
      const rows: ForgePollRow[] = repoRows.map((row) => ({
        repoKey: row.repoKey,
        host: row.host,
        path: row.path,
        projectId: row.projectId,
        ...statuses.get(row.repoKey),
      }));
      return { rows, rev: `seq:${String(at.seq)}:gen:${String(gen)}`, observedAt: at.at };
    },
    listen: (emit) => pollNotifier.listen(emit),
    generation: () => pollNotifier.generation(),
    visible(auth: ReadContext, row: ForgePollRow): ForgePollRow | null {
      if (!auth.isOwner && !auth.canCall("forge.repo.status") && !auth.canCall("forge.repo.list")) return null;
      return auth.audience === "publicLine" ? redactPollForPublicLine(row) : row;
    },
    inScope(scope: ResolvedScope): boolean {
      return scope.kind !== "empty";
    },
  });

  const prsSlice = defineSlice<ForgePrRow>({
    id: "forge.prs",
    source: prsSource,
    title: "Pull Requests",
    more: target.screen("forge.prs"),
    scopeMode: "any",
    select: (row) => row.hasPrRow && row.state === "open",
    project(row: ForgePrRow, ctx: SliceContext): Item {
      const measures: Measure[] = [{ kind: "phase", name: `checks:${row.checks}` }];
      if (row.draft) measures.push({ kind: "phase", name: "draft" });
      if (row.head !== undefined) measures.push({ kind: "phase", name: `head:${row.head.slice(0, 8)}` });
      if (row.pipelinesTotal > 0) measures.push({ kind: "count", value: row.pipelinesTotal, label: "pipelines" });

      const subtitle =
        ctx.audience === "publicLine"
          ? `${row.repo}!${String(row.number)} · ${row.checks}${row.draft ? " · draft" : ""}`
          : `${row.repo}!${String(row.number)} · ${row.branch} → ${row.base}${row.head ? ` · ${row.head.slice(0, 8)}` : ""}${row.draft ? " · draft" : ""}`;

      return {
        id: `forge.pr:${row.key}`,
        subject: { kind: "pr", repo: row.repo, number: row.number },
        severity: row.checks === "red" ? "act" : row.checks === "pending" ? "notice" : "info",
        short: `${shortRepoPath(row.path)}!${String(row.number)} ${row.checks}${row.draft ? " draft" : ""}`,
        title: row.title,
        subtitle,
        origin: "external",
        measures,
        open: target.pr(row.repo, row.number),
        commands: ["forge.pr.read", "forge.checks.read", "forge.pr.merge"],
        slice: "forge.prs",
        sortAt: row.changedSeq,
      };
    },
  });

  const ciSlice = defineSlice<ForgePrRow>({
    id: "forge.ci",
    source: prsSource,
    title: "CI Checks",
    more: target.screen("forge.prs", { filter: "ci" }),
    scopeMode: "any",
    select: (row) => row.hasPrRow && row.state === "open" && (row.checks === "red" || row.checks === "pending"),
    project(row: ForgePrRow, ctx: SliceContext): Item {
      const latestPipeline = row.pipelines[0];
      const measures: Measure[] = [{ kind: "phase", name: row.checks }];
      if (row.head !== undefined) measures.push({ kind: "phase", name: `head:${row.head.slice(0, 8)}` });
      if (row.pipelinesTotal > 0) measures.push({ kind: "count", value: row.pipelinesTotal, label: "pipelines" });

      const pipelineNote =
        latestPipeline === undefined ? "" : ` · pipeline #${String(latestPipeline.pipeline)} ${latestPipeline.state}`;
      const subtitle =
        ctx.audience === "publicLine"
          ? `${row.repo}!${String(row.number)} · checks ${row.checks}`
          : `${row.repo}!${String(row.number)} · checks ${row.checks}${pipelineNote}`;

      return {
        id: `forge.ci:${row.key}`,
        subject: { kind: "pr", repo: row.repo, number: row.number },
        severity: row.checks === "red" ? "act" : "notice",
        short: `CI ${row.checks} ${shortRepoPath(row.path)}!${String(row.number)}`,
        title: row.title,
        subtitle,
        origin: "external",
        measures,
        open: target.pr(row.repo, row.number, { section: "checks" }),
        commands: ["forge.checks.read", "forge.pipeline.read", "forge.job.read"],
        slice: "forge.ci",
        sortAt: row.changedSeq,
      };
    },
  });

  const reviewsSlice = defineSlice<ForgePrRow>({
    id: "forge.reviews",
    source: prsSource,
    title: "PR Reviews",
    more: target.screen("forge.prs", { filter: "reviews" }),
    scopeMode: "any",
    select: (row) =>
      row.hasPrRow &&
      row.state === "open" &&
      (row.reviews.comments > 0 || row.reviews.approvals > 0 || row.reviews.unapprovals > 0),
    project(row: ForgePrRow, ctx: SliceContext): Item {
      const { approvals, unapprovals, comments, discussionCount } = row.reviews;
      const measures: Measure[] = [];
      if (comments > 0) measures.push({ kind: "count", value: comments, label: "comments" });
      if (discussionCount > 0) measures.push({ kind: "count", value: discussionCount, label: "discussions" });
      if (approvals > 0) measures.push({ kind: "count", value: approvals, label: "approvals" });
      if (unapprovals > 0) measures.push({ kind: "count", value: unapprovals, label: "unapprovals" });

      const parts: string[] = [];
      if (comments > 0) parts.push(`${String(comments)} comments`);
      if (discussionCount > 0) parts.push(`${String(discussionCount)} threads`);
      if (approvals > 0) parts.push(`${String(approvals)} approved`);
      if (unapprovals > 0) parts.push(`${String(unapprovals)} unapproved`);
      if (ctx.audience !== "publicLine" && row.reviews.latestCommentAuthor !== undefined) {
        parts.push(`latest by ${row.reviews.latestCommentAuthor}`);
      } else if (ctx.audience !== "publicLine" && row.reviews.latestReviewer !== undefined) {
        parts.push(`review by ${row.reviews.latestReviewer}`);
      }

      return {
        id: `forge.reviews:${row.key}`,
        subject: { kind: "pr", repo: row.repo, number: row.number },
        severity: unapprovals > 0 || discussionCount > 0 ? "act" : comments > 0 ? "notice" : "info",
        short: `${shortRepoPath(row.path)}!${String(row.number)} ${String(comments)}c/${String(approvals)}a`,
        title: row.title,
        subtitle: `${row.repo}!${String(row.number)} · ${parts.join(" · ")}`,
        origin: "external",
        measures,
        open: target.pr(row.repo, row.number, { section: "reviews" }),
        commands: ["forge.comment.read", "forge.comment.reply", "forge.comment.resolve"],
        slice: "forge.reviews",
        sortAt: row.reviews.latestSeq || row.changedSeq,
      };
    },
  });

  const mergeSlice = defineSlice<ForgePrRow>({
    id: "forge.merge",
    source: prsSource,
    title: "Pending Merges",
    more: target.screen("forge.prs", { filter: "merge" }),
    scopeMode: "any",
    select: (row) => row.merge !== undefined && ACTIVE_MERGE_PHASES.has(row.merge.phase),
    project(row: ForgePrRow): Item | null {
      const merge = row.merge;
      if (merge === undefined) return null;
      const measures: Measure[] = [{ kind: "phase", name: merge.mode ?? merge.phase }];
      if (merge.expectHead !== undefined) {
        measures.push({ kind: "phase", name: `head:${merge.expectHead.slice(0, 8)}` });
      }
      const modeLabel = merge.mode === undefined ? merge.phase : `${merge.phase} (${merge.mode})`;
      const headSuffix = merge.expectHead === undefined ? "" : ` · head ${merge.expectHead.slice(0, 8)}`;

      return {
        id: `forge.merge:${row.key}`,
        subject: { kind: "pr", repo: row.repo, number: row.number },
        severity: merge.phase === "cancelling" ? "act" : "notice",
        short: `${merge.mode ?? merge.phase} ${shortRepoPath(row.path)}!${String(row.number)}`,
        title: row.hasPrRow ? row.title : `${row.repo}!${String(row.number)}`,
        subtitle: `${row.repo}!${String(row.number)} · ${modeLabel}${headSuffix}`,
        origin: "system",
        measures,
        open: target.pr(row.repo, row.number, { section: "merge" }),
        commands: ["forge.pr.merge.pending", "forge.pr.merge.cancel"],
        slice: "forge.merge",
        sortAt: row.changedSeq,
      };
    },
  });

  const pollSlice = defineSlice<ForgePollRow>({
    id: "forge.poll",
    source: pollSource,
    title: "Forge Polling",
    more: target.screen("forge.prs"),
    scopeMode: "global",
    globalUrgent: true,
    project(row: ForgePollRow): Item {
      const stateName =
        row.lastError !== undefined
          ? "error"
          : row.eventsMissed === true
            ? "events-missed"
            : row.lastOkAt !== undefined
              ? "healthy"
              : "pending";
      const measures: Measure[] = [{ kind: "phase", name: stateName }];
      if (row.lastOkAt !== undefined) {
        measures.push({ kind: "time", at: row.lastOkAt, meaning: "since", label: "last ok" });
      } else if (row.lastPassAt !== undefined) {
        measures.push({ kind: "time", at: row.lastPassAt, meaning: "since", label: "last pass" });
      }

      return {
        id: `forge.poll:${row.repoKey}`,
        subject: { kind: "forge-repo", id: row.repoKey },
        severity:
          row.lastError !== undefined
            ? "urgent"
            : row.eventsMissed === true
              ? "act"
              : row.lastPassAt === undefined
                ? "info"
                : "quiet",
        short: `${shortRepoPath(row.path)} ${stateName}`,
        title: row.repoKey,
        subtitle:
          row.lastError ??
          (row.eventsMissed === true
            ? "Event log gap detected; resync recommended"
            : row.lastOkAt !== undefined
              ? "Polling healthy"
              : "Awaiting first poll"),
        origin: "system",
        measures,
        open: target.screen("forge.prs", { repo: row.repoKey }),
        commands: ["forge.repo.status", "forge.repo.sync"],
        slice: "forge.poll",
        sortAt: row.lastPassAt ?? 0,
      };
    },
  });

  const uiModule = defineUiModule({
    id: "forge",
    entry: uiEntry,
    screens: [
      {
        id: "forge.prs",
        title: "Pull Requests",
        description: "Watched repositories, pull requests, CI checks, pending merges, and poll health",
        params: z.object({
          repo: z.string().optional(),
          filter: z.enum(["open", "all", "merged", "closed", "ci", "reviews", "merge"]).optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: ["forge.repo.watch", "forge.repo.sync", "forge.pr.list"],
      },
      {
        id: "forge.pr",
        title: "Pull Request",
        description: "Inspect a pull request's head SHA, CI pipelines and jobs, comments, and merge controls",
        owns: "pr",
        params: z.object({
          repo: z.string().min(1),
          number: z.coerce.number().int().positive(),
          section: z.enum(["overview", "checks", "reviews", "merge", "evidence"]).optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: [
          "forge.pr.read",
          "forge.checks.read",
          "forge.pipeline.read",
          "forge.job.read",
          "forge.job.log",
          "forge.comment.read",
          "forge.comment.create",
          "forge.comment.reply",
          "forge.comment.resolve",
          "forge.pr.merge",
          "forge.pr.merge.cancel",
        ],
      },
    ],
  });

  return {
    prsSource,
    pollSource,
    sources: [prsSource, pollSource],
    slices: [prsSlice, ciSlice, reviewsSlice, mergeSlice, pollSlice],
    uiModule,
  };
}
