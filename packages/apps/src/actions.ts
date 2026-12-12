/**
 * Action implementations for `@niwa-labs/apps`:
 * `app.publish`, `app.list`, `app.get`, `app.activate`, `app.remove`, `app.open`, `app.report`.
 */

import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  NotSent,
  action,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  previewText,
  stableJson,
} from "@niwa-labs/core";
import type { Action, Caller, JournalReader } from "@niwa-labs/core";
import { kvDelete, kvList } from "@niwa-labs/kv/records";
import type { PluginApi, PluginDb } from "@niwa-labs/plugin";
import { SessionMarked, SessionStarted } from "@niwa-labs/sessions/records";

import { appReportsTable, appVersionsTable, appWorkflowsTable, appsTable } from "./db.ts";
import type { AppRow, AppVersionRow } from "./db.ts";
import { AppRefusal } from "./errors.ts";
import {
  AppActivated,
  AppId,
  AppOpened,
  AppPublished,
  AppRemoved,
  AppReported,
  AppVersion,
  appActivate,
  appGet,
  appKvNamespace,
  appList,
  appOpen,
  appPublish,
  appRemove,
  appReport,
} from "./records.ts";
import type {
  AppDetail,
  AppReportEntry,
  AppReportKind,
  AppSummary,
  AppVersionSummary,
  AppWorkflowEntry,
} from "./records.ts";
import {
  collectBundle,
  commitStagedBundle,
  hashBundleFiles,
  listStoredAppFiles,
  parseAppConfig,
  purgeAppStorage,
  readVersionManifest,
  resolveBundleMetadata,
  stageBundleFiles,
  verifyStoredVersion,
  writeVersionManifest,
} from "./store.ts";
import type { BundleSource } from "./store.ts";
import {
  checkBundleWorkflows,
  discoverBundleWorkflows,
  registerBundleWorkflows,
  uninstallAppTriggers,
} from "./workflows.ts";
import type { ExistingWorkflowBinding } from "./workflows.ts";

const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_VERSION_LIMIT = 20;
const DEFAULT_REPORT_LIMIT = 20;
const SUMMARY_MAX_FILES = 50;
const SUMMARY_MAX_STACK_CHARS = 1000;

const AppListCursorKeySchema = z.tuple([
  z.number().int().min(0).max(1),
  z.number().int().nonnegative(),
  z.string().min(1),
]);

/** Runtime dependencies injected from `apps()` plugin setup into the action handlers. */
export interface AppsActionDeps {
  readonly api: PluginApi;
  readonly home: () => string;
  readonly now: () => number;
  readonly resolveAuthor?: (caller: Caller, journal: JournalReader | undefined) => string | undefined;
}

function requireDb(db: PluginDb | undefined): PluginDb {
  if (db === undefined || !db.open) {
    throw new NotSent("apps are stored in the database, and the host is not serving it");
  }
  return db;
}

function appUrl(id: AppId, path?: string): string {
  const encodedId = encodeURIComponent(String(id));
  if (path === undefined || path === "/") return `/a/${encodedId}/`;
  return `/a/${encodedId}/${path.replace(/^\/+/, "")}`;
}

function appVersionUrl(id: AppId, version: AppVersion): string {
  return `/a/${encodeURIComponent(String(id))}/${String(version)}/`;
}

function appCockpitPath(id: AppId, path?: string): string {
  const base = `/apps/${encodeURIComponent(String(id))}`;
  if (path === undefined || path === "/") return base;
  return `${base}?path=${encodeURIComponent(path)}`;
}

function parseJsonStringArray(raw: string | null): string[] | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return undefined;
  }
}

