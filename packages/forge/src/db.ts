/**
 * Indexed Drizzle ORM tables for `@niwa-labs/niwa-forge`:
 * - `forge_repos`: watched repositories and their initial event cursors.
 * - `forge_prs` & `forge_pr_pipelines`: observed pull request state, versions, and latest pipelines.
 * - `forge_seen`: per-repository last event cursor, pipeline states, and job states.
 * - `forge_merges` & `forge_merge_operations`: per-PR merge state machine and cut-off check receipts.
 */

import { and, asc, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { ValidationError, decodeCursor, encodeCursor, hashCursorFilter } from "@niwa-labs/niwa/core";
import type { StoredRecord } from "@niwa-labs/niwa/core";
import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/niwa/plugin";

import type { ObservedPr, PrPipeline, PrState } from "./actions.ts";
import { MAX_PIPELINES_SHOWN, PIPELINES_SHOWN } from "./prs.ts";
import {
  ChecksObserved,
  JobObserved,
  PipelineObserved,
  PrClosed,
  PrHead,
  PrMerged,
  PrOpened,
  PrUpdated,
  Pushed,
  PrReview,
  PrComment,
} from "./record-types.ts";
import type { ChecksState, PipelineKind, PrRef, Repo, RunState, Source } from "./record-types.ts";
import type { RepoName } from "./targets.ts";

/** Watched repositories keyed by `<host>/<path>`. */
export const forgeReposTable = sqliteTable(
  "forge_repos",
  {
    repoKey: text("repo_key").primaryKey(),
    host: text("host").notNull(),
    path: text("path").notNull(),
    projectId: integer("project_id").notNull(),
    since: integer("since").notNull(),
  },
  (table) => [index("forge_repos_host_project_idx").on(table.host, table.projectId)],
);

/** Observed pull request state and observation versions, keyed by `(host, project_id, number)`. */
export const forgePrsTable = sqliteTable(
  "forge_prs",
  {
    host: text("host").notNull(),
    projectId: integer("project_id").notNull(),
    number: integer("number").notNull(),
    path: text("path").notNull(),
    state: text("state").notNull(),
    title: text("title").notNull(),
    branch: text("branch").notNull(),
    base: text("base").notNull(),
    draft: integer("draft").notNull(),
    author: text("author"),
    head: text("head"),
    checks: text("checks").notNull(),
    changedSeq: integer("changed_seq").notNull(),
    opens: integer("opens").notNull(),
    closes: integer("closes").notNull(),
    headVersion: integer("head_version").notNull(),
    fieldsVersion: integer("fields_version").notNull(),
    checksVersion: integer("checks_version").notNull(),
    checksHead: text("checks_head"),
  },
  (table) => [
    primaryKey({ columns: [table.host, table.projectId, table.number] }),
    index("forge_prs_repo_state_idx").on(table.host, table.path, table.state),
    index("forge_prs_changed_idx").on(table.state, table.changedSeq),
  ],
);

/** Observed pipelines belonging to a pull request, keyed by `(host, project_id, pr_number, pipeline)`. */
export const forgePrPipelinesTable = sqliteTable(
  "forge_pr_pipelines",
  {
    host: text("host").notNull(),
    projectId: integer("project_id").notNull(),
    prNumber: integer("pr_number").notNull(),
    pipeline: integer("pipeline").notNull(),
    kind: text("kind").notNull(),
    state: text("state").notNull(),
    sourceSha: text("source_sha").notNull(),
    targetSha: text("target_sha"),
    mergeSha: text("merge_sha"),
  },
  (table) => [
    primaryKey({ columns: [table.host, table.projectId, table.prNumber, table.pipeline] }),
    index("forge_pr_pipelines_pr_idx").on(table.host, table.projectId, table.prNumber, table.pipeline),
  ],
);

/** Observed cursors and pipeline/job versions per repository, replacing full-journal `Seen` scans. */
export const forgeSeenTable = sqliteTable(
  "forge_seen",
  {
    host: text("host").notNull(),
    projectId: integer("project_id").notNull(),
    kind: text("kind").notNull(), // "event" | "pipeline" | "job"
    itemId: integer("item_id").notNull(),
    state: text("state").notNull(),
    version: integer("version").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.host, table.projectId, table.kind, table.itemId] }),
    index("forge_seen_repo_kind_idx").on(table.host, table.projectId, table.kind),
  ],
);

