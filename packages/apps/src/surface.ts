/**
 * surface.ts — `@niwa-labs/niwa-apps` surface source, glance slices (`apps.pinned`, `apps.errors`),
 * and `UI_MODULE` manifest registration.
 *
 * Pure server TypeScript (ZERO React imports).
 */

import { fileURLToPath } from "node:url";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { PluginApi } from "@niwa-labs/niwa/plugin";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Batch,
  type Change,
  type Commit,
  type Item,
  type ReadContext,
  type ReadSnapshot,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import { appReportsTable, appsTable, appVersionsTable, appWorkflowsTable } from "./db.ts";

export interface AppSurfaceRow {
  readonly id: string;
  readonly title: string;
  readonly head: string | null;
  readonly generation: number;
  readonly pinned: boolean;
  readonly ownerOnly: boolean;
  readonly removed: boolean;
  readonly updatedAt: number;
  readonly workflowsCount: number;
  readonly reportsCount: number;
  readonly pendingApprovalCount: number;
  readonly latestError?: {
    readonly message: string;
    readonly version: string;
    readonly at: number;
    readonly occurrences: number;
  };
}

export interface SafeAppSurfaceRow {
  readonly id: string;
  readonly title: string;
  readonly head: string | null;
  readonly generation: number;
  readonly pinned: boolean;
  readonly removed: boolean;
  readonly updatedAt: number;
  readonly workflowsCount: number;
  readonly reportsCount: number;
  readonly pendingApprovalCount: number;
  readonly latestErrorMessage?: string;
  readonly latestErrorAt?: number;
}

const APP_RECORD_TYPES = new Set([
  "app.published",
  "app.activated",
  "app.approved",
  "app.removed",
  "app.reported",
]);

function readAppRows(api: PluginApi, ids?: readonly string[]): AppSurfaceRow[] {
  if (!api.db.open) return [];
  if (ids !== undefined && ids.length === 0) return [];

  const rows =
    ids === undefined
      ? api.db.client.select().from(appsTable).all()
      : api.db.client.select().from(appsTable).where(inArray(appsTable.id, [...ids])).all();

  // Multi-user projections can use a shared host transport. The audience is
  // established by app.list/get, never by the owner flag of that transport.
  const appRows = rows.filter(row => row.audienceJson === null);
  if (appRows.length === 0) return [];
  const targetIds = appRows.map((row) => row.id);

  const wfCounts = new Map<string, number>();
  for (const row of api.db.client
    .select({ appId: appWorkflowsTable.appId, count: sql<number>`count(*)` })
    .from(appWorkflowsTable)
    .where(inArray(appWorkflowsTable.appId, targetIds))
    .groupBy(appWorkflowsTable.appId)
    .all()) {
    wfCounts.set(row.appId, row.count);
  }

  const reportCounts = new Map<string, number>();
  for (const row of api.db.client
    .select({ appId: appReportsTable.appId, count: sql<number>`count(*)` })
    .from(appReportsTable)
    .where(inArray(appReportsTable.appId, targetIds))
    .groupBy(appReportsTable.appId)
    .all()) {
    reportCounts.set(row.appId, row.count);
  }

  const pendingCounts = new Map<string, number>();
  for (const row of api.db.client
    .select({ appId: appVersionsTable.appId, count: sql<number>`count(*)` })
    .from(appVersionsTable)
    .where(and(eq(appVersionsTable.approvalStatus, "pendingApproval"), inArray(appVersionsTable.appId, targetIds)))
    .groupBy(appVersionsTable.appId)
    .all()) {
    pendingCounts.set(row.appId, row.count);
  }

  const latestErrors = new Map<string, NonNullable<AppSurfaceRow["latestError"]>>();
  for (const appId of targetIds) {
    if ((reportCounts.get(appId) ?? 0) === 0) continue;
    const rep = api.db.client
      .select()
      .from(appReportsTable)
      .where(eq(appReportsTable.appId, appId))
      .orderBy(desc(appReportsTable.createdAt), desc(appReportsTable.id))
      .limit(1)
      .get();
    if (rep !== undefined) {
      latestErrors.set(appId, {
        message: rep.message,
        version: rep.version,
        at: rep.lastSeenAt ?? rep.createdAt,
        occurrences: rep.occurrences ?? 1,
      });
    }
  }

  return appRows.map((row) => {
    const latestError = latestErrors.get(row.id);
    return {
      id: row.id,
      title: row.title,
      head: row.head,
      generation: row.generation,
      pinned: row.pinned !== 0,
      ownerOnly: row.ownerOnly !== 0,
      removed: row.removedAt !== null,
      updatedAt: row.updatedAt,
      workflowsCount: wfCounts.get(row.id) ?? 0,
      reportsCount: reportCounts.get(row.id) ?? 0,
      pendingApprovalCount: pendingCounts.get(row.id) ?? 0,
      ...(latestError === undefined ? {} : { latestError }),
    };
  });
}

