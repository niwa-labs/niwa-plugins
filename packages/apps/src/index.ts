/**
 * `@niwa-labs/apps` — published interactive web apps hosted on Niwa.
 *
 * Apps are versioned, content-addressed static bundles stored under `<home>/apps/<id>/<version>/`
 * with an atomic `<version>.json` manifest written last. Server-side logic lives in standard
 * Niwa workflows under `workflows/*.ts`, checked and registered atomically during `app.publish`.
 */

import { fileURLToPath } from "node:url";
import { isNotNull, isNull, sql } from "drizzle-orm";

import type { Caller, JournalReader } from "@niwa-labs/core";
import { kvDelete, kvList } from "@niwa-labs/kv/records";
import { COCKPIT_MODULE, plugin } from "@niwa-labs/plugin";
import type { Plugin } from "@niwa-labs/plugin";
import { workflowCheck, workflowRegister } from "@niwa-labs/workflow/records";

import { buildAppsActions, resolveSessionAuthor } from "./actions.ts";
import { APPS_MIGRATIONS, appReportsTable, appVersionsTable, appWorkflowsTable, appsTable } from "./db.ts";
import { APP_TYPES } from "./records.ts";

export * from "./records.ts";
export { AppRefusal, AppWorkflowCheckError } from "./errors.ts";
export type { AppRefusalCode, AppWorkflowCheckReport, AppWorkflowDiagnosticItem } from "./errors.ts";
export { appsTable, appVersionsTable, appWorkflowsTable, appReportsTable, APPS_MIGRATIONS } from "./db.ts";
export {
  APPS_DIR,
  appDir,
  appFilesDir,
  appManifestPath,
  appVersionDir,
  appsRootDir,
  extractHtmlTitle,
  hashBundleFiles,
  listStoredAppFiles,
  readVersionManifest,
  verifyStoredVersion,
} from "./store.ts";
export { discoverBundleWorkflows } from "./workflows.ts";
export { resolveSessionAuthor };

/** Optional configuration for the `@niwa-labs/apps` plugin. */
export interface AppsOptions {
  /** Override host home directory for bundle storage (defaults to `api.home()`). */
  readonly home?: string;
  /** Optional custom author resolver (defaults to mapping session callers to their `s-...` id). */
  readonly resolveAuthor?: (caller: Caller, journal: JournalReader | undefined) => string | undefined;
}

/** The `@niwa-labs/apps` plugin. */
export function apps(options: AppsOptions = {}): Plugin {
  return plugin(
    "apps",
    (api) => {
      api.db.migrate(APPS_MIGRATIONS);
      api.declare(...APP_TYPES);
      api.needs({
        actions: [kvList, kvDelete, workflowCheck, workflowRegister],
      });
      api.offer(COCKPIT_MODULE, {
        id: "apps",
        entry: fileURLToPath(new URL("./cockpit/index.tsx", import.meta.url)),
      });

      let clock: () => number = Date.now;
      api.service((ctx) => {
        clock = () => ctx.now();
        return () => {};
      });

      const home = (): string => options.home ?? api.home();
      const now = (): number => clock();

      for (const act of buildAppsActions({
        api,
        home,
        now,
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
      summary: "Published interactive web apps hosted on Niwa",
      skill: "niwa-apps",
    },
  );
}
