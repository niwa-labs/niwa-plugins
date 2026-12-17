/**
 * Action implementations for `@niwa-labs/niwa-apps`:
 * `app.publish`, `app.list`, `app.get`, `app.activate`, `app.approve`,
 * `app.workflow.start`, `app.remove`, `app.open`, `app.report`.
 */

import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  DeniedError,
  NotSent,
  action,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  previewText,
  stableJson,
} from "@niwa-labs/niwa/core";
import type { Action, Caller, JournalReader } from "@niwa-labs/niwa/core";
import { kvDelete, kvList } from "@niwa-labs/niwa/kv/records";
import type { PluginApi, PluginDb } from "@niwa-labs/niwa/plugin";
import { SessionMarked, SessionStarted } from "@niwa-labs/niwa/sessions/records";
import { workflowStart } from "@niwa-labs/niwa/workflow/records";

import { APP_SDK_VERSION, buildReleaseDocument } from "./builder.ts";
import {
  appGenerationsTable,
  appReconcileJobsTable,
  appReportsTable,
  appVersionsTable,
  appWorkflowArtifactsTable,
  appWorkflowsTable,
  appsTable,
} from "./db.ts";
import type { AppRow, AppVersionRow } from "./db.ts";
import { AppRefusal } from "./errors.ts";
import { checkDataSchemaCompatibility, evaluateReleasePolicy } from "./policy.ts";
import {
  AppActivated,
  AppApproved,
  AppAudience,
  AppId,
  AppOpened,
  AppPermissionsSchema,
  AppPublished,
  AppRemoved,
  AppReported,
  AppVersion,
  AppWorkflowBindingSchema,
  AppWorkflowRequested,
  AppWorkflowStarted,
  appActivate,
  appApprove,
  appGet,
  appKvNamespace,
  appList,
  appOpen,
  appPublish,
  appRemove,
  appReport,
  appWorkflowStart,
  appWorkflowProvenance,
} from "./records.ts";
import type {
  AppApprovalStatus,
  AppDataSchema,
  AppDetail,
  AppEffectivePolicy,
  AppPermissions,
  AppReportEntry,
  AppReportKind,
  AppSummary,
  AppTriggerSpec,
  AppVersionSummary,
  AppWorkflowBinding,
  AppWorkflowEntry,
} from "./records.ts";
import {
  appVersionDir,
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
  writeStagedBuiltDocument,
  writeVersionManifest,
} from "./store.ts";
import type { BundleSource } from "./store.ts";
import type { AppTriggerEngine } from "./triggers.ts";
import {
  checkBundleWorkflows,
  discoverBundleWorkflows,
  ensureReleaseWorkflowsReady,
  prepareReleaseWorkflows,
} from "./workflows.ts";

const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_VERSION_LIMIT = 20;
const DEFAULT_REPORT_LIMIT = 20;
const SUMMARY_MAX_FILES = 50;
const SUMMARY_MAX_STACK_CHARS = 1000;
const REPORT_DEDUP_WINDOW_MS = 60_000;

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
  readonly triggerEngine: AppTriggerEngine;
  readonly fullAccessPlugins: readonly string[];
  readonly autoApprovedActions?: readonly string[];
  readonly pluginActionPrefixes?: Readonly<Record<string, readonly string[]>>;
  readonly maxBundleBytes?: number;
  readonly buildTimeoutMs?: number;
  readonly resolveAuthor?: (caller: Caller, journal: JournalReader | undefined) => string | undefined;
}

function requireDb(db: PluginDb | undefined): PluginDb {
  if (db === undefined || !db.open) {
    throw new NotSent("apps are stored in the database, and the host is not serving it");
  }
  return db;
}

function isAppOwner(caller: Caller): boolean {
  return caller.kind === "host" || (caller.kind === "client" && caller.principal?.kind === "owner");
}

function assertAppVisibility(row: { ownerOnly: number } | undefined, id: AppId, caller: Caller): void {
  if (row?.ownerOnly && !isAppOwner(caller)) {
    throw new AppRefusal("unknown-app", `there is no app "${String(id)}"`);
  }
}

function readAudience(row: AppRow): string[] | undefined {
  return row.audienceJson === null ? undefined : AppAudience.parse(JSON.parse(row.audienceJson));
}

function requestDigest(value: unknown): AppVersion {
  return AppVersion.parse(createHash("sha256").update(stableJson(value)).digest("hex"));
}

function assertViewer(row: AppRow | undefined, id: AppId, caller: Caller, viewerId?: string): void {
  assertAppVisibility(row, id, caller);
  if (viewerId === undefined) return;
  if (!isAppOwner(caller)) throw new DeniedError("Only a trusted owner may bind an app viewer");
  if (viewerId === "owner" || (row?.ownerOnly && !readAudience(row)?.includes(viewerId))) {
    throw new AppRefusal("unknown-app", `there is no app "${String(id)}"`);
  }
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

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseJsonStringArray(raw: string | null): string[] | undefined {
  if (raw === null) return undefined;
  const parsed = parseJson<unknown>(raw, null);
  if (!Array.isArray(parsed)) return undefined;
  return parsed.filter((item): item is string => typeof item === "string");
}

function parseJsonStringRecord(raw: string): Record<string, string> {
  const parsed = parseJson<unknown>(raw, null);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function parseWorkflowBindings(raw: string | null | undefined, fallbackWorkflowsJson?: string): Record<string, AppWorkflowBinding> {
  const parsed = parseJson<unknown>(raw, null);
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
    return parsed as Record<string, AppWorkflowBinding>;
  }
  if (fallbackWorkflowsJson !== undefined) {
    const simple = parseJsonStringRecord(fallbackWorkflowsJson);
    const out: Record<string, AppWorkflowBinding> = {};
    for (const [name, workflowId] of Object.entries(simple)) {
      out[name] = { workflowId };
    }
    return out;
  }
  return {};
}

function workflowsMapFromBindings(bindings: Readonly<Record<string, AppWorkflowBinding>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, binding] of Object.entries(bindings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    out[name] = binding.workflowId;
  }
  return out;
}

function sanitizeReportText(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/niwa_tok_[A-Za-z0-9._~+/=-]+/gi, "[redacted-token]")
    .replace(/niwa_web=[A-Za-z0-9._~+/=-]+/gi, "niwa_web=[redacted]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted-jwt]")
    .replace(/([?&](?:secret|token|auth|key|cookie|password)=)[^&\s)'"]+/gi, "$1[redacted]")
    .replace(/<[^>]{1,200}>/g, "");
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars);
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

/** Resolve the authoring session id when the caller is a session client. */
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

function assertExpectedHead(
  id: AppId,
  expectedHead: AppVersion | null | undefined,
  currentHead: AppVersion | undefined,
  currentGeneration: number,
): void {
  if (expectedHead === undefined) return;
  if (expectedHead === null) {
    if (currentHead !== undefined) {
      throw new AppRefusal(
        "head-conflict",
        `app "${String(id)}" already exists with active head "${String(currentHead)}" (expectedHead was null)`,
        { currentHead: String(currentHead), generation: currentGeneration },
      );
    }
    return;
  }
  if (currentHead !== expectedHead) {
    throw new AppRefusal(
      "head-conflict",
      `head conflict for app "${String(id)}": expected "${String(expectedHead)}", current head is ${
        currentHead === undefined ? "none" : `"${String(currentHead)}"`
      }`,
      { currentHead: currentHead === undefined ? null : String(currentHead), generation: currentGeneration },
    );
  }
}