export type MergePhase = "open" | "merging" | "armed" | "cancelling" | "merged";

/** Per-PR merge state machine replacing `mergeGuard` and `armedMerges` folds. */
export const forgeMergesTable = sqliteTable(
  "forge_merges",
  {
    mergeKey: text("merge_key").primaryKey(),
    host: text("host").notNull(),
    path: text("path").notNull(),
    projectId: integer("project_id").notNull(),
    prNumber: integer("pr_number").notNull(),
    phase: text("phase").notNull(),
    operation: text("operation").notNull(),
    basedOn: text("based_on"),
    mode: text("mode"),
    externalId: text("external_id"),
    expectHead: text("expect_head"),
    method: text("method"),
    whenMode: text("when_mode"),
  },
  (table) => [
    index("forge_merges_phase_idx").on(table.phase),
    index("forge_merges_repo_phase_idx").on(table.host, table.projectId, table.phase),
  ],
);

/** Per-operation merge/cancel receipts replacing `checkMerge`/`checkCancel` journal scans. */
export const forgeMergeOperationsTable = sqliteTable("forge_merge_operations", {
  operation: text("operation").primaryKey(),
  kind: text("kind").notNull(), // "merge" | "cancel"
  prJson: text("pr_json").notNull(),
  expectHead: text("expect_head"),
  method: text("method"),
  whenMode: text("when_mode"),
  basedOn: text("based_on"),
  mode: text("mode"),
  outcomeType: text("outcome_type"), // "armed" | "refused" | "settled" | "disarmed" | "cancel_refused"
  outcomeJson: text("outcome_json"),
});

/** Per-PR latest review states per reviewer, keyed by `(host, project_id, pr_number, reviewer)`. */
export const forgePrReviewsTable = sqliteTable(
  "forge_pr_reviews",
  {
    host: text("host").notNull(),
    projectId: integer("project_id").notNull(),
    prNumber: integer("pr_number").notNull(),
    reviewer: text("reviewer").notNull(),
    state: text("state").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.host, table.projectId, table.prNumber, table.reviewer] }),
    index("forge_pr_reviews_pr_idx").on(table.host, table.projectId, table.prNumber),
  ],
);

/** Observed comments on pull requests, keyed by `(host, project_id, pr_number, comment_id)`. */
export const forgePrCommentsTable = sqliteTable(
  "forge_pr_comments",
  {
    host: text("host").notNull(),
    projectId: integer("project_id").notNull(),
    prNumber: integer("pr_number").notNull(),
    commentId: integer("comment_id").notNull(),
    discussion: text("discussion"),
    author: text("author").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.host, table.projectId, table.prNumber, table.commentId] }),
    index("forge_pr_comments_pr_idx").on(table.host, table.projectId, table.prNumber),
  ],
);

