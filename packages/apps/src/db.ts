/**
 * SQLite read-model tables and additive Drizzle migrations for `@niwa-labs/niwa-apps`.
 */

import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { PluginMigration } from "@niwa-labs/niwa/plugin";

/** Current head summary, generation pointer, schema, and policy of each published app. */
export const appsTable = sqliteTable(
  "apps",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    description: text("description"),
    icon: text("icon"),
    entry: text("entry").notNull(),
    head: text("head"),
    generation: integer("generation").notNull().default(0),
    author: text("author"),
    externalJson: text("external_json"),
    dataSchemaJson: text("data_schema_json"),
    permissionsJson: text("permissions_json"),
    approvedActionsJson: text("approved_actions_json"),
    approvedExternalJson: text("approved_external_json"),
    pinned: integer("pinned").notNull().default(0),
    ownerOnly: integer("owner_only").notNull().default(0),
    audienceJson: text("audience_json"),
    removedAt: integer("removed_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("apps_pinned_updated_idx").on(table.pinned, table.updatedAt, table.id),
    index("apps_removed_idx").on(table.removedAt),
  ],
);

/** Immutable published releases of each app, keyed by `(app_id, version)`. */
export const appVersionsTable = sqliteTable(
  "app_versions",
  {
    appId: text("app_id").notNull(),
    version: text("version").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    icon: text("icon"),
    entry: text("entry").notNull(),
    builtEntry: text("built_entry"),
    sdkVersion: text("sdk_version").notNull().default("2"),
    scriptHashesJson: text("script_hashes_json"),
    note: text("note"),
    author: text("author"),
    workflowsJson: text("workflows_json").notNull(),
    workflowBindingsJson: text("workflow_bindings_json").notNull().default("{}"),
    triggerSetJson: text("trigger_set_json").notNull().default("[]"),
    dataSchemaJson: text("data_schema_json"),
    permissionsJson: text("permissions_json"),
    approvalStatus: text("approval_status").notNull().default("approved"),
    pendingPermissionsJson: text("pending_permissions_json"),
    externalJson: text("external_json"),
    fileCount: integer("file_count").notNull(),
    totalBytes: integer("total_bytes").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.appId, table.version] }),
    index("app_versions_app_created_idx").on(table.appId, table.createdAt, table.version),
  ],
);

/** Monotonic generation ledger pinning `(appId, generation, digest, workflowBindings, triggerSet, dataSchema)`. */
export const appGenerationsTable = sqliteTable(
  "app_generations",
  {
    appId: text("app_id").notNull(),
    generation: integer("generation").notNull(),
    digest: text("digest").notNull(),
    workflowBindingsJson: text("workflow_bindings_json").notNull(),
    triggerSetJson: text("trigger_set_json").notNull(),
    dataSchemaJson: text("data_schema_json"),
    permissionsJson: text("permissions_json"),
    activatedAt: integer("activated_at").notNull(),
    activatedBy: text("activated_by"),
  },
  (table) => [
    primaryKey({ columns: [table.appId, table.generation] }),
    index("app_generations_app_digest_idx").on(table.appId, table.digest),
  ],
);

/** Durable trigger firing deduplication ledger keyed by `(appId, generation, triggerId, occurrence)`. */
export const appTriggerOccurrencesTable = sqliteTable(
  "app_trigger_occurrences",
  {
    appId: text("app_id").notNull(),
    generation: integer("generation").notNull(),
    triggerId: text("trigger_id").notNull(),
    occurrence: text("occurrence").notNull(),
    runId: text("run_id"),
    status: text("status").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.appId, table.generation, table.triggerId, table.occurrence] }),
    index("app_trigger_occ_app_gen_idx").on(table.appId, table.generation, table.createdAt),
  ],
);