function pendingPermissions(row: AppVersionRow): string[] {
  if (row.pendingPermissionsJson === null) throw new AppRefusal("corrupt-version", "Pending release has no permission list");
  return z.array(z.string().min(1)).parse(JSON.parse(row.pendingPermissionsJson));
}

function approvedGrants(app: AppRow, version: AppVersionRow) {
  const actions = new Set(parseJsonStringArray(app.approvedActionsJson) ?? []);
  const external = new Set(parseJsonStringArray(app.approvedExternalJson) ?? []);
  const perms = version.permissionsJson === null ? undefined : AppPermissionsSchema.parse(JSON.parse(version.permissionsJson));
  for (const p of perms?.plugins ?? []) actions.add(p);
  for (const a of perms?.actions ?? []) actions.add(a);
  if (perms?.sessions === true) actions.add("sessions");
  if (perms?.requests === true) actions.add("requests");
  for (const origin of perms?.external ?? []) external.add(origin);
  return {
    approvedActionsJson: actions.size ? JSON.stringify([...actions]) : app.approvedActionsJson,
    approvedExternalJson: external.size ? JSON.stringify([...external]) : app.approvedExternalJson,
  };
}

function approvedCapabilities(deps: AppsActionDeps, app: AppRow, version: AppVersionRow,
  bindings = parseWorkflowBindings(version.workflowBindingsJson, version.workflowsJson)) {
  return computeAppEffectivePolicy(deps,
    { ...app, permissionsJson: version.permissionsJson, ...approvedGrants(app, version) }, bindings).capabilities;
}

function projectVersionSummary(row: AppVersionRow, activeHead: string | null,
  owner?: { deps: AppsActionDeps; app: AppRow }): AppVersionSummary {
  const external = parseJsonStringArray(row.externalJson);
  const workflowBindings = parseWorkflowBindings(row.workflowBindingsJson, row.workflowsJson);
  const triggers = parseJson<AppTriggerSpec[]>(row.triggerSetJson, []);
  const dataSchema = parseJson<AppDataSchema | undefined>(row.dataSchemaJson, undefined);
  const approvalStatus = (row.approvalStatus as AppApprovalStatus) || "approved";

  return {
    version: AppVersion.parse(row.version),
    ...(owner ? { capabilities: approvedCapabilities(owner.deps, owner.app, row, workflowBindings) } : {}),
    ...(owner && row.approvalStatus === "pendingApproval" ? { pendingPermissions: pendingPermissions(row) } : {}),
    title: row.title,
    ...(row.description === null ? {} : { description: row.description }),
    ...(row.icon === null ? {} : { icon: row.icon }),
    entry: row.entry,
    ...(row.note === null ? {} : { note: row.note }),
    ...(row.author === null ? {} : { author: row.author }),
    workflows: parseJsonStringRecord(row.workflowsJson),
    workflowBindings,
    ...(triggers.length === 0 ? {} : { triggers }),
    ...(dataSchema === undefined ? {} : { dataSchema }),
    approvalStatus,
    ...(external === undefined ? {} : { external }),
    fileCount: row.fileCount,
    totalBytes: row.totalBytes,
    createdAt: row.createdAt,
    active: activeHead !== null && row.version === activeHead,
  };
}

function computeAppEffectivePolicy(
  deps: AppsActionDeps,
  appRow: AppRow,
  workflowBindings: Readonly<Record<string, AppWorkflowBinding>>,
  approvalStatus: AppApprovalStatus = "approved",
): AppEffectivePolicy {
  const requested = parseJson<AppPermissions | undefined>(appRow.permissionsJson, undefined);
  const approvedActions = parseJsonStringArray(appRow.approvedActionsJson) ?? [];
  const approvedExternal = parseJsonStringArray(appRow.approvedExternalJson) ?? [];
  const evalResult = evaluateReleasePolicy({
    fullAccessPlugins: deps.fullAccessPlugins,
    ...(deps.autoApprovedActions === undefined ? {} : { autoApprovedActions: deps.autoApprovedActions }),
    ...(deps.pluginActionPrefixes === undefined ? {} : { pluginActionPrefixes: deps.pluginActionPrefixes }),
    requested,
    previouslyApproved: approvedActions,
    previouslyApprovedExternal: approvedExternal,
    workflowBindings,
  });
  return {
    ...evalResult.effectivePolicy,
    approvalStatus,
  };
}

