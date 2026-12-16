/**
 * `@niwa-labs/niwa-apps` — published sandboxed interactive web apps hosted on Niwa.
 *
 * Key properties (Astra §2.7 + Owner Override #1):
 * - Zero-ceremony single plain HTML file (`app.publish({ id, html, expectedHead })`, own KV by default)
 *   AND directory/TSX/React bundles compiled ONCE at publish time (never on view).
 * - Owner Override #1: `apps({ fullAccessPlugins?: readonly string[] })` in `host.ts` grants Niwa Apps
 *   automatic full access to selected plugins without per-release approval prompts; unlisted plugins
 *   require explicit owner approval (`pendingApproval` -> `app.approve`).
 * - Generation-atomic `app.publish` + `app.activate`: each release pins
 *   `(appId, generation, digest, workflowBindings, triggerSet, dataSchema)` in one atomic DB transaction,
 *   restores exact prior workflow code + triggers on rollback, blocks incompatible schema switches unless
 *   explicit, and deduplicates trigger occurrences by `(appId, generation, triggerId, occurrence)`.
 * - Works cleanly WITHOUT `surface`, Cockpit, React, or `workflow` installed (optional capabilities checked on demand).
 */

import { isNotNull, isNull, sql } from "drizzle-orm";

import type { Caller, JournalReader } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";

import { buildAppsActions, resolveSessionAuthor } from "./actions.ts";
import { APP_SDK_VERSION, BUILT_DOCUMENT_REL_PATH, buildReleaseDocument, validateAssembledAppHtml } from "./builder.ts";
import {
  APPS_MIGRATIONS,
  appGenerationsTable,
  appReconcileJobsTable,
  appReportsTable,
  appTriggerOccurrencesTable,
  appVersionsTable,
  appWorkflowArtifactsTable,
  appWorkflowsTable,
  appsTable,
} from "./db.ts";
import { APP_TYPES } from "./records.ts";
import {
  checkDataSchemaCompatibility,
  evaluateReleasePolicy,
  isHardBlockedAppAction,
  pluginCoversPermission,
} from "./policy.ts";
import { appsErrorsSlice, appsPinnedSlice, appsUiModule, createAppsSource } from "./surface.ts";
import { AppTriggerEngine } from "./triggers.ts";

export * from "./records.ts";
export { AppRefusal, AppWorkflowCheckError } from "./errors.ts";
export type { AppRefusalCode, AppWorkflowCheckReport, AppWorkflowDiagnosticItem } from "./errors.ts";
export {
  appsTable,
  appVersionsTable,
  appGenerationsTable,
  appTriggerOccurrencesTable,
  appReconcileJobsTable,
  appWorkflowArtifactsTable,
  appWorkflowsTable,
  appReportsTable,
  APPS_MIGRATIONS,
} from "./db.ts";
export {
  APPS_DIR,
  DEFAULT_MAX_BUNDLE_BYTES,
  MAX_BUNDLE_FILES,
  appDir,
  appFilesDir,
  appManifestPath,
  appVersionDir,
  appsRootDir,
  collectBundle,
  extractHtmlTitle,
  hashBundleFiles,
  listStoredAppFiles,
  readVersionManifest,
  verifyStoredVersion,
} from "./store.ts";
export { APP_SDK_VERSION, BUILT_DOCUMENT_REL_PATH, buildReleaseDocument, validateAssembledAppHtml };
export {
  checkDataSchemaCompatibility,
  evaluateReleasePolicy,
  isHardBlockedAppAction,
  pluginCoversPermission,
};
export type { PolicyEvaluationInput, PolicyEvaluationResult } from "./policy.ts";
export { discoverBundleWorkflows, normalizeTriggers } from "./workflows.ts";
export { AppTriggerEngine, type TriggerDispatchOutcome } from "./triggers.ts";
export { appsErrorsSlice, appsPinnedSlice, appsUiModule, createAppsSource } from "./surface.ts";
export { resolveSessionAuthor };