/** Durable schedule reconciliation jobs written atomically with each generation switch. */
export const appReconcileJobsTable = sqliteTable(
  "app_reconcile_jobs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appId: text("app_id").notNull(),
    generation: integer("generation").notNull(),
    digest: text("digest").notNull(),
    triggerSetJson: text("trigger_set_json").notNull(),
    status: text("status").notNull().default("pending"),
    lastFiredJson: text("last_fired_json"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("app_reconcile_app_status_idx").on(table.appId, table.status, table.generation)],
);

/** Immutable content-addressed cache of registered workflow scripts per `(app_id, script_hash)`. */
export const appWorkflowArtifactsTable = sqliteTable(
  "app_workflow_artifacts",
  {
    appId: text("app_id").notNull(),
    scriptHash: text("script_hash").notNull(),
    workflowId: text("workflow_id").notNull(),
    workflowVersion: text("workflow_version").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.appId, table.scriptHash] })],
);

/** Active generation mapping of app workflow stem name -> pinned workflow id & version. */
export const appWorkflowsTable = sqliteTable(
  "app_workflows",
  {
    appId: text("app_id").notNull(),
    name: text("name").notNull(),
    workflowId: text("workflow_id").notNull(),
    workflowVersion: text("workflow_version"),
    installationId: text("installation_id"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.appId, table.name] }),
    index("app_workflows_wf_id_idx").on(table.workflowId),
  ],
);

/** Sanitized, deduplicated runtime errors reported by sandboxed app pages. */
export const appReportsTable = sqliteTable(
  "app_reports",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appId: text("app_id").notNull(),
    version: text("version").notNull(),
    kind: text("kind").notNull(),
    code: text("code"),
    message: text("message").notNull(),
    stack: text("stack"),
    source: text("source"),
    line: integer("line"),
    col: integer("col"),
    occurrences: integer("occurrences").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    lastSeenAt: integer("last_seen_at"),
  },
  (table) => [index("app_reports_app_created_idx").on(table.appId, table.createdAt, table.id)],
);

export type AppRow = typeof appsTable.$inferSelect;
export type AppVersionRow = typeof appVersionsTable.$inferSelect;
export type AppGenerationRow = typeof appGenerationsTable.$inferSelect;
export type AppWorkflowRow = typeof appWorkflowsTable.$inferSelect;
export type AppReportRow = typeof appReportsTable.$inferSelect;