function parseJsonStringRecord(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function normalizeOpenPath(raw: string): string {
  if (/[\0\r\n\\]/.test(raw)) {
    throw new AppRefusal("invalid-path", `invalid app path "${raw}"`);
  }
  const withSlash = raw.startsWith("/") ? raw : `/${raw}`;
  const pathOnly = withSlash.split(/[?#]/, 1)[0] ?? withSlash;
  if (pathOnly.split("/").some((segment) => segment === "..")) {
    throw new AppRefusal("invalid-path", `app path "${raw}" must not contain ".." segments`);
  }
  return withSlash;
}

/**
 * Resolve the authoring session id when the caller is a session client.
 *
 * A live Niwa session authenticates with a principal whose `id` is its `NIWA_SESSION_MARK`.
 * We resolve `mark -> SessionMarked.session -> SessionStarted.id` (`s-...`) from the journal,
 * falling back to `principal.id` (e.g. when a token was minted directly with a session id).
 */
export function resolveSessionAuthor(caller: Caller, journal: JournalReader | undefined): string | undefined {
  if (caller.kind !== "client" || caller.principal?.kind !== "session") return undefined;
  const principalId = String(caller.principal.id);
  if (journal !== undefined) {
    const marked = journal.find({ type: SessionMarked.name, field: "mark", equals: principalId }).at(-1);
    if (marked !== undefined) {
      const parsedMark = SessionMarked.schema.safeParse(marked.data);
      if (parsedMark.success) {
        const sessionRef = parsedMark.data.session;
        const started = journal.find({ type: SessionStarted.name, field: "session", equals: sessionRef }).at(-1);
        if (started !== undefined) {
          const parsedStart = SessionStarted.schema.safeParse(started.data);
          if (parsedStart.success) return String(parsedStart.data.id);
        }
        return String(sessionRef);
      }
    }
  }
  return principalId;
}

/** Per-app-id async mutex preventing interleaved disk/workflow/head mutations for the same app. */
class AppLockTable {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.#tails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => gate);
    this.#tails.set(id, tail);
    await prior;
    try {
      return await fn();
    } finally {
      release();
      if (this.#tails.get(id) === tail) {
        this.#tails.delete(id);
      }
    }
  }
}

function readExistingWorkflows(db: PluginDb, id: AppId): Map<string, ExistingWorkflowBinding> {
  const rows = db.client
    .select()
    .from(appWorkflowsTable)
    .where(eq(appWorkflowsTable.appId, String(id)))
    .all();
  return new Map(
    rows.map((row) => [
      row.name,
      { workflowId: row.workflowId, installationId: row.installationId },
    ]),
  );
}

function workflowsRecordFromMap(map: ReadonlyMap<string, ExistingWorkflowBinding>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, binding] of [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    out[name] = binding.workflowId;
  }
  return out;
}

function projectVersionSummary(row: AppVersionRow, activeHead: string | null): AppVersionSummary {
  const external = parseJsonStringArray(row.externalJson);
  return {
    version: AppVersion.parse(row.version),
    title: row.title,
    ...(row.description === null ? {} : { description: row.description }),
    ...(row.icon === null ? {} : { icon: row.icon }),
    entry: row.entry,
    ...(row.note === null ? {} : { note: row.note }),
    ...(row.author === null ? {} : { author: row.author }),
    workflows: parseJsonStringRecord(row.workflowsJson),
    ...(external === undefined ? {} : { external }),
    fileCount: row.fileCount,
    totalBytes: row.totalBytes,
    createdAt: row.createdAt,
    active: activeHead !== null && row.version === activeHead,
  };
}

/** Build all 7 actions of `@niwa-labs/apps`. */
export function buildAppsActions(deps: AppsActionDeps): readonly Action<any, any>[] {
  const { api, home, now } = deps;
  const resolveAuthor = deps.resolveAuthor ?? resolveSessionAuthor;
  const locks = new AppLockTable();

  const publishAction = action(appPublish, {
    recovery: "repeat",
    effect: "write",
    world: "local",
    idempotent: true,
    run: async (input, ctx) => {
      const db = requireDb(api.db);
      const id = input.id;

      return locks.run(String(id), async () => {
        const homeDir = home();
        const timestamp = Math.trunc(now());
        const existingApp = db.client
          .select()
          .from(appsTable)
          .where(eq(appsTable.id, String(id)))
          .get();
        const existingWorkflows = readExistingWorkflows(db, id);

        const source: BundleSource =
          input.html !== undefined
            ? { kind: "html", html: input.html }
            : input.file !== undefined
              ? { kind: "file", file: input.file }
              : { kind: "dir", dir: input.dir! };

        const collected = collectBundle(source);
        const config = parseAppConfig(collected.files);
        const meta = resolveBundleMetadata({
          id,
          files: collected.files,
          defaultEntry: collected.defaultEntry,
          config,
          input,
          existingPinned: existingApp === undefined ? undefined : existingApp.pinned !== 0,
        });

        const hashed = hashBundleFiles(collected.files);
        const version = hashed.version;
        const discoveredWorkflows = discoverBundleWorkflows(collected.files);
        const callerAuthor = resolveAuthor(ctx.caller, api.journal?.());
        const previousVersion =
          existingApp !== undefined && existingApp.removedAt === null && existingApp.head !== null
            ? AppVersion.parse(existingApp.head)
            : undefined;

        const sameActiveVersion = previousVersion !== undefined && previousVersion === version;
        const storedManifest = sameActiveVersion ? verifyStoredVersion(homeDir, id, version) : undefined;

        if (sameActiveVersion && storedManifest !== undefined && existingApp !== undefined) {
          const prevExternal = parseJsonStringArray(existingApp.externalJson);
          const sameMetadata =
            existingApp.title === meta.title &&
            (existingApp.description ?? undefined) === meta.description &&
            (existingApp.icon ?? undefined) === meta.icon &&
            existingApp.entry === meta.entry &&
            (existingApp.pinned !== 0) === meta.pinned &&
            stableJson(prevExternal ?? null) === stableJson(meta.external ?? null);

          const workflowsMap = workflowsRecordFromMap(existingWorkflows);
          const effectiveAuthor = callerAuthor ?? existingApp.author ?? undefined;

          if (sameMetadata) {
            return {
              id,
              version,
              previousVersion,
              title: existingApp.title,
              ...(existingApp.description === null ? {} : { description: existingApp.description }),
              ...(existingApp.icon === null ? {} : { icon: existingApp.icon }),
              entry: existingApp.entry,
              url: appUrl(id),
              versionUrl: appVersionUrl(id, version),
              cockpitPath: appCockpitPath(id),
              ...(existingApp.author === null ? {} : { author: existingApp.author }),
              ...(prevExternal === undefined ? {} : { external: prevExternal }),
              pinned: existingApp.pinned !== 0,
              workflows: workflowsMap,
              fileCount: hashed.fileCount,
              totalBytes: hashed.totalBytes,
              changed: false,
              createdAt: storedManifest.createdAt,
            };
          }

          // Same bundle bytes, updated metadata (e.g. title / description / pinned / external / entry):
          // refresh `<version>.json` atomically without duplicating the version row.
          writeVersionManifest(homeDir, id, version, {
            id,
            version,
            entry: meta.entry,
            title: meta.title,
            ...(meta.description === undefined ? {} : { description: meta.description }),
            ...(meta.icon === undefined ? {} : { icon: meta.icon }),
            ...(meta.external === undefined ? {} : { external: meta.external }),
            ...(effectiveAuthor === undefined ? {} : { author: effectiveAuthor }),
            workflows: workflowsMap,
            files: hashed.fileHashes,
            createdAt: storedManifest.createdAt,
          });

          ctx.db.transaction((tx) => {
            tx.update(appsTable)
              .set({
                title: meta.title,
                description: meta.description ?? null,
                icon: meta.icon ?? null,
                entry: meta.entry,
                author: effectiveAuthor ?? null,
                externalJson: meta.external === undefined ? null : JSON.stringify(meta.external),
                pinned: meta.pinned ? 1 : 0,
                updatedAt: timestamp,
              })
              .where(eq(appsTable.id, String(id)))
              .run();

            tx.update(appVersionsTable)
              .set({
                title: meta.title,
                description: meta.description ?? null,
                icon: meta.icon ?? null,
                entry: meta.entry,
                ...(input.note === undefined ? {} : { note: input.note }),
                author: effectiveAuthor ?? null,
                externalJson: meta.external === undefined ? null : JSON.stringify(meta.external),
              })
              .where(and(eq(appVersionsTable.appId, String(id)), eq(appVersionsTable.version, String(version))))
              .run();

            tx.emit(AppPublished, {
              id,
              version,
              previousVersion,
              title: meta.title,
              ...(meta.description === undefined ? {} : { description: meta.description }),
              ...(effectiveAuthor === undefined ? {} : { author: effectiveAuthor }),
              ...(input.note === undefined ? {} : { note: input.note }),
              workflows: workflowsMap,
              entry: meta.entry,
              ...(meta.external === undefined ? {} : { external: meta.external }),
              pinned: meta.pinned,
            });
          });

          return {
            id,
            version,
            previousVersion,
            title: meta.title,
            ...(meta.description === undefined ? {} : { description: meta.description }),
            ...(meta.icon === undefined ? {} : { icon: meta.icon }),
            entry: meta.entry,
            url: appUrl(id),
            versionUrl: appVersionUrl(id, version),
            cockpitPath: appCockpitPath(id),
            ...(effectiveAuthor === undefined ? {} : { author: effectiveAuthor }),
            ...(meta.external === undefined ? {} : { external: meta.external }),
            pinned: meta.pinned,
            workflows: workflowsMap,
            fileCount: hashed.fileCount,
            totalBytes: hashed.totalBytes,
            changed: true,
            createdAt: storedManifest.createdAt,
          };
        }

        // New version (or first publish / republish after removal / republishing a prior version hash):
        // 1. Stage bundle files on disk.
        // 2. Check ALL workflows atomically BEFORE committing `<version>/` or moving `head`.
        // 3. Commit `<version>/`, register workflows & triggers, write `<version>.json` LAST.
        // 4. Update SQLite tables and emit `app.published` atomically in one transaction.
        const staged = stageBundleFiles(homeDir, id, collected.files);
        let versionDir: string;
        try {
          await checkBundleWorkflows(ctx, staged.stageDir, discoveredWorkflows, config?.triggers);
          versionDir = commitStagedBundle(homeDir, id, version, staged.stageDir);
        } catch (error) {
          staged.cleanup();
          throw error;
        }

        const { workflowsMap, bindings } = await registerBundleWorkflows(ctx, {
          appId: id,
          versionDir,
          workflows: discoveredWorkflows,
          triggers: config?.triggers,
          existing: existingWorkflows,
        });

        const existingVersionRow = db.client
          .select()
          .from(appVersionsTable)
          .where(and(eq(appVersionsTable.appId, String(id)), eq(appVersionsTable.version, String(version))))
          .get();
        const versionCreatedAt = existingVersionRow?.createdAt ?? timestamp;

        writeVersionManifest(homeDir, id, version, {
          id,
          version,
          entry: meta.entry,
          title: meta.title,
          ...(meta.description === undefined ? {} : { description: meta.description }),
          ...(meta.icon === undefined ? {} : { icon: meta.icon }),
          ...(meta.external === undefined ? {} : { external: meta.external }),
          ...(callerAuthor === undefined ? {} : { author: callerAuthor }),
          workflows: workflowsMap,
          files: hashed.fileHashes,
          createdAt: versionCreatedAt,
        });

        const externalJson = meta.external === undefined ? null : JSON.stringify(meta.external);
        const workflowsJson = JSON.stringify(workflowsMap);

        ctx.db.transaction((tx) => {
          if (existingApp === undefined) {
            tx.insert(appsTable)
              .values({
                id: String(id),
                title: meta.title,
                description: meta.description ?? null,
                icon: meta.icon ?? null,
                entry: meta.entry,
                head: String(version),
                author: callerAuthor ?? null,
                externalJson,
                pinned: meta.pinned ? 1 : 0,
                removedAt: null,
                createdAt: timestamp,
                updatedAt: timestamp,
              })
              .run();
          } else {
            tx.update(appsTable)
              .set({
                title: meta.title,
                description: meta.description ?? null,
                icon: meta.icon ?? null,
                entry: meta.entry,
                head: String(version),
                author: callerAuthor ?? null,
                externalJson,
                pinned: meta.pinned ? 1 : 0,
                removedAt: null,
                updatedAt: timestamp,
              })
              .where(eq(appsTable.id, String(id)))
              .run();
          }

          tx.insert(appVersionsTable)
            .values({
              appId: String(id),
              version: String(version),
              title: meta.title,
              description: meta.description ?? null,
              icon: meta.icon ?? null,
              entry: meta.entry,
              note: input.note ?? null,
              author: callerAuthor ?? null,
              workflowsJson,
              externalJson,
              fileCount: hashed.fileCount,
              totalBytes: hashed.totalBytes,
              createdAt: versionCreatedAt,
            })
            .onConflictDoUpdate({
              target: [appVersionsTable.appId, appVersionsTable.version],
              set: {
                title: meta.title,
                description: meta.description ?? null,
                icon: meta.icon ?? null,
                entry: meta.entry,
                note: input.note ?? existingVersionRow?.note ?? null,
                author: callerAuthor ?? null,
                workflowsJson,
                externalJson,
                fileCount: hashed.fileCount,
                totalBytes: hashed.totalBytes,
              },
            })
            .run();

          tx.delete(appWorkflowsTable).where(eq(appWorkflowsTable.appId, String(id))).run();
          for (const binding of bindings) {
            tx.insert(appWorkflowsTable)
              .values({
                appId: String(id),
                name: binding.name,
                workflowId: binding.workflowId,
                installationId: binding.installationId ?? null,
                updatedAt: timestamp,
              })
              .run();
          }

          tx.emit(AppPublished, {
            id,
            version,
            ...(previousVersion === undefined ? {} : { previousVersion }),
            title: meta.title,
            ...(meta.description === undefined ? {} : { description: meta.description }),
            ...(callerAuthor === undefined ? {} : { author: callerAuthor }),
            ...(input.note === undefined ? {} : { note: input.note }),
            workflows: workflowsMap,
            entry: meta.entry,
            ...(meta.external === undefined ? {} : { external: meta.external }),
            pinned: meta.pinned,
          });
        });

        return {
          id,
          version,
          ...(previousVersion === undefined ? {} : { previousVersion }),
          title: meta.title,
          ...(meta.description === undefined ? {} : { description: meta.description }),
          ...(meta.icon === undefined ? {} : { icon: meta.icon }),
          entry: meta.entry,
          url: appUrl(id),
          versionUrl: appVersionUrl(id, version),
          cockpitPath: appCockpitPath(id),
          ...(callerAuthor === undefined ? {} : { author: callerAuthor }),
          ...(meta.external === undefined ? {} : { external: meta.external }),
          pinned: meta.pinned,
          workflows: workflowsMap,
          fileCount: hashed.fileCount,
          totalBytes: hashed.totalBytes,
          changed: true,
          createdAt: versionCreatedAt,
        };
      });
    },
  });

  const listAction = action(appList, {
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    run: (input) => {
      const db = requireDb(api.db);
      const includeRemoved = input.includeRemoved ?? false;
      const pinnedOnly = input.pinnedOnly ?? false;
      const limit = input.limit ?? DEFAULT_LIST_LIMIT;
      const filterHash = hashCursorFilter({ includeRemoved, pinnedOnly });
      const cursorKey =
        input.cursor === undefined
          ? undefined
          : decodeCursor(input.cursor, {
              action: appList.name,
              filterHash,
              keySchema: AppListCursorKeySchema,
            }).key;

      const baseConditions = [];
      if (!includeRemoved) baseConditions.push(isNull(appsTable.removedAt));
      if (pinnedOnly) baseConditions.push(eq(appsTable.pinned, 1));

      const countQuery = db.client.select({ count: sql<number>`count(*)` }).from(appsTable);
      const total = (
        baseConditions.length === 0
          ? countQuery
          : countQuery.where(baseConditions.length === 1 ? baseConditions[0]! : and(...baseConditions))
      ).get()?.count ?? 0;

      const pageConditions = [...baseConditions];
      if (cursorKey !== undefined) {
        const [cursorPinned, cursorUpdatedAt, cursorId] = cursorKey;
        pageConditions.push(
          or(
            lt(appsTable.pinned, cursorPinned),
            and(eq(appsTable.pinned, cursorPinned), lt(appsTable.updatedAt, cursorUpdatedAt)),
            and(
              eq(appsTable.pinned, cursorPinned),
              eq(appsTable.updatedAt, cursorUpdatedAt),
              gt(appsTable.id, cursorId),
            ),
          )!,
        );
      }

      const selectQuery = db.client.select().from(appsTable);
      const fetched = (
        pageConditions.length === 0
          ? selectQuery
          : selectQuery.where(pageConditions.length === 1 ? pageConditions[0]! : and(...pageConditions))
      )
        .orderBy(desc(appsTable.pinned), desc(appsTable.updatedAt), asc(appsTable.id))
        .limit(limit + 1)
        .all();

      const hasMore = fetched.length > limit;
      const pageRows = hasMore ? fetched.slice(0, limit) : fetched;
      const pageIds = pageRows.map((row) => row.id);

      const workflowsCounts = new Map<string, number>();
      const versionsCounts = new Map<string, number>();
      const reportsCounts = new Map<string, number>();

      if (pageIds.length > 0) {
        for (const row of db.client
          .select({ appId: appWorkflowsTable.appId, count: sql<number>`count(*)` })
          .from(appWorkflowsTable)
          .where(inArray(appWorkflowsTable.appId, pageIds))
          .groupBy(appWorkflowsTable.appId)
          .all()) {
          workflowsCounts.set(row.appId, row.count);
        }
        for (const row of db.client
          .select({ appId: appVersionsTable.appId, count: sql<number>`count(*)` })
          .from(appVersionsTable)
          .where(inArray(appVersionsTable.appId, pageIds))
          .groupBy(appVersionsTable.appId)
          .all()) {
          versionsCounts.set(row.appId, row.count);
        }
        for (const row of db.client
          .select({ appId: appReportsTable.appId, count: sql<number>`count(*)` })
          .from(appReportsTable)
          .where(inArray(appReportsTable.appId, pageIds))
          .groupBy(appReportsTable.appId)
          .all()) {
          reportsCounts.set(row.appId, row.count);
        }
      }

      const apps: AppSummary[] = pageRows.map((row: AppRow) => {
        const id = AppId.parse(row.id);
        const removed = row.removedAt !== null;
        const head = !removed && row.head !== null ? AppVersion.parse(row.head) : undefined;
        const descPreview = row.description === null ? undefined : previewText(row.description, 240);
        return {
          id,
          title: row.title,
          ...(descPreview === undefined
            ? {}
            : {
                description: descPreview.text,
                ...(descPreview.truncated
                  ? { descriptionTruncated: true as const, descriptionTotalChars: descPreview.totalChars }
                  : {}),
              }),
          ...(row.icon === null ? {} : { icon: row.icon }),
          entry: row.entry,
          ...(head === undefined ? {} : { version: head, head }),
          url: appUrl(id),
          cockpitPath: appCockpitPath(id),
          ...(row.author === null ? {} : { author: row.author }),
          pinned: row.pinned !== 0,
          removed,
          ...(row.removedAt === null ? {} : { removedAt: row.removedAt }),
          workflowsCount: workflowsCounts.get(row.id) ?? 0,
          versionsCount: versionsCounts.get(row.id) ?? 0,
          reportsCount: reportsCounts.get(row.id) ?? 0,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      });

      const last = pageRows.at(-1);
      const nextCursor =
        hasMore && last !== undefined
          ? encodeCursor({
              a: appList.name,
              f: filterHash,
              k: [last.pinned !== 0 ? 1 : 0, last.updatedAt, last.id] as const,
            })
          : undefined;

      return {
        apps,
        total,
        ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
      };
    },
  });

  const getAction = action(appGet, {
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    run: (input): AppDetail => {
      const db = requireDb(api.db);
      const id = input.id;
      const detail = input.detail ?? "summary";
      const row = db.client
        .select()
        .from(appsTable)
        .where(eq(appsTable.id, String(id)))
        .get();
      if (row === undefined) {
        throw new AppRefusal("unknown-app", `there is no app "${String(id)}"`);
      }

      const removed = row.removedAt !== null;
      const head = !removed && row.head !== null ? AppVersion.parse(row.head) : undefined;
      const external = parseJsonStringArray(row.externalJson);

      const wfRows = db.client
        .select()
        .from(appWorkflowsTable)
        .where(eq(appWorkflowsTable.appId, String(id)))
        .orderBy(asc(appWorkflowsTable.name))
        .all();
      const workflows: Record<string, string> = {};
      const workflowEntries: AppWorkflowEntry[] = [];
      for (const wf of wfRows) {
        workflows[wf.name] = wf.workflowId;
        workflowEntries.push({
          name: wf.name,
          workflowId: wf.workflowId,
          ...(wf.installationId === null ? {} : { installationId: wf.installationId }),
          updatedAt: wf.updatedAt,
        });
      }

      const allFiles = listStoredAppFiles(home(), id);
      const filesTruncated = detail === "summary" && allFiles.length > SUMMARY_MAX_FILES;
      const files = filesTruncated ? allFiles.slice(0, SUMMARY_MAX_FILES) : allFiles;

      const bundleManifest = detail === "full" && head !== undefined ? readVersionManifest(home(), id, head) : undefined;

      const versionsCount =
        db.client
          .select({ count: sql<number>`count(*)` })
          .from(appVersionsTable)
          .where(eq(appVersionsTable.appId, String(id)))
          .get()?.count ?? 0;

      let versions: AppVersionSummary[] | undefined;
      let versionsTruncated = false;
      if (input.versions === true) {
        const versionLimit = input.versionLimit ?? DEFAULT_VERSION_LIMIT;
        const versionRows = db.client
          .select()
          .from(appVersionsTable)
          .where(eq(appVersionsTable.appId, String(id)))
          .orderBy(desc(appVersionsTable.createdAt), asc(appVersionsTable.version))
          .limit(versionLimit)
          .all();
        versions = versionRows.map((ver) => projectVersionSummary(ver, removed ? null : row.head));
        versionsTruncated = versions.length < versionsCount;
      }

      const reportsCount =
        db.client
          .select({ count: sql<number>`count(*)` })
          .from(appReportsTable)
          .where(eq(appReportsTable.appId, String(id)))
          .get()?.count ?? 0;

      let reports: AppReportEntry[] | undefined;
      let reportsTruncated = false;
      if (input.includeReports === true) {
        const reportLimit = input.reportLimit ?? DEFAULT_REPORT_LIMIT;
        const reportRows = db.client
          .select()
          .from(appReportsTable)
          .where(eq(appReportsTable.appId, String(id)))
          .orderBy(desc(appReportsTable.createdAt), desc(appReportsTable.id))
          .limit(reportLimit)
          .all();
        reports = reportRows.map((rep): AppReportEntry => {
          let stackField:
            | {
                readonly stack: string;
                readonly stackTruncated?: true;
                readonly stackTotalChars?: number;
                readonly stackTotalBytes?: number;
                readonly readHint?: string;
              }
            | undefined;
          if (rep.stack !== null) {
            if (detail === "full") {
              stackField = { stack: rep.stack };
            } else {
              const preview = previewText(rep.stack, SUMMARY_MAX_STACK_CHARS);
              stackField = {
                stack: preview.text,
                ...(preview.truncated
                  ? {
                      stackTruncated: true as const,
                      stackTotalChars: rep.stack.length,
                      stackTotalBytes: Buffer.byteLength(rep.stack, "utf8"),
                      readHint: `Call app.get({ id: "${String(id)}", includeReports: true, detail: "full" }) for complete stacks.`,
                    }
                  : {}),
              };
            }
          }
          return {
            id: rep.id,
            appId: AppId.parse(rep.appId),
            version: AppVersion.parse(rep.version),
            kind: rep.kind as AppReportKind,
            message: rep.message,
            ...(stackField ?? {}),
            ...(rep.source === null ? {} : { source: rep.source }),
            ...(rep.line === null ? {} : { line: rep.line }),
            ...(rep.col === null ? {} : { col: rep.col }),
            createdAt: rep.createdAt,
          };
        });
        reportsTruncated = reports.length < reportsCount;
      }

      return {
        id,
        ...(head === undefined ? {} : { version: head, head }),
        title: row.title,
        ...(row.description === null ? {} : { description: row.description }),
        ...(row.icon === null ? {} : { icon: row.icon }),
        entry: row.entry,
        url: appUrl(id),
        ...(head === undefined ? {} : { versionUrl: appVersionUrl(id, head) }),
        cockpitPath: appCockpitPath(id),
        ...(row.author === null ? {} : { author: row.author }),
        ...(external === undefined ? {} : { external }),
        pinned: row.pinned !== 0,
        removed,
        ...(row.removedAt === null ? {} : { removedAt: row.removedAt }),
        workflows,
        workflowEntries,
        files,
        filesTotal: allFiles.length,
        ...(filesTruncated
          ? {
              filesTruncated: true as const,
              filesReadHint: `Call app.get({ id: "${String(id)}", detail: "full" }) to list all ${String(allFiles.length)} persistent files.`,
            }
          : {}),
        ...(bundleManifest === undefined ? {} : { bundleFiles: bundleManifest.files }),
        versionsCount,
        ...(versions === undefined ? {} : { versions }),
        ...(versionsTruncated
          ? {
              versionsTruncated: true as const,
              versionsReadHint: `Pass versionLimit up to 100 on app.get({ id: "${String(id)}", versions: true }) (total: ${String(versionsCount)}).`,
            }
          : {}),
        reportsCount,
        ...(reports === undefined ? {} : { reports }),
        ...(reportsTruncated
          ? {
              reportsTruncated: true as const,
              reportsReadHint: `Pass reportLimit up to 100 on app.get({ id: "${String(id)}", includeReports: true }) (total: ${String(reportsCount)}).`,
            }
          : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    },
  });

  const activateAction = action(appActivate, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    idempotent: true,
    run: async (input, ctx) => {
      const db = requireDb(api.db);
      const { id, version } = input;

      return locks.run(String(id), async () => {
        const timestamp = Math.trunc(now());
        const appRow = db.client
          .select()
          .from(appsTable)
          .where(eq(appsTable.id, String(id)))
          .get();
        if (appRow === undefined) {
          throw new AppRefusal("unknown-app", `there is no app "${String(id)}"`);
        }

        const versionRow = db.client
          .select()
          .from(appVersionsTable)
          .where(and(eq(appVersionsTable.appId, String(id)), eq(appVersionsTable.version, String(version))))
          .get();
        if (versionRow === undefined) {
          throw new AppRefusal("unknown-version", `app "${String(id)}" has no published version "${String(version)}"`);
        }

        if (verifyStoredVersion(home(), id, version) === undefined) {
          throw new AppRefusal(
            "corrupt-version",
            `stored files for app "${String(id)}" version "${String(version)}" are missing or invalid; republish the app`,
          );
        }

        const previousVersion =
          appRow.removedAt === null && appRow.head !== null ? AppVersion.parse(appRow.head) : undefined;
        if (previousVersion === version) {
          return {
            id,
            version,
            previousVersion,
            title: appRow.title,
            entry: appRow.entry,
            url: appUrl(id),
            versionUrl: appVersionUrl(id, version),
            changed: false,
          };
        }

        const versionWorkflows = parseJsonStringRecord(versionRow.workflowsJson);

        ctx.db.transaction((tx) => {
          const existingInstallations = new Map(
            tx
              .select({ name: appWorkflowsTable.name, installationId: appWorkflowsTable.installationId })
              .from(appWorkflowsTable)
              .where(eq(appWorkflowsTable.appId, String(id)))
              .all()
              .map((r) => [r.name, r.installationId] as const),
          );

          tx.update(appsTable)
            .set({
              head: String(version),
              title: versionRow.title,
              description: versionRow.description,
              icon: versionRow.icon,
              entry: versionRow.entry,
              author: versionRow.author,
              externalJson: versionRow.externalJson,
              removedAt: null,
              updatedAt: timestamp,
            })
            .where(eq(appsTable.id, String(id)))
            .run();

          tx.delete(appWorkflowsTable).where(eq(appWorkflowsTable.appId, String(id))).run();
          for (const [name, workflowId] of Object.entries(versionWorkflows)) {
            tx.insert(appWorkflowsTable)
              .values({
                appId: String(id),
                name,
                workflowId,
                installationId: existingInstallations.get(name) ?? null,
                updatedAt: timestamp,
              })
              .run();
          }

          tx.emit(AppActivated, {
            id,
            version,
            ...(previousVersion === undefined ? {} : { previousVersion }),
          });
        });

        return {
          id,
          version,
          ...(previousVersion === undefined ? {} : { previousVersion }),
          title: versionRow.title,
          entry: versionRow.entry,
          url: appUrl(id),
          versionUrl: appVersionUrl(id, version),
          changed: true,
        };
      });
    },
  });

  const removeAction = action(appRemove, {
    recovery: "repeat",
    effect: "write",
    classify: (input) => (input.purge ? "write" : "record"),
    world: "local",
    destructive: true,
    run: async (input, ctx) => {
      const db = requireDb(api.db);
      const id = input.id;
      const purge = input.purge === true;

      return locks.run(String(id), async () => {
        const timestamp = Math.trunc(now());
        const appRow = db.client
          .select()
          .from(appsTable)
          .where(eq(appsTable.id, String(id)))
          .get();
        if (appRow === undefined) {
          throw new AppRefusal("unknown-app", `there is no app "${String(id)}"`);
        }

        const existingWorkflows = readExistingWorkflows(db, id);
        const uninstalledTriggers = await uninstallAppTriggers(ctx, existingWorkflows.values());

        if (!purge) {
          const wasActive = appRow.removedAt === null;
          ctx.db.transaction((tx) => {
            tx.update(appsTable)
              .set({
                head: null,
                removedAt: appRow.removedAt ?? timestamp,
                updatedAt: timestamp,
              })
              .where(eq(appsTable.id, String(id)))
              .run();
            tx.update(appWorkflowsTable)
              .set({ installationId: null, updatedAt: timestamp })
              .where(eq(appWorkflowsTable.appId, String(id)))
              .run();
            if (wasActive) {
              tx.emit(AppRemoved, { id });
            }
          });
          return {
            id,
            removed: wasActive,
            purged: false,
            deletedKvKeys: 0,
            uninstalledTriggers,
          };
        }

        // Purge mode: delete every key in KV namespace `app:<id>`, remove `<home>/apps/<id>`,
        // and remove all read-model rows while recording `app.removed { id, purge: true }`.
        const namespace = appKvNamespace(id);
        const keysToDelete: string[] = [];
        let cursor: string | undefined;
        for (;;) {
          const page = await ctx.step(kvList, {
            namespace,
            limit: 1000,
            ...(cursor === undefined ? {} : { cursor }),
          });
          for (const entry of page.entries) keysToDelete.push(entry.key);
          if (!page.hasMore || page.nextCursor === undefined) break;
          cursor = page.nextCursor;
        }

        let deletedKvKeys = 0;
        for (const key of keysToDelete) {
          const res = await ctx.step(kvDelete, { namespace, key });
          if (res.deleted) deletedKvKeys += 1;
        }

        purgeAppStorage(home(), id);

        ctx.db.transaction((tx) => {
          tx.delete(appReportsTable).where(eq(appReportsTable.appId, String(id))).run();
          tx.delete(appWorkflowsTable).where(eq(appWorkflowsTable.appId, String(id))).run();
          tx.delete(appVersionsTable).where(eq(appVersionsTable.appId, String(id))).run();
          tx.delete(appsTable).where(eq(appsTable.id, String(id))).run();
          tx.emit(AppRemoved, { id, purge: true });
        });

        return {
          id,
          removed: true,
          purged: true,
          deletedKvKeys,
          uninstalledTriggers,
        };
      });
    },
  });

  const openAction = action(appOpen, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    run: async (input, ctx) => {
      const db = requireDb(api.db);
      const id = input.id;
      const appRow = db.client
        .select()
        .from(appsTable)
        .where(eq(appsTable.id, String(id)))
        .get();
      if (appRow === undefined) {
        throw new AppRefusal("unknown-app", `there is no app "${String(id)}"`);
      }
      if (appRow.removedAt !== null || appRow.head === null) {
        throw new AppRefusal("removed", `app "${String(id)}" has been removed and has no active version`);
      }

      const path = input.path === undefined ? undefined : normalizeOpenPath(input.path);
      const version = AppVersion.parse(appRow.head);
      await ctx.emit(AppOpened, {
        id,
        ...(path === undefined ? {} : { path }),
      });

      return {
        id,
        version,
        ...(path === undefined ? {} : { path }),
        url: appUrl(id, path),
        cockpitPath: appCockpitPath(id, path),
      };
    },
  });

  const reportAction = action(appReport, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    run: (input, ctx) => {
      const db = requireDb(api.db);
      const { id, version } = input;
      const kind: AppReportKind = input.kind ?? "error";
      const timestamp = Math.trunc(now());

      const appRow = db.client
        .select({ id: appsTable.id })
        .from(appsTable)
        .where(eq(appsTable.id, String(id)))
        .get();
      if (appRow === undefined) {
        throw new AppRefusal("unknown-app", `there is no app "${String(id)}"`);
      }

      const versionRow = db.client
        .select({ version: appVersionsTable.version })
        .from(appVersionsTable)
        .where(and(eq(appVersionsTable.appId, String(id)), eq(appVersionsTable.version, String(version))))
        .get();
      if (versionRow === undefined) {
        throw new AppRefusal("unknown-version", `app "${String(id)}" has no published version "${String(version)}"`);
      }

      const reportId = ctx.db.transaction((tx) => {
        const inserted = tx
          .insert(appReportsTable)
          .values({
            appId: String(id),
            version: String(version),
            kind,
            message: input.message,
            stack: input.stack ?? null,
            source: input.source ?? null,
            line: input.line ?? null,
            col: input.col ?? null,
            createdAt: timestamp,
          })
          .returning({ id: appReportsTable.id })
          .get();

        tx.emit(AppReported, {
          id,
          version,
          kind,
          message: input.message,
          ...(input.stack === undefined ? {} : { stack: input.stack }),
          ...(input.source === undefined ? {} : { source: input.source }),
          ...(input.line === undefined ? {} : { line: input.line }),
          ...(input.col === undefined ? {} : { col: input.col }),
        });

        return inserted.id;
      });

      return {
        reportId,
        id,
        version,
        kind,
        createdAt: timestamp,
      };
    },
  });

  return [
    publishAction,
    listAction,
    getAction,
    activateAction,
    removeAction,
    openAction,
    reportAction,
  ];
}