export const FORGE_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_forge_tables",
    sql: `
CREATE TABLE IF NOT EXISTS forge_repos (
  repo_key   TEXT    PRIMARY KEY,
  host       TEXT    NOT NULL,
  path       TEXT    NOT NULL,
  project_id INTEGER NOT NULL,
  since      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS forge_repos_host_project_idx ON forge_repos (host, project_id);

CREATE TABLE IF NOT EXISTS forge_prs (
  host           TEXT    NOT NULL,
  project_id     INTEGER NOT NULL,
  number         INTEGER NOT NULL,
  path           TEXT    NOT NULL,
  state          TEXT    NOT NULL,
  title          TEXT    NOT NULL,
  branch         TEXT    NOT NULL,
  base           TEXT    NOT NULL,
  draft          INTEGER NOT NULL DEFAULT 0,
  author         TEXT,
  head           TEXT,
  checks         TEXT    NOT NULL DEFAULT 'none',
  changed_seq    INTEGER NOT NULL,
  opens          INTEGER NOT NULL DEFAULT 0,
  closes         INTEGER NOT NULL DEFAULT 0,
  head_version   INTEGER NOT NULL DEFAULT 0,
  fields_version INTEGER NOT NULL DEFAULT 0,
  checks_version INTEGER NOT NULL DEFAULT 0,
  checks_head    TEXT,
  PRIMARY KEY (host, project_id, number)
);
CREATE INDEX IF NOT EXISTS forge_prs_repo_state_idx ON forge_prs (host, path, state);
CREATE INDEX IF NOT EXISTS forge_prs_changed_idx ON forge_prs (state, changed_seq);

CREATE TABLE IF NOT EXISTS forge_pr_pipelines (
  host       TEXT    NOT NULL,
  project_id INTEGER NOT NULL,
  pr_number  INTEGER NOT NULL,
  pipeline   INTEGER NOT NULL,
  kind       TEXT    NOT NULL,
  state      TEXT    NOT NULL,
  source_sha TEXT    NOT NULL,
  target_sha TEXT,
  merge_sha  TEXT,
  PRIMARY KEY (host, project_id, pr_number, pipeline)
);
CREATE INDEX IF NOT EXISTS forge_pr_pipelines_pr_idx
  ON forge_pr_pipelines (host, project_id, pr_number, pipeline);

CREATE TABLE IF NOT EXISTS forge_seen (
  host       TEXT    NOT NULL,
  project_id INTEGER NOT NULL,
  kind       TEXT    NOT NULL,
  item_id    INTEGER NOT NULL,
  state      TEXT    NOT NULL,
  version    INTEGER NOT NULL,
  PRIMARY KEY (host, project_id, kind, item_id)
);
CREATE INDEX IF NOT EXISTS forge_seen_repo_kind_idx ON forge_seen (host, project_id, kind);

CREATE TABLE IF NOT EXISTS forge_merges (
  merge_key   TEXT    PRIMARY KEY,
  host        TEXT    NOT NULL,
  path        TEXT    NOT NULL,
  project_id  INTEGER NOT NULL,
  pr_number   INTEGER NOT NULL,
  phase       TEXT    NOT NULL,
  operation   TEXT    NOT NULL,
  based_on    TEXT,
  mode        TEXT,
  external_id TEXT,
  expect_head TEXT,
  method      TEXT,
  when_mode   TEXT
);
CREATE INDEX IF NOT EXISTS forge_merges_phase_idx ON forge_merges (phase);
CREATE INDEX IF NOT EXISTS forge_merges_repo_phase_idx ON forge_merges (host, project_id, phase);

CREATE TABLE IF NOT EXISTS forge_merge_operations (
  operation    TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  pr_json      TEXT NOT NULL,
  expect_head  TEXT,
  method       TEXT,
  when_mode    TEXT,
  based_on     TEXT,
  mode         TEXT,
  outcome_type TEXT,
  outcome_json TEXT
);
`,
  },
  {
    version: 2,
    name: "create_forge_pr_activity_and_lookup_indexes",
    sql: `
CREATE TABLE IF NOT EXISTS forge_pr_reviews (
  host       TEXT    NOT NULL,
  project_id INTEGER NOT NULL,
  pr_number  INTEGER NOT NULL,
  reviewer   TEXT    NOT NULL,
  state      TEXT    NOT NULL,
  seq        INTEGER NOT NULL,
  PRIMARY KEY (host, project_id, pr_number, reviewer)
);
CREATE INDEX IF NOT EXISTS forge_pr_reviews_pr_idx ON forge_pr_reviews (host, project_id, pr_number);

CREATE TABLE IF NOT EXISTS forge_pr_comments (
  host       TEXT    NOT NULL,
  project_id INTEGER NOT NULL,
  pr_number  INTEGER NOT NULL,
  comment_id INTEGER NOT NULL,
  discussion TEXT,
  author     TEXT    NOT NULL,
  seq        INTEGER NOT NULL,
  PRIMARY KEY (host, project_id, pr_number, comment_id)
);
CREATE INDEX IF NOT EXISTS forge_pr_comments_pr_idx ON forge_pr_comments (host, project_id, pr_number);

CREATE INDEX IF NOT EXISTS forge_prs_host_path_number_idx ON forge_prs (host, path, number);
CREATE INDEX IF NOT EXISTS forge_merges_host_path_pr_idx ON forge_merges (host, path, pr_number);
`,
  },
];