export const APPS_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_apps_tables",
    sql: `
CREATE TABLE IF NOT EXISTS apps (
  id            TEXT    PRIMARY KEY,
  title         TEXT    NOT NULL,
  description   TEXT,
  icon          TEXT,
  entry         TEXT    NOT NULL,
  head          TEXT,
  author        TEXT,
  external_json TEXT,
  pinned        INTEGER NOT NULL DEFAULT 0,
  removed_at    INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS apps_pinned_updated_idx ON apps (pinned DESC, updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS apps_removed_idx ON apps (removed_at);

CREATE TABLE IF NOT EXISTS app_versions (
  app_id         TEXT    NOT NULL,
  version        TEXT    NOT NULL,
  title          TEXT    NOT NULL,
  description    TEXT,
  icon           TEXT,
  entry          TEXT    NOT NULL,
  note           TEXT,
  author         TEXT,
  workflows_json TEXT    NOT NULL,
  external_json  TEXT,
  file_count     INTEGER NOT NULL,
  total_bytes    INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (app_id, version)
);
CREATE INDEX IF NOT EXISTS app_versions_app_created_idx ON app_versions (app_id, created_at DESC, version ASC);

CREATE TABLE IF NOT EXISTS app_workflows (
  app_id          TEXT    NOT NULL,
  name            TEXT    NOT NULL,
  workflow_id     TEXT    NOT NULL,
  installation_id TEXT,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (app_id, name)
);
CREATE INDEX IF NOT EXISTS app_workflows_wf_id_idx ON app_workflows (workflow_id);

CREATE TABLE IF NOT EXISTS app_reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id     TEXT    NOT NULL,
  version    TEXT    NOT NULL,
  kind       TEXT    NOT NULL,
  message    TEXT    NOT NULL,
  stack      TEXT,
  source     TEXT,
  line       INTEGER,
  col        INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS app_reports_app_created_idx ON app_reports (app_id, created_at DESC, id DESC);
`,
  },
  {
    version: 2,
    name: "add_generation_atomic_releases_and_policies",
    sql: `
ALTER TABLE apps ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE apps ADD COLUMN data_schema_json TEXT;
ALTER TABLE apps ADD COLUMN permissions_json TEXT;
ALTER TABLE apps ADD COLUMN approved_actions_json TEXT;
ALTER TABLE apps ADD COLUMN approved_external_json TEXT;

ALTER TABLE app_versions ADD COLUMN built_entry TEXT;
ALTER TABLE app_versions ADD COLUMN sdk_version TEXT NOT NULL DEFAULT '2';
ALTER TABLE app_versions ADD COLUMN script_hashes_json TEXT;
ALTER TABLE app_versions ADD COLUMN workflow_bindings_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE app_versions ADD COLUMN trigger_set_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE app_versions ADD COLUMN data_schema_json TEXT;
ALTER TABLE app_versions ADD COLUMN permissions_json TEXT;
ALTER TABLE app_versions ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE app_versions ADD COLUMN pending_permissions_json TEXT;

ALTER TABLE app_workflows ADD COLUMN workflow_version TEXT;

ALTER TABLE app_reports ADD COLUMN code TEXT;
ALTER TABLE app_reports ADD COLUMN occurrences INTEGER NOT NULL DEFAULT 1;
ALTER TABLE app_reports ADD COLUMN last_seen_at INTEGER;

CREATE TABLE IF NOT EXISTS app_generations (
  app_id                 TEXT    NOT NULL,
  generation             INTEGER NOT NULL,
  digest                 TEXT    NOT NULL,
  workflow_bindings_json TEXT    NOT NULL,
  trigger_set_json       TEXT    NOT NULL,
  data_schema_json       TEXT,
  permissions_json       TEXT,
  activated_at           INTEGER NOT NULL,
  activated_by           TEXT,
  PRIMARY KEY (app_id, generation)
);
CREATE INDEX IF NOT EXISTS app_generations_app_digest_idx ON app_generations (app_id, digest);

CREATE TABLE IF NOT EXISTS app_trigger_occurrences (
  app_id       TEXT    NOT NULL,
  generation   INTEGER NOT NULL,
  trigger_id   TEXT    NOT NULL,
  occurrence   TEXT    NOT NULL,
  run_id       TEXT,
  status       TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (app_id, generation, trigger_id, occurrence)
);
CREATE INDEX IF NOT EXISTS app_trigger_occ_app_gen_idx ON app_trigger_occurrences (app_id, generation, created_at DESC);

CREATE TABLE IF NOT EXISTS app_reconcile_jobs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id           TEXT    NOT NULL,
  generation       INTEGER NOT NULL,
  digest           TEXT    NOT NULL,
  trigger_set_json TEXT    NOT NULL,
  status           TEXT    NOT NULL DEFAULT 'pending',
  last_fired_json  TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS app_reconcile_app_status_idx ON app_reconcile_jobs (app_id, status, generation DESC);

CREATE TABLE IF NOT EXISTS app_workflow_artifacts (
  app_id           TEXT    NOT NULL,
  script_hash      TEXT    NOT NULL,
  workflow_id      TEXT    NOT NULL,
  workflow_version TEXT    NOT NULL,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (app_id, script_hash)
);
`,
  },
  {
    version: 3,
    name: "add_owner_only_apps",
    sql: "ALTER TABLE apps ADD COLUMN owner_only INTEGER NOT NULL DEFAULT 0;",
  },
  {
    version: 4,
    name: "add_app_audience",
    sql: "ALTER TABLE apps ADD COLUMN audience_json TEXT;",
  },
];