/** Optional configuration for the `@niwa-labs/niwa-apps` plugin (`host.ts`). */
export interface AppsOptions {
  /** Override host home directory for bundle storage (defaults to `api.home()`). */
  readonly home?: string;
  /** Optional custom author resolver (defaults to mapping session callers to their `s-...` id). */
  readonly resolveAuthor?: (caller: Caller, journal: JournalReader | undefined) => string | undefined;
  /**
   * Owner Override #1: Plugins that Niwa Apps receive full automatic access to without
   * per-release approval prompts (e.g. `["forge", "memory", "commitments", "sessions"]`).
   * Unlisted plugins remain closed / require explicit approval (`pendingApproval` -> `app.approve`).
   */
  readonly fullAccessPlugins?: readonly string[];
  /**
   * Specific actions or `prefix.*` patterns that Niwa Apps receive automatic access to without
   * per-release approval prompts (e.g. `["items.list", "search.query"]`), while unlisted actions of
   * the same plugin remain gated behind explicit owner approval (`pendingApproval` -> `app.approve`).
   * Hard-blocked actions and `"*"` are silently ignored.
   */
  readonly autoApprovedActions?: readonly string[];
  /** Optional custom mapping from plugin name to extra action prefixes. */
  readonly pluginActionPrefixes?: Readonly<Record<string, readonly string[]>>;
  /** Maximum unpacked bundle size in bytes (default 25 MiB). */
  readonly maxBundleBytes?: number;
  /** Maximum publish-time build duration in ms (default 30_000). */
  readonly buildTimeoutMs?: number;
  /** Optional hook receiving the internal `AppTriggerEngine` instance (primarily for tests). */
  readonly onTriggerEngine?: (engine: AppTriggerEngine) => void;
}

/** The `@niwa-labs/niwa-apps` plugin. */
export function apps(options: AppsOptions = {}): Plugin {
  const fullAccessPlugins = [...(options.fullAccessPlugins ?? [])];
  const autoApprovedActions =
    options.autoApprovedActions === undefined ? undefined : [...options.autoApprovedActions];

  return plugin(
    "apps",
    (api) => {
      api.db.migrate(APPS_MIGRATIONS);
      api.declare(...APP_TYPES);

      // Surface integration (all keys are optional offers: apps works cleanly without `surface` or Cockpit!).
      const source = createAppsSource(api);
      api.offer(SURFACE_SOURCE, source);
      api.offer(GLANCE_SLICE, appsPinnedSlice);
      api.offer(GLANCE_SLICE, appsErrorsSlice);
      api.offer(UI_MODULE, appsUiModule);

      const triggerEngine = new AppTriggerEngine(api);
      options.onTriggerEngine?.(triggerEngine);

      let clock: () => number = Date.now;
      api.service((ctx) => {
        clock = () => ctx.now();
        const stopTriggers = triggerEngine.startService(ctx);
        const stopCommit = api.onCommit((records) => {
          triggerEngine.onCommit(records);
        });
        return () => {
          stopCommit();
          stopTriggers();
        };
      });

      const home = (): string => options.home ?? api.home();
      const now = (): number => clock();

      for (const act of buildAppsActions({
        api,
        home,
        now,
        triggerEngine,
        fullAccessPlugins,
        ...(autoApprovedActions === undefined ? {} : { autoApprovedActions }),
        ...(options.pluginActionPrefixes === undefined ? {} : { pluginActionPrefixes: options.pluginActionPrefixes }),
        ...(options.maxBundleBytes === undefined ? {} : { maxBundleBytes: options.maxBundleBytes }),
        ...(options.buildTimeoutMs === undefined ? {} : { buildTimeoutMs: options.buildTimeoutMs }),
        ...(options.resolveAuthor === undefined ? {} : { resolveAuthor: options.resolveAuthor }),
      })) {
        api.action(act);
      }

      api.summarize(() => {
        if (!api.db.open) {
          return { active: 0, removed: 0, pinned: 0, versions: 0, workflows: 0, reports: 0 };
        }
        const active =
          api.db.client
            .select({ count: sql<number>`count(*)` })
            .from(appsTable)
            .where(isNull(appsTable.removedAt))
            .get()?.count ?? 0;
        const removed =
          api.db.client
            .select({ count: sql<number>`count(*)` })
            .from(appsTable)
            .where(isNotNull(appsTable.removedAt))
            .get()?.count ?? 0;
        const pinned =
          api.db.client
            .select({ count: sql<number>`count(*)` })
            .from(appsTable)
            .where(sql`${appsTable.removedAt} IS NULL AND ${appsTable.pinned} = 1`)
            .get()?.count ?? 0;
        const versions =
          api.db.client.select({ count: sql<number>`count(*)` }).from(appVersionsTable).get()?.count ?? 0;
        const workflows =
          api.db.client.select({ count: sql<number>`count(*)` }).from(appWorkflowsTable).get()?.count ?? 0;
        const reports =
          api.db.client.select({ count: sql<number>`count(*)` }).from(appReportsTable).get()?.count ?? 0;
        return { active, removed, pinned, versions, workflows, reports };
      });
    },
    {
      summary: "Published sandboxed interactive web apps hosted on Niwa",
      skill: "niwa-apps",
    },
  );
}

export { developmentApp } from "./development.ts";