function updateLastEvent(client: DrizzleDb, repo: Repo, source: Source): void {
  if (source.kind !== "event") return;
  const existing = client
    .select({ version: forgeSeenTable.version })
    .from(forgeSeenTable)
    .where(
      and(
        eq(forgeSeenTable.host, repo.host),
        eq(forgeSeenTable.projectId, repo.projectId),
        eq(forgeSeenTable.kind, "event"),
        eq(forgeSeenTable.itemId, 0),
      ),
    )
    .get();
  if (existing === undefined) {
    client
      .insert(forgeSeenTable)
      .values({ host: repo.host, projectId: repo.projectId, kind: "event", itemId: 0, state: "", version: source.id })
      .run();
  } else if (source.id > existing.version) {
    client
      .update(forgeSeenTable)
      .set({ version: source.id })
      .where(
        and(
          eq(forgeSeenTable.host, repo.host),
          eq(forgeSeenTable.projectId, repo.projectId),
          eq(forgeSeenTable.kind, "event"),
          eq(forgeSeenTable.itemId, 0),
        ),
      )
      .run();
  }
}

/** Project one observed forge record into `forge_prs`, `forge_pr_pipelines`, and `forge_seen`. */
export function projectObservedRecord(client: DrizzleDb, stored: StoredRecord): void {
  const atSeq = Number(stored.seq);
  switch (stored.type) {
    case Pushed.name: {
      const parsed = Pushed.schema.safeParse(stored.data);
      if (parsed.success) updateLastEvent(client, parsed.data.repo, parsed.data.source);
      return;
    }
    case PrReview.name: {
      const parsed = PrReview.schema.safeParse(stored.data);
      if (parsed.success) {
        const { pr, reviewer, state, source } = parsed.data;
        updateLastEvent(client, pr.repo, source);
        client
          .insert(forgePrReviewsTable)
          .values({
            host: pr.repo.host,
            projectId: pr.repo.projectId,
            prNumber: pr.number,
            reviewer,
            state,
            seq: atSeq,
          })
          .onConflictDoUpdate({
            target: [
              forgePrReviewsTable.host,
              forgePrReviewsTable.projectId,
              forgePrReviewsTable.prNumber,
              forgePrReviewsTable.reviewer,
            ],
            set: { state, seq: atSeq },
          })
          .run();
      }
      return;
    }
    case PrComment.name: {
      const parsed = PrComment.schema.safeParse(stored.data);
      if (parsed.success) {
        const { pr, comment, discussion, author, source } = parsed.data;
        updateLastEvent(client, pr.repo, source);
        client
          .insert(forgePrCommentsTable)
          .values({
            host: pr.repo.host,
            projectId: pr.repo.projectId,
            prNumber: pr.number,
            commentId: comment,
            discussion: discussion ?? null,
            author,
            seq: atSeq,
          })
          .onConflictDoUpdate({
            target: [
              forgePrCommentsTable.host,
              forgePrCommentsTable.projectId,
              forgePrCommentsTable.prNumber,
              forgePrCommentsTable.commentId,
            ],
            set: { discussion: discussion ?? null, author, seq: atSeq },
          })
          .run();
      }
      return;
    }
    case PrOpened.name: {
      const parsed = PrOpened.schema.safeParse(stored.data);
      if (!parsed.success) return;
      const { pr, title, branch, base, author, reopened, source } = parsed.data;
      updateLastEvent(client, pr.repo, source);
      const before = client
        .select()
        .from(forgePrsTable)
        .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
        .get();
      if (before === undefined) {
        client
          .insert(forgePrsTable)
          .values({
            host: pr.repo.host,
            projectId: pr.repo.projectId,
            number: pr.number,
            path: pr.repo.path,
            state: "open",
            title,
            branch,
            base,
            draft: 0,
            author: author ?? null,
            head: null,
            checks: "none",
            changedSeq: atSeq,
            opens: 1,
            closes: 0,
            headVersion: 0,
            fieldsVersion: 0,
            checksVersion: 0,
            checksHead: null,
          })
          .run();
      } else {
        client
          .update(forgePrsTable)
          .set({
            path: pr.repo.path,
            state: reopened === true ? "open" : before.state,
            title,
            branch,
            base,
            author: author ?? null,
            changedSeq: atSeq,
            opens: before.opens + 1,
          })
          .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
          .run();
      }
      return;
    }
    case PrUpdated.name: {
      const parsed = PrUpdated.schema.safeParse(stored.data);
      if (!parsed.success) return;
      const { pr, title, base, draft, source } = parsed.data;
      updateLastEvent(client, pr.repo, source);
      const version = source.kind === "observed" ? source.version : 0;
      const before = client
        .select({ fieldsVersion: forgePrsTable.fieldsVersion })
        .from(forgePrsTable)
        .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
        .get();
      if (before !== undefined) {
        client
          .update(forgePrsTable)
          .set({
            path: pr.repo.path,
            title,
            base,
            draft: draft ? 1 : 0,
            changedSeq: atSeq,
            fieldsVersion: Math.max(version, before.fieldsVersion),
          })
          .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
          .run();
      }
      return;
    }
    case PrHead.name: {
      const parsed = PrHead.schema.safeParse(stored.data);
      if (!parsed.success) return;
      const { pr, head, source } = parsed.data;
      updateLastEvent(client, pr.repo, source);
      const version = source.kind === "observed" ? source.version : 0;
      const before = client
        .select({ headVersion: forgePrsTable.headVersion })
        .from(forgePrsTable)
        .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
        .get();
      if (before !== undefined) {
        client
          .update(forgePrsTable)
          .set({
            path: pr.repo.path,
            head,
            changedSeq: atSeq,
            headVersion: Math.max(version, before.headVersion),
          })
          .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
          .run();
      }
      return;
    }
    case ChecksObserved.name: {
      const parsed = ChecksObserved.schema.safeParse(stored.data);
      if (!parsed.success) return;
      const { pr, head, state, source } = parsed.data;
      updateLastEvent(client, pr.repo, source);
      const version = source.kind === "observed" ? source.version : 0;
      const before = client
        .select({ checksVersion: forgePrsTable.checksVersion })
        .from(forgePrsTable)
        .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
        .get();
      if (before !== undefined) {
        client
          .update(forgePrsTable)
          .set({
            path: pr.repo.path,
            checks: state,
            checksHead: head,
            changedSeq: atSeq,
            checksVersion: Math.max(version, before.checksVersion),
          })
          .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
          .run();
      }
      return;
    }
    case PipelineObserved.name: {
      const parsed = PipelineObserved.schema.safeParse(stored.data);
      if (!parsed.success) return;
      const { repo, pipeline, kind, state, sourceSha, targetSha, mergeSha, pr, source } = parsed.data;
      updateLastEvent(client, repo, source);
      const version = source.kind === "observed" ? source.version : 0;
      const prevSeen = client
        .select({ version: forgeSeenTable.version })
        .from(forgeSeenTable)
        .where(
          and(
            eq(forgeSeenTable.host, repo.host),
            eq(forgeSeenTable.projectId, repo.projectId),
            eq(forgeSeenTable.kind, "pipeline"),
            eq(forgeSeenTable.itemId, pipeline),
          ),
        )
        .get();
      const nextVersion = Math.max(version, prevSeen?.version ?? 0);
      client
        .insert(forgeSeenTable)
        .values({ host: repo.host, projectId: repo.projectId, kind: "pipeline", itemId: pipeline, state, version: nextVersion })
        .onConflictDoUpdate({
          target: [forgeSeenTable.host, forgeSeenTable.projectId, forgeSeenTable.kind, forgeSeenTable.itemId],
          set: { state, version: nextVersion },
        })
        .run();

      if (pr !== undefined) {
        const prRow = client
          .select({ number: forgePrsTable.number })
          .from(forgePrsTable)
          .where(and(eq(forgePrsTable.host, repo.host), eq(forgePrsTable.projectId, repo.projectId), eq(forgePrsTable.number, pr)))
          .get();
        if (prRow !== undefined) {
          client
            .update(forgePrsTable)
            .set({ changedSeq: atSeq })
            .where(and(eq(forgePrsTable.host, repo.host), eq(forgePrsTable.projectId, repo.projectId), eq(forgePrsTable.number, pr)))
            .run();
          client
            .insert(forgePrPipelinesTable)
            .values({
              host: repo.host,
              projectId: repo.projectId,
              prNumber: pr,
              pipeline,
              kind,
              state,
              sourceSha,
              targetSha: targetSha ?? null,
              mergeSha: mergeSha ?? null,
            })
            .onConflictDoUpdate({
              target: [forgePrPipelinesTable.host, forgePrPipelinesTable.projectId, forgePrPipelinesTable.prNumber, forgePrPipelinesTable.pipeline],
              set: { kind, state, sourceSha, targetSha: targetSha ?? null, mergeSha: mergeSha ?? null },
            })
            .run();
        }
      }
      return;
    }
    case JobObserved.name: {
      const parsed = JobObserved.schema.safeParse(stored.data);
      if (!parsed.success) return;
      const { repo, job, state, source } = parsed.data;
      updateLastEvent(client, repo, source);
      const version = source.kind === "observed" ? source.version : 0;
      const prevSeen = client
        .select({ version: forgeSeenTable.version })
        .from(forgeSeenTable)
        .where(
          and(
            eq(forgeSeenTable.host, repo.host),
            eq(forgeSeenTable.projectId, repo.projectId),
            eq(forgeSeenTable.kind, "job"),
            eq(forgeSeenTable.itemId, job),
          ),
        )
        .get();
      const nextVersion = Math.max(version, prevSeen?.version ?? 0);
      client
        .insert(forgeSeenTable)
        .values({ host: repo.host, projectId: repo.projectId, kind: "job", itemId: job, state, version: nextVersion })
        .onConflictDoUpdate({
          target: [forgeSeenTable.host, forgeSeenTable.projectId, forgeSeenTable.kind, forgeSeenTable.itemId],
          set: { state, version: nextVersion },
        })
        .run();
      return;
    }
    case PrMerged.name: {
      const parsed = PrMerged.schema.safeParse(stored.data);
      if (!parsed.success) return;
      const { pr, head, source } = parsed.data;
      updateLastEvent(client, pr.repo, source);
      const before = client
        .select({ head: forgePrsTable.head })
        .from(forgePrsTable)
        .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
        .get();
      if (before !== undefined) {
        client
          .update(forgePrsTable)
          .set({
            path: pr.repo.path,
            state: "merged",
            head: head ?? before.head,
            changedSeq: atSeq,
          })
          .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
          .run();
      }
      return;
    }
    case PrClosed.name: {
      const parsed = PrClosed.schema.safeParse(stored.data);
      if (!parsed.success) return;
      const { pr, source } = parsed.data;
      updateLastEvent(client, pr.repo, source);
      const before = client
        .select({ closes: forgePrsTable.closes })
        .from(forgePrsTable)
        .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
        .get();
      if (before !== undefined) {
        client
          .update(forgePrsTable)
          .set({
            path: pr.repo.path,
            state: "closed",
            changedSeq: atSeq,
            closes: before.closes + 1,
          })
          .where(and(eq(forgePrsTable.host, pr.repo.host), eq(forgePrsTable.projectId, pr.repo.projectId), eq(forgePrsTable.number, pr.number)))
          .run();
      }
      return;
    }
  }
}