/** Keyed surface `Source` for published Niwa Apps (`apps.rows`). */
export function createAppsSource(api: PluginApi): Source<string, AppSurfaceRow, SafeAppSurfaceRow> {
  return defineSource<string, AppSurfaceRow, SafeAppSurfaceRow>({
    id: "apps.rows",
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      for (const rec of commit.records) {
        if (!APP_RECORD_TYPES.has(rec.type)) continue;
        const data = rec.data as { id?: unknown } | null;
        if (typeof data?.id === "string" && data.id.length > 0) {
          keys.add(data.id);
        }
      }
      return keys.size === 0 ? [] : [{ kind: "keys", keys: [...keys] }];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<AppSurfaceRow> {
      const rows = readAppRows(api);
      return { rows, rev: `apps:${String(at.seq)}:${String(rows.length)}`, observedAt: at.at };
    },
    lookup(keys: readonly string[], at: ReadSnapshot): Batch<AppSurfaceRow> {
      const rows = readAppRows(api, keys);
      return { rows, rev: `apps:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: AppSurfaceRow): SafeAppSurfaceRow | null {
      const redactText = auth.audience === "publicLine" || auth.audience === "model";
      if (row.ownerOnly && (!auth.isOwner || redactText)) return null;
      if (!auth.isOwner && !auth.canCall("app.list") && !auth.canCall("app.get", row.id)) {
        return null;
      }
      return {
        id: row.id,
        title: redactText ? row.id : row.title,
        head: row.head,
        generation: row.generation,
        pinned: row.pinned,
        removed: row.removed,
        updatedAt: row.updatedAt,
        workflowsCount: row.workflowsCount,
        reportsCount: row.reportsCount,
        pendingApprovalCount: row.pendingApprovalCount,
        ...(row.latestError === undefined
          ? {}
          : {
              ...(redactText ? {} : { latestErrorMessage: row.latestError.message }),
              latestErrorAt: row.latestError.at,
            }),
      };
    },
  });
}

/** `apps.pinned` slice: pinned active apps with version & generation info. */
export const appsPinnedSlice: SliceSpec<SafeAppSurfaceRow> = defineSlice<SafeAppSurfaceRow>({
  id: "apps.pinned",
  source: "apps.rows",
  title: "Закреплённые приложения",
  scopeMode: "global",
  more: target.screen("apps.gallery"),
  select: (row) => !row.removed && row.pinned && row.head !== null,
  project: (row): Item => ({
    id: `app:pinned:${row.id}`,
    subject: { kind: "app", id: row.id, ...(row.head ? { digest: row.head } : {}) },
    severity: row.pendingApprovalCount > 0 ? "notice" : "info",
    short: row.title,
    title: row.title,
    subtitle: row.head ? `gen ${String(row.generation)} · ${row.head.slice(0, 8)}` : undefined,
    origin: "system",
    measures: [
      ...(row.workflowsCount > 0 ? [{ kind: "count" as const, value: row.workflowsCount, label: "workflows" }] : []),
      ...(row.reportsCount > 0 ? [{ kind: "count" as const, value: row.reportsCount, label: "errors" }] : []),
    ],
    open: target.app(row.id),
    commands: ["app.open", "app.activate"],
    slice: "apps.pinned",
    sortAt: row.updatedAt,
  }),
});

/** `apps.errors` slice: active apps with runtime errors or pending permission approvals. */
export const appsErrorsSlice: SliceSpec<SafeAppSurfaceRow> = defineSlice<SafeAppSurfaceRow>({
  id: "apps.errors",
  source: "apps.rows",
  title: "Ошибки приложений",
  scopeMode: "global",
  more: target.screen("apps.gallery"),
  select: (row) => !row.removed && (row.reportsCount > 0 || row.pendingApprovalCount > 0),
  project: (row): Item => {
    const isApproval = row.pendingApprovalCount > 0;
    return {
      id: `app:errors:${row.id}`,
      subject: { kind: "app", id: row.id, ...(row.head ? { digest: row.head } : {}) },
      ...(isApproval ? { decisionKey: `app-approval:${row.id}` } : {}),
      severity: isApproval || row.reportsCount >= 3 ? "act" : "notice",
      short: isApproval ? `${row.title}: ждёт одобрения` : `${row.title}: ${String(row.reportsCount)} ош.`,
      title: isApproval
        ? `${row.title} — ожидает одобрения прав`
        : row.latestErrorMessage
          ? `${row.title}: ${row.latestErrorMessage}`
          : `${row.title}: ошибки выполнения (${String(row.reportsCount)})`,
      origin: "agent",
      measures: [
        ...(row.reportsCount > 0 ? [{ kind: "count" as const, value: row.reportsCount, label: "errors" }] : []),
        ...(row.latestErrorAt !== undefined
          ? [{ kind: "time" as const, at: row.latestErrorAt, meaning: "since" as const }]
          : []),
      ],
      open: target.app(row.id, { section: isApproval ? "permissions" : "errors" }),
      commands: isApproval ? ["app.approve"] : ["app.activate"],
      slice: "apps.errors",
      sortAt: row.latestErrorAt ?? row.updatedAt,
    };
  },
});

/** Trusted `UI_MODULE` manifest for the Apps gallery, app host view, and lifecycle record views. */
export const appsUiModule: UiModule = defineUiModule({
  id: "apps",
  entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
  screens: [
    {
      id: "apps.gallery",
      title: "Приложения",
      params: z.object({
        filter: z.enum(["all", "pinned"]).optional(),
        q: z.string().optional(),
      }),
      layouts: ["full", "pane"],
      commands: ["app.publish"],
      description: "Галерея опубликованных Niwa Apps",
    },
    {
      id: "apps.view",
      title: "Приложение",
      params: z.object({
        id: z.string().min(1),
        digest: z.string().optional(),
        section: z.string().optional(),
        path: z.string().optional(),
      }),
      owns: "app",
      layouts: ["full", "pane", "card"],
      commands: ["app.activate", "app.approve", "app.remove"],
      description: "Изолированный просмотр Niwa App, версии, права и отчёты",
    },
    {
      id: "apps.record",
      title: "Событие приложения",
      params: z.object({
        type: z.string().optional(),
        id: z.string().optional(),
      }),
      layouts: ["card", "pane"],
      commands: [],
    },
  ],
  records: [
    { recordType: "app.published", screen: "apps.record" },
    { recordType: "app.activated", screen: "apps.record" },
    { recordType: "app.approved", screen: "apps.record" },
    { recordType: "app.reported", screen: "apps.record" },
  ],
});
