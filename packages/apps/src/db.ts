/**
 * SQLite read-model tables and additive Drizzle migrations for `@niwa-labs/apps`.
 */

import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { PluginMigration } from "@niwa-labs/plugin";

/** Current head summary and metadata of each published app. */
export const appsTable = sqliteTable(
  "apps",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    description: text("description"),
    icon: text("icon"),
    entry: text("entry").notNull(),
    head: text("head"),
    author: text("author"),
    externalJson: text("external_json"),
    pinned: integer("pinned").notNull().default(0),
    removedAt: integer("removed_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("apps_pinned_updated_idx").on(table.pinned, table.updatedAt, table.id),
    index("apps_removed_idx").on(table.removedAt),
  ],
);

/** Immutable published versions of each app, keyed by `(app_id, version)`. */
export const appVersionsTable = sqliteTable(
  "app_versions",
  {
    appId: text("app_id").notNull(),
    version: text("version").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    icon: text("icon"),
    entry: text("entry").notNull(),
    note: text("note"),
    author: text("author"),
    workflowsJson: text("workflows_json").notNull(),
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

/** Mapping of app workflow stem name -> registered `wf-...` id (and optional `sub-...` installation id). */
export const appWorkflowsTable = sqliteTable(
  "app_workflows",
  {
    appId: text("app_id").notNull(),
    name: text("name").notNull(),
    workflowId: text("workflow_id").notNull(),
    installationId: text("installation_id"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.appId, table.name] }),
    index("app_workflows_wf_id_idx").on(table.workflowId),
  ],
);

/** Runtime errors, unhandled rejections, and custom diagnostics reported by app pages. */
export const appReportsTable = sqliteTable(
  "app_reports",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appId: text("app_id").notNull(),
    version: text("version").notNull(),
    kind: text("kind").notNull(),
    message: text("message").notNull(),
    stack: text("stack"),
    source: text("source"),
    line: integer("line"),
    col: integer("col"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("app_reports_app_created_idx").on(table.appId, table.createdAt, table.id)],
);

export type AppRow = typeof appsTable.$inferSelect;
export type AppVersionRow = typeof appVersionsTable.$inferSelect;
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
];