const PrListCursorKey = z.strictObject({
  isOpen: z.union([z.literal(0), z.literal(1)]),
  changedSeq: z.number().int(),
  host: z.string(),
  projectId: z.number().int(),
  number: z.number().int(),
});

export interface ObservedPrFilter {
  readonly repo?: RepoName | undefined;
  readonly state?: PrState | undefined;
  readonly allStates?: boolean | undefined;
  readonly includePipelines?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

export interface ObservedPrPage {
  readonly items: ObservedPr[];
  readonly nextCursor?: string;
  readonly hasMore?: true;
}

/**
 * Query a page of observed PRs from `forge_prs` FIRST, then enrich ONLY the selected page rows with
 * pipelines when `includePipelines: true`. Defaults to `state: "open"` and `limit: 10`.
 */
export function queryObservedPrs(
  db: PluginDb,
  filter: ObservedPrFilter = {},
  pipelinesShown = PIPELINES_SHOWN,
): ObservedPrPage {
  if (filter.state !== undefined && filter.allStates === true) {
    throw new ValidationError("state and allStates: true cannot be combined");
  }
  const limit = filter.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ValidationError("limit must be an integer between 1 and 100");
  }
  const effectiveState: PrState | undefined = filter.allStates === true ? undefined : (filter.state ?? "open");
  const includePipelines = filter.includePipelines === true;
  const maxPipelines = Math.min(Math.max(1, Math.floor(pipelinesShown)), MAX_PIPELINES_SHOWN);
  const filterHash = hashCursorFilter({
    repo: filter.repo === undefined ? null : `${filter.repo.host}/${filter.repo.path}`,
    state: effectiveState ?? "all",
    includePipelines,
  });
  const decoded =
    filter.cursor === undefined
      ? undefined
      : decodeCursor(filter.cursor, { action: "forge.pr.list", filterHash, keySchema: PrListCursorKey });