/** Build all actions of `@niwa-labs/niwa-apps`. */
export function buildAppsActions(deps: AppsActionDeps): readonly Action<any, any>[] {
  const { api, home, now, triggerEngine } = deps;
  const resolveAuthor = deps.resolveAuthor ?? resolveSessionAuthor;
  const locks = new AppLockTable();

  // Purge deletes application state, but it must not make an old session or
  // receipt valid again when the same id and bundle are published anew.
  function lastGeneration(id: AppId): number {
    const journal = api.journal?.();
    if (!journal) throw new NotSent("Cannot verify prior app generations without the journal");
    let generation = 0;
    for (const kind of [AppPublished, AppActivated]) {
      for (const record of journal.find({ type: kind.name, field: "id", equals: id })) {
        if (record.actor.issuedBy !== "apps") continue;
        generation = Math.max(generation, kind.schema.parse(record.data).generation ?? 0);
      }
    }
    return generation;
  }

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
        const existingApp = db.client.select().from(appsTable).where(eq(appsTable.id, String(id))).get();
        assertViewer(existingApp, id, ctx.caller, input.viewerId);
        const requireUnusedId = (row: AppRow | undefined) => {
          if (input.createOnly && row) throw new AppRefusal("head-conflict", "App id is already reserved");
        };
        requireUnusedId(existingApp);
        if (input.viewerId !== undefined && (input.audience || input.ownerOnly)) {
          throw new DeniedError("App audience must be assigned by the trusted publisher");
        }
        if ((input.ownerOnly || input.audience) && !isAppOwner(ctx.caller)) {
          throw new DeniedError("Only the owner may create an owner-only app");
        }
        if (input.ownerOnly && input.audience) throw new Error("Choose either ownerOnly or audience");
        const audience = existingApp ? readAudience(existingApp) : input.audience?.toSorted();
        // The owner-only storage flag keeps private apps hidden from all direct delegates,
        // including older consumers and surface projections without a verified audience.
        const ownerOnly = existingApp ? existingApp.ownerOnly === 1 : input.ownerOnly === true || audience !== undefined;
        if (existingApp && ((input.ownerOnly !== undefined && (ownerOnly && !audience) !== input.ownerOnly) ||
            (input.audience && stableJson(input.audience.toSorted()) !== stableJson(audience ?? null)))) {
          throw new Error("App visibility is fixed at creation");
        }
        const currentHead =
          existingApp !== undefined && existingApp.removedAt === null && existingApp.head !== null
            ? AppVersion.parse(existingApp.head)
            : undefined;
        const currentGeneration = existingApp?.generation ?? 0;

        // Pre-flight expectedHead check (re-verified atomically inside SQLite transaction below).
        assertExpectedHead(id, input.expectedHead, currentHead, currentGeneration);

        const source: BundleSource =
          input.html !== undefined
            ? { kind: "html", html: input.html }
            : input.file !== undefined
              ? { kind: "file", file: input.file }
              : { kind: "dir", dir: input.dir! };

        const collected = collectBundle(source, {
          ...(deps.maxBundleBytes === undefined ? {} : { maxBundleBytes: deps.maxBundleBytes }),
        });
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
        if (ownerOnly && !audience && discoveredWorkflows.length !== 0) {
          throw new Error("Owner-only apps cannot register shared workflows");
        }
        if (audience && config?.triggers?.length) throw new Error("Private apps cannot register shared triggers");
        const callerAuthor = resolveAuthor(ctx.caller, api.journal?.());

        // Check idempotent re-publish of the exact same active release.
        const sameActiveVersion = currentHead !== undefined && currentHead === version;
        const storedManifest = sameActiveVersion ? verifyStoredVersion(homeDir, id, version) : undefined;
        if (sameActiveVersion && storedManifest !== undefined && existingApp !== undefined) {
          const prevExternal = parseJsonStringArray(existingApp.externalJson);
          const prevSchema = parseJson<AppDataSchema | undefined>(existingApp.dataSchemaJson, undefined);
          const prevPerms = parseJson<AppPermissions | undefined>(existingApp.permissionsJson, undefined);
          const existingBindings = parseWorkflowBindings(
            db.client
              .select({ workflowBindingsJson: appVersionsTable.workflowBindingsJson })
              .from(appVersionsTable)
              .where(and(eq(appVersionsTable.appId, String(id)), eq(appVersionsTable.version, String(version))))
              .get()?.workflowBindingsJson,
          );
          const workflowsMap = workflowsMapFromBindings(existingBindings);
          const sameMetadata =
            existingApp.title === meta.title &&
            (existingApp.description ?? undefined) === meta.description &&
            (existingApp.icon ?? undefined) === meta.icon &&
            existingApp.entry === meta.entry &&
            (existingApp.pinned !== 0) === meta.pinned &&
            stableJson(prevExternal ?? null) === stableJson(meta.external ?? null) &&
            stableJson(prevSchema ?? null) === stableJson(meta.dataSchema ?? null) &&
            stableJson(prevPerms ?? null) === stableJson(meta.permissions ?? null);

          if (sameMetadata) {
            return {
              id,
              version,
              previousVersion: currentHead,
              generation: currentGeneration,
              status: "active" as const,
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
              workflowBindings: existingBindings,
              fileCount: hashed.fileCount,
              totalBytes: hashed.totalBytes,
              changed: false,
              createdAt: storedManifest.createdAt,
            };
          }
        }

        // 1. Stage original source files in isolated temp directory.
        // 2. Compile & validate HTML/TSX/React AT PUBLISH TIME (rejects inline handlers & network imports).
        // 3. Validate ALL workflows/*.ts atomically BEFORE touching committed artifacts or head.
        const staged = stageBundleFiles(homeDir, id, collected.files);
        let built;
        let normalizedTriggers: AppTriggerSpec[];
        let versionDir: string;
        try {
          built = await buildReleaseDocument({
            stageDir: staged.stageDir,
            files: collected.files,
            entry: meta.entry,
            title: meta.title,
            ...(deps.buildTimeoutMs === undefined ? {} : { buildTimeoutMs: deps.buildTimeoutMs }),
          });
          const checked = await checkBundleWorkflows(ctx, staged.stageDir, discoveredWorkflows, config?.triggers);
          normalizedTriggers = checked.normalizedTriggers;
          writeStagedBuiltDocument(staged.stageDir, built.builtEntry, built.documentHtml);
          versionDir = commitStagedBundle(homeDir, id, version, staged.stageDir);
        } catch (error) {
          staged.cleanup();
          throw error;
        }

        // 4. Prepare immutable workflow registrations (NEVER mutates live bindings before commit!).
        const { workflowsMap, workflowBindings } = await prepareReleaseWorkflows(ctx, db, {
          appId: id,
          versionDir,
          workflows: discoveredWorkflows,
          now: timestamp,
        });

        // 5. Evaluate Owner Override #1 policy (`fullAccessPlugins` / `autoApprovedActions` vs explicit approval).
        const prevApprovedActions = parseJsonStringArray(existingApp?.approvedActionsJson ?? null) ?? [];
        const prevApprovedExternal = parseJsonStringArray(existingApp?.approvedExternalJson ?? null) ?? [];
        const policyEval = evaluateReleasePolicy({
          fullAccessPlugins: deps.fullAccessPlugins,
          ...(deps.autoApprovedActions === undefined ? {} : { autoApprovedActions: deps.autoApprovedActions }),
          ...(deps.pluginActionPrefixes === undefined ? {} : { pluginActionPrefixes: deps.pluginActionPrefixes }),
          requested: meta.permissions,
          previouslyApproved: prevApprovedActions,
          previouslyApprovedExternal: prevApprovedExternal,
          workflowBindings,
        });

        // Hard-blocked permissions cannot even be requested for approval.
        const forbidden = policyEval.pendingPermissions.filter((p) => p.startsWith("forbidden:"));
        if (forbidden.length > 0) {
          throw new AppRefusal(
            "policy-denied",
            `app release requested forbidden host permissions: ${forbidden.map((f) => f.slice("forbidden:".length)).join(", ")}`,
          );
        }

        const existingVersionRow = db.client
          .select()
          .from(appVersionsTable)
          .where(and(eq(appVersionsTable.appId, String(id)), eq(appVersionsTable.version, String(version))))
          .get();
        const versionCreatedAt = existingVersionRow?.createdAt ?? timestamp;

        // 6. Durably write content-addressed manifest `<version>.json` and verify before DB transaction.
        writeVersionManifest(homeDir, id, version, {
          id,
          version,
          sdkVersion: APP_SDK_VERSION,
          entry: meta.entry,
          builtEntry: built.builtEntry,
          scriptHashes: [...built.scriptHashes],
          title: meta.title,
          ...(meta.description === undefined ? {} : { description: meta.description }),
          ...(meta.icon === undefined ? {} : { icon: meta.icon }),
          ...(meta.external === undefined ? {} : { external: meta.external }),
          ...(callerAuthor === undefined ? {} : { author: callerAuthor }),
          workflows: workflowsMap,
          workflowBindings,
          ...(normalizedTriggers.length === 0 ? {} : { triggers: normalizedTriggers }),
          ...(meta.dataSchema === undefined ? {} : { dataSchema: meta.dataSchema }),
          ...(meta.permissions === undefined ? {} : { permissions: meta.permissions }),
          files: hashed.fileHashes,
          createdAt: versionCreatedAt,
        });

        if (verifyStoredVersion(homeDir, id, version) === undefined) {
          throw new AppRefusal("corrupt-version", `failed to verify stored release "${String(version)}" on disk`);
        }

        const externalJson = meta.external === undefined ? null : JSON.stringify(meta.external);
        const workflowsJson = JSON.stringify(workflowsMap);
        const workflowBindingsJson = JSON.stringify(workflowBindings);
        const triggerSetJson = JSON.stringify(normalizedTriggers);
        const dataSchemaJson = meta.dataSchema === undefined ? null : JSON.stringify(meta.dataSchema);
        const permissionsJson = meta.permissions === undefined ? null : JSON.stringify(meta.permissions);
        const scriptHashesJson = JSON.stringify(built.scriptHashes);

        // If extra unapproved permissions were requested: store version as `pendingApproval`, keep active head untouched!
        if (policyEval.approvalStatus === "pendingApproval") {
          ctx.db.transaction((tx) => {
            const latestApp = tx.client.select().from(appsTable).where(eq(appsTable.id, String(id))).get();
            requireUnusedId(latestApp);
            const txHead =
              latestApp !== undefined && latestApp.removedAt === null && latestApp.head !== null
                ? AppVersion.parse(latestApp.head)
                : undefined;
            assertExpectedHead(id, input.expectedHead, txHead, latestApp?.generation ?? 0);

            if (latestApp === undefined) {
              tx.insert(appsTable)
                .values({
                  id: String(id),
                  title: meta.title,
                  description: meta.description ?? null,
                  icon: meta.icon ?? null,
                  entry: meta.entry,
                  head: null,
                  generation: 0,
                  author: callerAuthor ?? null,
                  externalJson: null,
                  dataSchemaJson: null,
                  permissionsJson: null,
                  approvedActionsJson: null,
                  approvedExternalJson: null,
                  pinned: meta.pinned ? 1 : 0,
                  ownerOnly: ownerOnly ? 1 : 0,
                  audienceJson: audience ? JSON.stringify(audience) : null,
                  removedAt: null,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                })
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
                builtEntry: built.builtEntry,
                sdkVersion: APP_SDK_VERSION,
                scriptHashesJson,
                note: input.note ?? null,
                author: callerAuthor ?? null,
                workflowsJson,
                workflowBindingsJson,
                triggerSetJson,
                dataSchemaJson,
                permissionsJson,
                approvalStatus: "pendingApproval",
                pendingPermissionsJson: JSON.stringify(policyEval.pendingPermissions),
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
                  builtEntry: built.builtEntry,
                  scriptHashesJson,
                  note: input.note ?? existingVersionRow?.note ?? null,
                  author: callerAuthor ?? null,
                  workflowsJson,
                  workflowBindingsJson,
                  triggerSetJson,
                  dataSchemaJson,
                  permissionsJson,
                  approvalStatus: "pendingApproval",
                  pendingPermissionsJson: JSON.stringify(policyEval.pendingPermissions),
                  externalJson,
                  fileCount: hashed.fileCount,
                  totalBytes: hashed.totalBytes,
                },
              })
              .run();

            tx.emit(AppPublished, {
              id,
              version,
              ...(txHead === undefined ? {} : { previousVersion: txHead }),
              generation: latestApp?.generation ?? 0,
              status: "pendingApproval",
              title: ownerOnly ? String(id) : meta.title,
              ...(ownerOnly || meta.description === undefined ? {} : { description: meta.description }),
              ...(ownerOnly || callerAuthor === undefined ? {} : { author: callerAuthor }),
              ...(ownerOnly || input.note === undefined ? {} : { note: input.note }),
              workflows: ownerOnly ? {} : workflowsMap,
              entry: ownerOnly ? "index.html" : meta.entry,
              ...(ownerOnly || meta.external === undefined ? {} : { external: meta.external }),
              pinned: meta.pinned,
            });
          });

          return {
            id,
            version,
            ...(currentHead === undefined ? {} : { previousVersion: currentHead }),
            generation: currentGeneration,
            status: "pendingApproval" as const,
            pendingPermissions: [...policyEval.pendingPermissions],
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
            workflowBindings,
            fileCount: hashed.fileCount,
            totalBytes: hashed.totalBytes,
            changed: true,
            createdAt: versionCreatedAt,
          };
        }

        // 7. Approved release: switch `(appId, generation, digest, workflowBindings, triggerSet, dataSchema)`
        //    in ONE atomic SQLite transaction with CAS `expectedHead` check!
        const committed = ctx.db.transaction((tx) => {
          const latestApp = tx.client.select().from(appsTable).where(eq(appsTable.id, String(id))).get();
          requireUnusedId(latestApp);
          const txHead =
            latestApp !== undefined && latestApp.removedAt === null && latestApp.head !== null
              ? AppVersion.parse(latestApp.head)
              : undefined;
          const prevGen = latestApp?.generation || lastGeneration(id);

          assertExpectedHead(id, input.expectedHead, txHead, prevGen);

          if (!input.allowIncompatibleSchema && latestApp?.dataSchemaJson) {
            const currentSchema = parseJson<AppDataSchema | undefined>(latestApp.dataSchemaJson, undefined);
            const compat = checkDataSchemaCompatibility(currentSchema, meta.dataSchema);
            if (!compat.compatible) {
              throw new AppRefusal("incompatible-schema", compat.reason, {
                currentSchema,
                targetSchema: meta.dataSchema,
              });
            }
          }

          const nextGeneration = prevGen + 1;
          const approvedActionsJson = latestApp?.approvedActionsJson ?? null;
          const approvedExternalJson =
            policyEval.effectivePolicy.external.length > 0
              ? JSON.stringify(policyEval.effectivePolicy.external)
              : latestApp?.approvedExternalJson ?? null;

          if (latestApp === undefined) {
            tx.insert(appsTable)
              .values({
                id: String(id),
                title: meta.title,
                description: meta.description ?? null,
                icon: meta.icon ?? null,
                entry: meta.entry,
                head: String(version),
                generation: nextGeneration,
                author: callerAuthor ?? null,
                externalJson,
                dataSchemaJson,
                permissionsJson,
                approvedActionsJson,
                approvedExternalJson,
                pinned: meta.pinned ? 1 : 0,
                ownerOnly: ownerOnly ? 1 : 0,
                audienceJson: audience ? JSON.stringify(audience) : null,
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
                generation: nextGeneration,
                author: callerAuthor ?? null,
                externalJson,
                dataSchemaJson,
                permissionsJson,
                approvedActionsJson,
                approvedExternalJson,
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
              builtEntry: built.builtEntry,
              sdkVersion: APP_SDK_VERSION,
              scriptHashesJson,
              note: input.note ?? null,
              author: callerAuthor ?? null,
              workflowsJson,
              workflowBindingsJson,
              triggerSetJson,
              dataSchemaJson,
              permissionsJson,
              approvalStatus: "approved",
              pendingPermissionsJson: null,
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
                builtEntry: built.builtEntry,
                scriptHashesJson,
                note: input.note ?? existingVersionRow?.note ?? null,
                author: callerAuthor ?? null,
                workflowsJson,
                workflowBindingsJson,
                triggerSetJson,
                dataSchemaJson,
                permissionsJson,
                approvalStatus: "approved",
                pendingPermissionsJson: null,
                externalJson,
                fileCount: hashed.fileCount,
                totalBytes: hashed.totalBytes,
              },
            })
            .run();

          tx.insert(appGenerationsTable)
            .values({
              appId: String(id),
              generation: nextGeneration,
              digest: String(version),
              workflowBindingsJson,
              triggerSetJson,
              dataSchemaJson,
              permissionsJson,
              activatedAt: timestamp,
              activatedBy: callerAuthor ?? "owner",
            })
            .run();

          tx.delete(appWorkflowsTable).where(eq(appWorkflowsTable.appId, String(id))).run();
          for (const [name, binding] of Object.entries(workflowBindings)) {
            tx.insert(appWorkflowsTable)
              .values({
                appId: String(id),
                name,
                workflowId: binding.workflowId,
                workflowVersion: binding.workflowVersion ?? null,
                installationId: null,
                updatedAt: timestamp,
              })
              .run();
          }

          tx.update(appReconcileJobsTable)
            .set({ status: "superseded", updatedAt: timestamp })
            .where(and(eq(appReconcileJobsTable.appId, String(id)), eq(appReconcileJobsTable.status, "pending")))
            .run();

          tx.insert(appReconcileJobsTable)
            .values({
              appId: String(id),
              generation: nextGeneration,
              digest: String(version),
              triggerSetJson,
              status: "pending",
              createdAt: timestamp,
              updatedAt: timestamp,
            })
            .run();

          tx.emit(AppPublished, {
            id,
            version,
            ...(txHead === undefined ? {} : { previousVersion: txHead }),
            generation: nextGeneration,
            status: "active",
            title: ownerOnly ? String(id) : meta.title,
            ...(ownerOnly || meta.description === undefined ? {} : { description: meta.description }),
            ...(ownerOnly || callerAuthor === undefined ? {} : { author: callerAuthor }),
            ...(ownerOnly || input.note === undefined ? {} : { note: input.note }),
            workflows: ownerOnly ? {} : workflowsMap,
            entry: ownerOnly ? "index.html" : meta.entry,
            ...(ownerOnly || meta.external === undefined ? {} : { external: meta.external }),
            pinned: meta.pinned,
          });

          return { nextGeneration, previousVersion: txHead };
        });

        triggerEngine.reconcileApp(String(id));

        return {
          id,
          version,
          ...(committed.previousVersion === undefined ? {} : { previousVersion: committed.previousVersion }),
          generation: committed.nextGeneration,
          status: "active" as const,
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
          workflowBindings,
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
    run: (input, ctx) => {
      const db = requireDb(api.db);
      const includeRemoved = input.includeRemoved ?? false;
      const pinnedOnly = input.pinnedOnly ?? false;
      const limit = input.limit ?? DEFAULT_LIST_LIMIT;
      const owner = isAppOwner(ctx.caller);
      if (input.viewerId !== undefined && (!owner || input.viewerId === "owner")) {
        throw new DeniedError("A delegated audience requires an authenticated viewer");
      }
      const filterHash = hashCursorFilter(input.viewerId !== undefined ? { includeRemoved, pinnedOnly, viewerId: input.viewerId }
        : owner ? { includeRemoved, pinnedOnly } : { includeRemoved, pinnedOnly, owner });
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
      if (!owner) baseConditions.push(eq(appsTable.ownerOnly, 0));
      if (input.viewerId !== undefined) {
        baseConditions.push(or(eq(appsTable.ownerOnly, 0),
          sql`EXISTS (SELECT 1 FROM json_each(${appsTable.audienceJson}) WHERE value = ${input.viewerId})`));
      }

      const countQuery = db.client.select({ count: sql<number>`count(*)` }).from(appsTable);
      const total =
        (baseConditions.length === 0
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
      const pendingCounts = new Map<string, number>();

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
          .select({ appId: appVersionsTable.appId, count: sql<number>`count(*)` })
          .from(appVersionsTable)
          .where(and(inArray(appVersionsTable.appId, pageIds), eq(appVersionsTable.approvalStatus, "pendingApproval")))
          .groupBy(appVersionsTable.appId)
          .all()) {
          pendingCounts.set(row.appId, row.count);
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
        const pendingApprovalCount = pendingCounts.get(row.id) ?? 0;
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
          generation: row.generation,
          url: appUrl(id),
          cockpitPath: appCockpitPath(id),
          ...(row.author === null ? {} : { author: row.author }),
          pinned: row.pinned !== 0,
          removed,
          ...(row.removedAt === null ? {} : { removedAt: row.removedAt }),
          workflowsCount: workflowsCounts.get(row.id) ?? 0,
          versionsCount: versionsCounts.get(row.id) ?? 0,
          reportsCount: reportsCounts.get(row.id) ?? 0,
          ...(pendingApprovalCount > 0 ? { pendingApprovalCount } : {}),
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
    run: (input, ctx): AppDetail => {
      const db = requireDb(api.db);
      const id = input.id;
      const detail = input.detail ?? "summary";
      const row = db.client.select().from(appsTable).where(eq(appsTable.id, String(id))).get();
      assertViewer(row, id, ctx.caller, input.viewerId);
      if (row === undefined) {
        throw new AppRefusal("unknown-app", `there is no app "${String(id)}"`);
      }

      const removed = row.removedAt !== null;
      const head = !removed && row.head !== null ? AppVersion.parse(row.head) : undefined;
      const external = parseJsonStringArray(row.externalJson);
      const dataSchema = parseJson<AppDataSchema | undefined>(row.dataSchemaJson, undefined);

      const activeGen =
        row.generation > 0
          ? db.client
              .select()
              .from(appGenerationsTable)
              .where(and(eq(appGenerationsTable.appId, String(id)), eq(appGenerationsTable.generation, row.generation)))
              .get()
          : undefined;

      const wfRows = db.client
        .select()
        .from(appWorkflowsTable)
        .where(eq(appWorkflowsTable.appId, String(id)))
        .orderBy(asc(appWorkflowsTable.name))
        .all();

      const workflowBindings: Record<string, AppWorkflowBinding> = activeGen
        ? parseWorkflowBindings(activeGen.workflowBindingsJson)
        : Object.fromEntries(
            wfRows.map((wf) => [
              wf.name,
              {
                workflowId: wf.workflowId,
                ...(wf.workflowVersion === null ? {} : { workflowVersion: wf.workflowVersion }),
              },
            ]),
          );
      const workflows = workflowsMapFromBindings(workflowBindings);
      const workflowEntries: AppWorkflowEntry[] = wfRows.map((wf) => ({
        name: wf.name,
        workflowId: wf.workflowId,
        ...(wf.workflowVersion === null ? {} : { workflowVersion: wf.workflowVersion }),
        ...(wf.installationId === null ? {} : { installationId: wf.installationId }),
        updatedAt: wf.updatedAt,
      }));
      const triggers = activeGen ? parseJson<AppTriggerSpec[]>(activeGen.triggerSetJson, []) : [];

      const activeVersionRow =
        head === undefined
          ? undefined
          : db.client
              .select({ approvalStatus: appVersionsTable.approvalStatus })
              .from(appVersionsTable)
              .where(and(eq(appVersionsTable.appId, String(id)), eq(appVersionsTable.version, String(head))))
              .get();
      const policy = computeAppEffectivePolicy(
        deps,
        row,
        workflowBindings,
        (activeVersionRow?.approvalStatus as AppApprovalStatus | undefined) ?? "approved",
      );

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
          .where(and(eq(appVersionsTable.appId, String(id)),
            input.versionDigest ? eq(appVersionsTable.version, input.versionDigest) : undefined))
          .orderBy(desc(appVersionsTable.createdAt), asc(appVersionsTable.version))
          .limit(versionLimit)
          .all();
        versions = versionRows.map((ver) => projectVersionSummary(ver, removed ? null : row.head,
          isAppOwner(ctx.caller) && input.viewerId === undefined ? { deps, app: row } : undefined));
        versionsTruncated = !input.versionDigest && versions.length < versionsCount;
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
            ...(rep.code === null ? {} : { code: rep.code }),
            message: rep.message,
            ...(stackField ?? {}),
            ...(rep.source === null ? {} : { source: rep.source }),
            ...(rep.line === null ? {} : { line: rep.line }),
            ...(rep.col === null ? {} : { col: rep.col }),
            occurrences: rep.occurrences ?? 1,
            createdAt: rep.createdAt,
            lastSeenAt: rep.lastSeenAt ?? rep.createdAt,
          };
        });
        reportsTruncated = reports.length < reportsCount;
      }

      return {
        id,
        ...(row.ownerOnly && input.viewerId === undefined
          ? (row.audienceJson === null ? { ownerOnly: true as const } : { audience: readAudience(row)! })
          : {}),
        ...(head === undefined ? {} : { version: head, head }),
        generation: row.generation,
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
        ...(dataSchema === undefined ? {} : { dataSchema }),
        policy,
        workflows,
        workflowBindings,
        workflowEntries,
        triggers,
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

  /** Shared atomic activation helper for both `app.activate` and `app.approve`. */
  async function activateReleaseGeneration(
    ctx: Parameters<typeof ensureReleaseWorkflowsReady>[0],
    db: PluginDb,
    args: {
      readonly id: AppId;
      readonly version: AppVersion;
      readonly forceIncompatibleSchema?: boolean;
      readonly approving?: boolean;
      readonly viewerId?: string;
      readonly expectedHead?: AppVersion | null;
    },
  ): Promise<{
    readonly versionRow: AppVersionRow;
    readonly previousVersion?: AppVersion;
    readonly generation: number;
    readonly workflows: Record<string, string>;
    readonly workflowBindings: Record<string, AppWorkflowBinding>;
    readonly triggersCount: number;
    readonly changed: boolean;
  }> {
    const { id, version, forceIncompatibleSchema, approving } = args;
    const timestamp = Math.trunc(now());

    const appRow = db.client.select().from(appsTable).where(eq(appsTable.id, String(id))).get();
    assertViewer(appRow, id, ctx.caller, args.viewerId);
    if (appRow === undefined) {
      throw new AppRefusal("unknown-app", `there is no app "${String(id)}"`);
    }

    assertExpectedHead(id, args.expectedHead, appRow.head && appRow.removedAt === null ? AppVersion.parse(appRow.head) : undefined, appRow.generation);

    const versionRow = db.client
      .select()
      .from(appVersionsTable)
      .where(and(eq(appVersionsTable.appId, String(id)), eq(appVersionsTable.version, String(version))))
      .get();
    if (versionRow === undefined) {
      throw new AppRefusal("unknown-version", `app "${String(id)}" has no published version "${String(version)}"`);
    }

    if (!approving && versionRow.approvalStatus !== "approved") {
      throw new AppRefusal(
        "not-approved",
        `release "${String(version)}" of app "${String(id)}" has status "${versionRow.approvalStatus}"; approve it with app.approve first`,
      );
    }

    if (verifyStoredVersion(home(), id, version) === undefined) {
      throw new AppRefusal(
        "corrupt-version",
        `stored files for app "${String(id)}" version "${String(version)}" are missing or invalid; republish the app`,
      );
    }

    const currentSchema = parseJson<AppDataSchema | undefined>(appRow.dataSchemaJson, undefined);
    const targetSchema = parseJson<AppDataSchema | undefined>(versionRow.dataSchemaJson, undefined);
    if (!forceIncompatibleSchema) {
      const compat = checkDataSchemaCompatibility(currentSchema, targetSchema);
      if (!compat.compatible) {
        throw new AppRefusal("incompatible-schema", compat.reason, {
          currentSchema,
          targetSchema,
        });
      }
    }

    const rawBindings = parseWorkflowBindings(versionRow.workflowBindingsJson, versionRow.workflowsJson);
    const versionDir = appVersionDir(home(), id, version);
    const verifiedBindings = await ensureReleaseWorkflowsReady(ctx, db, {
      appId: id,
      versionDir,
      bindings: rawBindings,
      now: timestamp,
    });
    const workflowsMap = workflowsMapFromBindings(verifiedBindings);
    const targetTriggers = parseJson<AppTriggerSpec[]>(versionRow.triggerSetJson, []);

    const previousVersion =
      appRow.removedAt === null && appRow.head !== null ? AppVersion.parse(appRow.head) : undefined;
    if (previousVersion === version && !approving) {
      return {
        versionRow,
        previousVersion,
        generation: appRow.generation,
        workflows: workflowsMap,
        workflowBindings: verifiedBindings,
        triggersCount: targetTriggers.length,
        changed: false,
      };
    }

    const nextGeneration = ctx.db.transaction((tx) => {
      const freshApp = tx.client.select().from(appsTable).where(eq(appsTable.id, String(id))).get();
      assertExpectedHead(id, args.expectedHead, freshApp?.head && freshApp.removedAt === null ? AppVersion.parse(freshApp.head) : undefined, freshApp?.generation ?? 0);
      const gen = (freshApp?.generation || lastGeneration(id)) + 1;

      if (!freshApp) throw new AppRefusal("unknown-app", "App no longer exists");
      if (approving) {
        tx.update(appVersionsTable)
          .set({ approvalStatus: "approved", pendingPermissionsJson: null })
          .where(and(eq(appVersionsTable.appId, String(id)), eq(appVersionsTable.version, String(version))))
          .run();
      }

      const verifiedBindingsJson = JSON.stringify(verifiedBindings);
      const triggerSetJson = JSON.stringify(targetTriggers);

      tx.update(appsTable)
        .set({
          head: String(version),
          generation: gen,
          title: versionRow.title,
          description: versionRow.description,
          icon: versionRow.icon,
          entry: versionRow.entry,
          author: versionRow.author,
          externalJson: versionRow.externalJson,
          dataSchemaJson: versionRow.dataSchemaJson,
          permissionsJson: versionRow.permissionsJson,
          ...(approving ? approvedGrants(freshApp, versionRow) : {}),
          removedAt: null,
          updatedAt: timestamp,
        })
        .where(eq(appsTable.id, String(id)))
        .run();

      tx.insert(appGenerationsTable)
        .values({
          appId: String(id),
          generation: gen,
          digest: String(version),
          workflowBindingsJson: verifiedBindingsJson,
          triggerSetJson,
          dataSchemaJson: versionRow.dataSchemaJson,
          permissionsJson: versionRow.permissionsJson,
          activatedAt: timestamp,
          activatedBy: "owner",
        })
        .run();

      tx.delete(appWorkflowsTable).where(eq(appWorkflowsTable.appId, String(id))).run();
      for (const [name, binding] of Object.entries(verifiedBindings)) {
        tx.insert(appWorkflowsTable)
          .values({
            appId: String(id),
            name,
            workflowId: binding.workflowId,
            workflowVersion: binding.workflowVersion ?? null,
            installationId: null,
            updatedAt: timestamp,
          })
          .run();
      }

      tx.update(appReconcileJobsTable)
        .set({ status: "superseded", updatedAt: timestamp })
        .where(and(eq(appReconcileJobsTable.appId, String(id)), eq(appReconcileJobsTable.status, "pending")))
        .run();

      tx.insert(appReconcileJobsTable)
        .values({
          appId: String(id),
          generation: gen,
          digest: String(version),
          triggerSetJson,
          status: "pending",
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();

      if (approving) {
        tx.emit(AppApproved, { id, version, approved: true, generation: gen });
      }
      tx.emit(AppActivated, {
        id,
        version,
        ...(previousVersion === undefined ? {} : { previousVersion }),
        generation: gen,
      });

      return gen;
    });

    triggerEngine.reconcileApp(String(id));

    return {
      versionRow,
      previousVersion,
      generation: nextGeneration,
      workflows: workflowsMap,
      workflowBindings: verifiedBindings,
      triggersCount: targetTriggers.length,
      changed: true,
    };
  }

  const activateAction = action(appActivate, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    idempotent: true,
    run: async (input, ctx) => {
      const db = requireDb(api.db);
      return locks.run(String(input.id), async () => {
        const res = await activateReleaseGeneration(ctx, db, {
          viewerId: input.viewerId,
          id: input.id,
          version: input.version,
          expectedHead: input.expectedHead,
          forceIncompatibleSchema: input.forceIncompatibleSchema,
        });
        return {
          id: input.id,
          version: input.version,
          ...(res.previousVersion === undefined ? {} : { previousVersion: res.previousVersion }),
          generation: res.generation,
          title: res.versionRow.title,
          entry: res.versionRow.entry,
          url: appUrl(input.id),
          versionUrl: appVersionUrl(input.id, input.version),
          workflows: res.workflows,
          workflowBindings: res.workflowBindings,
          triggersCount: res.triggersCount,
          changed: res.changed,
        };
      });
    },
  });

  const approveAction = action(appApprove, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    run: async (input, ctx) => {
      const db = requireDb(api.db);
      const approve = input.approve !== false;
      return locks.run(String(input.id), async () => {
        const appRow = db.client.select().from(appsTable).where(eq(appsTable.id, input.id)).get();
        assertViewer(appRow, input.id, ctx.caller, input.viewerId);
        if (!appRow) throw new AppRefusal("unknown-app", "App no longer exists");
        assertExpectedHead(input.id, input.expectedHead,
          appRow?.head && appRow.removedAt === null ? AppVersion.parse(appRow.head) : undefined, appRow?.generation ?? 0);
        const versionRow = db.client.select().from(appVersionsTable)
          .where(and(eq(appVersionsTable.appId, input.id), eq(appVersionsTable.version, input.version))).get();
        if (!versionRow) throw new AppRefusal("unknown-version", "Unknown app release");
        if (versionRow.approvalStatus !== "pendingApproval") {
          throw new AppRefusal("not-approved", "Release is not awaiting approval");
        }
        if (input.expectedPermissions !== undefined &&
            stableJson(input.expectedPermissions.toSorted()) !== stableJson(pendingPermissions(versionRow).toSorted())) {
          throw new AppRefusal("head-conflict", "Pending app permissions changed");
        }
        if (input.expectedCapabilities !== undefined &&
            stableJson(input.expectedCapabilities) !== stableJson(approvedCapabilities(deps, appRow, versionRow))) {
          throw new AppRefusal("head-conflict", "Pending app capabilities changed");
        }
        if (input.expectedAudience !== undefined &&
            stableJson(input.expectedAudience?.toSorted() ?? null) !==
              stableJson(readAudience(appRow) ?? (appRow.ownerOnly ? ["owner"] : null))) {
          throw new AppRefusal("head-conflict", "Pending app audience changed");
        }
        if (!approve) {
          ctx.db.transaction((tx) => {
            tx.update(appVersionsTable)
              .set({ approvalStatus: "rejected" })
              .where(and(eq(appVersionsTable.appId, String(input.id)), eq(appVersionsTable.version, String(input.version))))
              .run();
            tx.emit(AppApproved, { id: input.id, version: input.version, approved: false });
          });
          return {
            id: input.id,
            version: input.version,
            approvalStatus: "rejected" as const,
            activated: false,
          };
        }

        const res = await activateReleaseGeneration(ctx, db, {
          viewerId: input.viewerId,
          id: input.id,
          version: input.version,
          expectedHead: input.expectedHead,
          forceIncompatibleSchema: input.forceIncompatibleSchema,
          approving: true,
        });
        return {
          id: input.id,
          version: input.version,
          approvalStatus: "approved" as const,
          activated: true,
          generation: res.generation,
          ...(res.previousVersion === undefined ? {} : { previousVersion: res.previousVersion }),
        };
      });
    },
  });

  const workflowStartAction = action(appWorkflowStart, {
    recovery: "do-not-repeat",
    effect: "record",
    world: "niwa",
    // The same lock covers publish, approval, activation and removal. Keep it
    // through the actual start and receipt, not just the head lookup.
    run: (input, ctx) => locks.run(String(input.id), async () => {
      const db = requireDb(api.db);
      const appRow = db.client.select().from(appsTable).where(eq(appsTable.id, input.id)).get();
      assertViewer(appRow, input.id, ctx.caller, input.viewerId);
      if (!appRow) throw new AppRefusal("unknown-app", `there is no app "${input.id}"`);
      if (appRow.removedAt !== null || appRow.head === null || appRow.generation <= 0) {
        throw new AppRefusal("removed", `app "${input.id}" has no active release`);
      }
      const digest = AppVersion.parse(appRow.head);
      assertExpectedHead(input.id, input.expectedHead, digest, appRow.generation);
      if (input.expectedGeneration !== undefined && input.expectedGeneration !== appRow.generation) {
        throw new AppRefusal("head-conflict", "App generation changed. Reload the app before starting a workflow.");
      }
      const generation = db.client.select().from(appGenerationsTable)
        .where(and(eq(appGenerationsTable.appId, input.id), eq(appGenerationsTable.generation, appRow.generation)))
        .get();
      if (!generation || generation.digest !== digest) {
        throw new AppRefusal("corrupt-version", `Missing or inconsistent active generation for "${input.id}"`);
      }
      const release = db.client.select().from(appVersionsTable)
        .where(and(eq(appVersionsTable.appId, input.id), eq(appVersionsTable.version, digest))).get();
      if (release?.approvalStatus !== "approved") throw new AppRefusal("not-approved", "App release is not approved");
      const bindings = z.record(z.string(), AppWorkflowBindingSchema).parse(JSON.parse(generation.workflowBindingsJson));
      const binding = Object.hasOwn(bindings, input.workflow) ? bindings[input.workflow] : undefined;
      if (!binding) throw new AppRefusal("unknown-workflow", `Unknown local workflow "${input.workflow}"`);
      if (!binding.workflowVersion) throw new AppRefusal("corrupt-version", "App workflow has no pinned version");
      if ((input.expectedWorkflowId !== undefined && binding.workflowId !== input.expectedWorkflowId) ||
          (input.expectedWorkflowVersion !== undefined && binding.workflowVersion !== input.expectedWorkflowVersion)) {
        throw new AppRefusal("head-conflict", "App workflow binding changed. Reload the app.");
      }
      // Socket operation ids do not cover direct host calls. Reserve the key
      // durably under the app lock before dispatch. If the process disappears
      // between dispatch and the receipt, never guess that the effect was lost.
      let requestKey: AppVersion | undefined;
      if (input.requestId !== undefined || input.viewerId !== undefined) {
        if (!input.viewerId) throw new DeniedError("A retry key requires an authenticated app viewer");
        const journal = api.journal?.();
        if (!journal) throw new NotSent("Cannot deduplicate launches without the journal");
        requestKey = requestDigest([input.viewerId, input.id, input.requestId === undefined
          ? ["operation", ctx.operationId] : ["request", input.requestId]]);
        const fingerprint = requestDigest({ ...input, digest, generation: appRow.generation,
          workflowId: binding.workflowId, workflowVersion: binding.workflowVersion });
        const requested = journal.find({ type: AppWorkflowRequested.name, field: "requestKey", equals: requestKey });
        if (requested.length) {
          if (requested.length !== 1 || requested[0]?.actor.issuedBy !== "apps" ||
              AppWorkflowRequested.schema.parse(requested[0].data).fingerprint !== fingerprint) {
            throw new AppRefusal("head-conflict", "This request key was already used for a different launch");
          }
          const receipts = journal.find({ type: AppWorkflowStarted.name, field: "requestKey", equals: requestKey });
          if (receipts.length !== 1 || receipts[0]?.actor.issuedBy !== "apps") {
            throw new AppRefusal("head-conflict", "Launch outcome is unresolved. Inspect the original request before retrying.");
          }
          return AppWorkflowStarted.schema.parse(receipts[0].data);
        }
        await ctx.emit(AppWorkflowRequested, { requestKey, fingerprint, workflowId: binding.workflowId });
      }
      const started = await ctx.step(workflowStart, {
        id: binding.workflowId,
        version: binding.workflowVersion,
        ...(input.args === undefined ? {} : { args: input.args }),
        label: `app:${input.id}@${digest.slice(0, 8)}:${input.workflow}`,
      });
      const result = {
        run: String(started.run), appId: input.id, digest, generation: appRow.generation,
        workflowId: binding.workflowId, workflowVersion: binding.workflowVersion,
      };
      await ctx.emit(AppWorkflowStarted, {
        ...result, workflow: input.workflow,
        ...(requestKey === undefined ? {} : { requestKey }),
        ...(input.viewerId === undefined ? {} : { viewerId: input.viewerId }),
      });
      return result;
    }),
  });

  const provenanceAction = action(appWorkflowProvenance, {
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    run: (input, ctx) => {
      if (!isAppOwner(ctx.caller)) throw new DeniedError("App launch records are private");
      const journal = api.journal?.();
      if (!journal) throw new NotSent("Cannot verify app launches without the journal");
      const entries = [...new Set(input.runs)].flatMap(run => {
        const records = journal.find({ type: AppWorkflowStarted.name, field: "run", equals: run });
        const rec = records.length === 1 ? records[0] : undefined;
        if (!rec || rec.actor.issuedBy !== "apps") return [];
        const launch = AppWorkflowStarted.schema.parse(rec.data);
        return launch.run === run ? [launch] : [];
      });
      if (!input.workflowIds?.length) return { entries };
      const managed = requireDb(api.db).client.select({ id: appWorkflowArtifactsTable.workflowId })
        .from(appWorkflowArtifactsTable).where(inArray(appWorkflowArtifactsTable.workflowId, input.workflowIds)).all();
      return { entries, managed: managed.map(row => row.id) };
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
        const appRow = db.client.select().from(appsTable).where(eq(appsTable.id, String(id))).get();
        assertViewer(appRow, id, ctx.caller, input.viewerId);
        if (appRow === undefined) {
          throw new AppRefusal("unknown-app", `there is no app "${String(id)}"`);
        }

        const activeGen =
          appRow.generation > 0
            ? db.client
                .select()
                .from(appGenerationsTable)
                .where(and(eq(appGenerationsTable.appId, String(id)), eq(appGenerationsTable.generation, appRow.generation)))
                .get()
            : undefined;
        const uninstalledTriggers = activeGen ? parseJson<AppTriggerSpec[]>(activeGen.triggerSetJson, []).length : 0;

        triggerEngine.cancelTimersForApp(String(id));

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
            tx.update(appReconcileJobsTable)
              .set({ status: "superseded", updatedAt: timestamp })
              .where(and(eq(appReconcileJobsTable.appId, String(id)), eq(appReconcileJobsTable.status, "pending")))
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
          tx.delete(appWorkflowArtifactsTable).where(eq(appWorkflowArtifactsTable.appId, String(id))).run();
          tx.delete(appReconcileJobsTable).where(eq(appReconcileJobsTable.appId, String(id))).run();
          tx.delete(appGenerationsTable).where(eq(appGenerationsTable.appId, String(id))).run();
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
      const appRow = db.client.select().from(appsTable).where(eq(appsTable.id, String(id))).get();
      assertViewer(appRow, id, ctx.caller, input.viewerId);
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
        ...(appRow.ownerOnly || path === undefined ? {} : { path }),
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
      const code = input.code === undefined ? kind : sanitizeReportText(input.code, 64) || kind;
      const message = sanitizeReportText(input.message, 1000) || "Error";
      const stack = input.stack === undefined ? undefined : sanitizeReportText(input.stack, 4000);
      const source = input.source === undefined ? undefined : sanitizeReportText(input.source, 256);
      const timestamp = Math.trunc(now());

      const appRow = db.client.select().from(appsTable).where(eq(appsTable.id, String(id))).get();
      assertViewer(appRow, id, ctx.caller, input.viewerId);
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

      const outcome = ctx.db.transaction((tx) => {
        const recent = tx.client
          .select()
          .from(appReportsTable)
          .where(
            and(
              eq(appReportsTable.appId, String(id)),
              eq(appReportsTable.version, String(version)),
              eq(appReportsTable.kind, kind),
              eq(appReportsTable.message, message),
            ),
          )
          .orderBy(desc(appReportsTable.id))
          .limit(1)
          .get();

        if (recent !== undefined && timestamp - (recent.lastSeenAt ?? recent.createdAt) <= REPORT_DEDUP_WINDOW_MS) {
          const nextOccurrences = (recent.occurrences ?? 1) + 1;
          tx.update(appReportsTable)
            .set({ occurrences: nextOccurrences, lastSeenAt: timestamp })
            .where(eq(appReportsTable.id, recent.id))
            .run();
          return { reportId: recent.id, occurrences: nextOccurrences, deduplicated: true, createdAt: recent.createdAt };
        }

        const inserted = tx
          .insert(appReportsTable)
          .values({
            appId: String(id),
            version: String(version),
            kind,
            code,
            message,
            stack: stack ?? null,
            source: source ?? null,
            line: input.line ?? null,
            col: input.col ?? null,
            occurrences: 1,
            createdAt: timestamp,
            lastSeenAt: timestamp,
          })
          .returning({ id: appReportsTable.id })
          .get();

        tx.emit(AppReported, {
          id,
          version,
          kind,
          code: appRow.ownerOnly ? kind : code,
          message: appRow.ownerOnly ? "Owner-only app report" : message,
          ...(appRow.ownerOnly || stack === undefined ? {} : { stack }),
          ...(appRow.ownerOnly || source === undefined ? {} : { source }),
          ...(appRow.ownerOnly || input.line === undefined ? {} : { line: input.line }),
          ...(appRow.ownerOnly || input.col === undefined ? {} : { col: input.col }),
          occurrences: 1,
        });

        return { reportId: inserted.id, occurrences: 1, deduplicated: false, createdAt: timestamp };
      });

      return {
        reportId: outcome.reportId,
        id,
        version,
        kind,
        occurrences: outcome.occurrences,
        deduplicated: outcome.deduplicated,
        createdAt: outcome.createdAt,
      };
    },
  });

  return [
    publishAction,
    listAction,
    getAction,
    activateAction,
    approveAction,
    workflowStartAction,
    provenanceAction,
    removeAction,
    openAction,
    reportAction,
  ];
}