  if (!db.open) return { items: [] };

  const isOpenExpr = sql<number>`CASE WHEN ${forgePrsTable.state} = 'open' THEN 1 ELSE 0 END`;
  const conds = [];
  if (effectiveState !== undefined) conds.push(eq(forgePrsTable.state, effectiveState));
  if (filter.repo !== undefined) {
    conds.push(eq(forgePrsTable.host, filter.repo.host));
    conds.push(eq(forgePrsTable.path, filter.repo.path));
  }
  if (decoded !== undefined) {
    const k = decoded.key;
    if (effectiveState === undefined) {
      conds.push(
        or(
          lt(isOpenExpr, k.isOpen),
          and(eq(isOpenExpr, k.isOpen), lt(forgePrsTable.changedSeq, k.changedSeq)),
          and(eq(isOpenExpr, k.isOpen), eq(forgePrsTable.changedSeq, k.changedSeq), gt(forgePrsTable.host, k.host)),
          and(
            eq(isOpenExpr, k.isOpen),
            eq(forgePrsTable.changedSeq, k.changedSeq),
            eq(forgePrsTable.host, k.host),
            gt(forgePrsTable.projectId, k.projectId),
          ),
          and(
            eq(isOpenExpr, k.isOpen),
            eq(forgePrsTable.changedSeq, k.changedSeq),
            eq(forgePrsTable.host, k.host),
            eq(forgePrsTable.projectId, k.projectId),
            lt(forgePrsTable.number, k.number),
          ),
        )!,
      );
    } else {
      conds.push(
        or(
          lt(forgePrsTable.changedSeq, k.changedSeq),
          and(eq(forgePrsTable.changedSeq, k.changedSeq), gt(forgePrsTable.host, k.host)),
          and(eq(forgePrsTable.changedSeq, k.changedSeq), eq(forgePrsTable.host, k.host), gt(forgePrsTable.projectId, k.projectId)),
          and(
            eq(forgePrsTable.changedSeq, k.changedSeq),
            eq(forgePrsTable.host, k.host),
            eq(forgePrsTable.projectId, k.projectId),
            lt(forgePrsTable.number, k.number),
          ),
        )!,
      );
    }
  }

  const baseQuery = db.client.select().from(forgePrsTable);
  const filteredQuery = conds.length === 0 ? baseQuery : baseQuery.where(conds.length === 1 ? conds[0]! : and(...conds));
  const orderedQuery =
    effectiveState === undefined
      ? filteredQuery.orderBy(
          desc(isOpenExpr),
          desc(forgePrsTable.changedSeq),
          asc(forgePrsTable.host),
          asc(forgePrsTable.projectId),
          desc(forgePrsTable.number),
        )
      : filteredQuery.orderBy(
          desc(forgePrsTable.changedSeq),
          asc(forgePrsTable.host),
          asc(forgePrsTable.projectId),
          desc(forgePrsTable.number),
        );
  const rows = orderedQuery.limit(limit + 1).all();

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  const items: ObservedPr[] = pageRows.map((row) => {
    let pipelines: PrPipeline[] | undefined;
    let pipelinesTotal: number | undefined;
    if (includePipelines) {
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
      pipelinesTotal = Number(countRow?.total ?? 0);

      const pipelineRows = db.client
        .select()
        .from(forgePrPipelinesTable)
        .where(prCond)
        .orderBy(desc(forgePrPipelinesTable.pipeline))
        .limit(maxPipelines)
        .all();

      pipelines = pipelineRows.map((p) => ({
        pipeline: p.pipeline,
        kind: p.kind as PipelineKind,
        state: p.state as RunState,
        sourceSha: p.sourceSha,
        ...(p.targetSha === null ? {} : { targetSha: p.targetSha }),
        ...(p.mergeSha === null ? {} : { mergeSha: p.mergeSha }),
      }));
    }

    return {
      pr: { repo: { host: row.host, path: row.path, projectId: row.projectId }, number: row.number },
      state: row.state as PrState,
      title: row.title,
      branch: row.branch,
      base: row.base,
      ...(row.draft !== 0 ? { draft: true as const } : {}),
      ...(row.author === null ? {} : { author: row.author }),
      ...(row.head === null ? {} : { head: row.head }),
      checks: row.checks as ChecksState,
      ...(includePipelines ? { pipelines: pipelines ?? [], pipelinesTotal: pipelinesTotal ?? 0 } : {}),
    };
  });

  if (!hasMore || pageRows.length === 0) return { items };
  const last = pageRows.at(-1)!;
  const nextCursor = encodeCursor({
    a: "forge.pr.list",
    f: filterHash,
    k: {
      isOpen: last.state === "open" ? 1 : 0,
      changedSeq: last.changedSeq,
      host: last.host,
      projectId: last.projectId,
      number: last.number,
    },
  });
  return { items, nextCursor, hasMore: true };
}

/** Load the `Seen` state of one repository directly from `forge_prs` and `forge_seen`. */
export function loadRepoSeenState(db: PluginDb, repo: Repo): {
  lastEvent: number;
  life: Map<number, { state: "open" | "closed" | "merged"; opens: number; closes: number }>;
  heads: Map<number, { head: string; version: number }>;
  fields: Map<number, { title: string; base: string; draft: boolean; version: number }>;
  checks: Map<number, { head: string; state: ChecksState; version: number }>;
  pipelines: Map<number, { state: RunState; version: number }>;
  jobs: Map<number, { state: RunState; version: number }>;
} {
  const life = new Map<number, { state: "open" | "closed" | "merged"; opens: number; closes: number }>();
  const heads = new Map<number, { head: string; version: number }>();
  const fields = new Map<number, { title: string; base: string; draft: boolean; version: number }>();
  const checks = new Map<number, { head: string; state: ChecksState; version: number }>();
  const pipelines = new Map<number, { state: RunState; version: number }>();
  const jobs = new Map<number, { state: RunState; version: number }>();
  let lastEvent = 0;

  if (!db.open) return { lastEvent, life, heads, fields, checks, pipelines, jobs };

  const prRows = db.client
    .select()
    .from(forgePrsTable)
    .where(and(eq(forgePrsTable.host, repo.host), eq(forgePrsTable.projectId, repo.projectId)))
    .all();

  for (const row of prRows) {
    life.set(row.number, { state: row.state as "open" | "closed" | "merged", opens: row.opens, closes: row.closes });
    fields.set(row.number, { title: row.title, base: row.base, draft: row.draft !== 0, version: row.fieldsVersion });
    if (row.head !== null && row.headVersion > 0) {
      heads.set(row.number, { head: row.head, version: row.headVersion });
    }
    if (row.checksHead !== null && row.checksVersion > 0) {
      checks.set(row.number, { head: row.checksHead, state: row.checks as ChecksState, version: row.checksVersion });
    }
  }

  const seenRows = db.client
    .select()
    .from(forgeSeenTable)
    .where(
      and(
        eq(forgeSeenTable.host, repo.host),
        eq(forgeSeenTable.projectId, repo.projectId),
        inArray(forgeSeenTable.kind, ["event", "pipeline", "job"]),
      ),
    )
    .all();

  for (const row of seenRows) {
    if (row.kind === "event") {
      lastEvent = Math.max(lastEvent, row.version);
    } else if (row.kind === "pipeline") {
      pipelines.set(row.itemId, { state: row.state as RunState, version: row.version });
    } else if (row.kind === "job") {
      jobs.set(row.itemId, { state: row.state as RunState, version: row.version });
    }
  }

  return { lastEvent, life, heads, fields, checks, pipelines, jobs };
}
