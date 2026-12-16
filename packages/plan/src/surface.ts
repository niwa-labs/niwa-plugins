/**
 * Surface source, glance slice (`plan.active`), and UI module manifest for `@niwa-labs/niwa-plan`.
 *
 * Pure server module (zero React or browser UI imports).
 */

import { fileURLToPath } from "node:url";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import {
  boundProgressTree,
  computeKimiCpm,
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Change,
  type Commit,
  type Item,
  type KimiSegmentInput,
  type Measure,
  type ProgressNode,
  type ProgressNodeState,
  type ProgressSummary,
  type ReadContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import { plansTable } from "./index.ts";
import { PlanRevised, PlanUnchanged, type PlanItem } from "./records.ts";

export interface PlanSurfaceRow {
  readonly of: string;
  readonly rev: number;
  readonly goal: string | null;
  readonly items: readonly PlanItem[];
  readonly itemCount: number;
  readonly openCount: number;
  readonly doneCount: number;
  readonly activeCount: number;
  readonly expectedCallsTotal: number;
  readonly at: number;
}

export interface PlanSurfaceDeps {
  readonly db: Pick<PluginDb, "open" | "client">;
}

export interface PlanSurfaces {
  readonly source: Source<string, PlanSurfaceRow, PlanSurfaceRow>;
  readonly slice: SliceSpec<PlanSurfaceRow>;
  readonly uiModule: UiModule;
}

function toPlanRow(row: typeof plansTable.$inferSelect): PlanSurfaceRow {
  let doneCount = 0;
  let droppedCount = 0;
  let expectedCallsTotal = 0;
  let items: PlanItem[] = [];
  try {
    const parsed = JSON.parse(row.itemsJson);
    if (Array.isArray(parsed)) {
      items = parsed as PlanItem[];
      for (const item of items) {
        if (item.state === "done") doneCount += 1;
        else if (item.state === "dropped") droppedCount += 1;
        if (
          item.state !== "dropped" &&
          typeof item.expectedCalls === "number" &&
          Number.isSafeInteger(item.expectedCalls) &&
          item.expectedCalls > 0
        ) {
          expectedCallsTotal += item.expectedCalls;
        }
      }
    }
  } catch {
    // ignore malformed json fallback
  }
  const activeCount = Math.max(0, row.itemCount - droppedCount);
  return {
    of: row.of,
    rev: row.rev,
    goal: row.goal,
    items,
    itemCount: row.itemCount,
    openCount: row.openCount,
    doneCount,
    activeCount,
    expectedCallsTotal,
    at: row.at,
  };
}

function planItemProgressState(state: PlanItem["state"]): ProgressNodeState {
  switch (state) {
    case "done":
      return "done";
    case "open":
      return "blocked";
    case "planned":
      return "waiting";
    case "dropped":
      return "skipped";
  }
}

function buildPlanProgress(row: PlanSurfaceRow): ProgressSummary {
  const summaryEstimate =
    row.expectedCallsTotal > 0
      ? { estimatedCalls: row.expectedCallsTotal, estimateSource: "plan" as const }
      : {};
  if (row.items.length === 0) {
    return {
      unit: "items",
      criticalSteps: row.activeCount,
      totalWork: row.activeCount,
      parallelism: row.activeCount > 0 ? 1 : null,
      ...summaryEstimate,
      ...(row.activeCount > 0 ? { done: row.doneCount, total: row.activeCount } : {}),
      tree: [],
    };
  }

  const activeItems = row.items.filter((item) => item.state !== "dropped");
  const segments: KimiSegmentInput[] = activeItems.map((item, idx) => ({
    id: item.id,
    title: item.text,
    state: planItemProgressState(item.state),
    predecessors: idx > 0 ? [activeItems[idx - 1]!.id] : [],
    items: 1,
  }));
  const cpm = computeKimiCpm(segments, { preferredUnit: "items" });

  const rawTree: ProgressNode[] = row.items.map((item) => {
    const estCalls =
      typeof item.expectedCalls === "number" && Number.isSafeInteger(item.expectedCalls) && item.expectedCalls > 0
        ? item.expectedCalls
        : undefined;
    return {
      id: item.id,
      title: item.text,
      state: planItemProgressState(item.state),
      ...(cpm.criticalSet.has(item.id) ? { critical: true } : {}),
      ...(estCalls !== undefined ? { estimatedCalls: estCalls, estimateSource: "plan" as const } : {}),
    };
  });

  const bottleneck = cpm.bottlenecks[0];
  return {
    unit: "items",
    criticalSteps: cpm.criticalSteps,
    totalWork: cpm.totalWork,
    parallelism: cpm.parallelism,
    ...summaryEstimate,
    ...(row.activeCount > 0 ? { done: row.doneCount, total: row.activeCount } : {}),
    ...(bottleneck !== undefined ? { bottleneck } : {}),
    tree: boundProgressTree(rawTree, { mode: "owner" }),
  };
}

function readPlanRows(db: Pick<PluginDb, "open" | "client">, keys?: readonly string[]): PlanSurfaceRow[] {
  if (!db.open) return [];
  const rows =
    keys === undefined
      ? db.client.select().from(plansTable).all()
      : keys.length === 0
        ? []
        : db.client.select().from(plansTable).where(inArray(plansTable.of, [...keys])).all();
  return rows.map(toPlanRow);
}

export function createPlanSurfaces(deps: PlanSurfaceDeps): PlanSurfaces {
  const source = defineSource<string, PlanSurfaceRow, PlanSurfaceRow>({
    id: "plan.active",
    key: (row) => row.of,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      let reset = false;
      for (const rec of commit.records) {
        if (rec.type === PlanRevised.name || rec.type === PlanUnchanged.name) {
          const of = (rec.data as { of?: unknown } | null)?.of;
          if (typeof of === "string" && of.length > 0) keys.add(of);
          else reset = true;
        }
      }
      if (reset) return [{ kind: "reset" }];
      if (keys.size > 0) return [{ kind: "keys", keys: [...keys] }];
      return [];
    },
    snapshot(_partition, at) {
      return { rows: readPlanRows(deps.db), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      return { rows: readPlanRows(deps.db, keys), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row) {
      if (!auth.isOwner && !auth.canCall("plan.list")) return null;
      if (auth.audience === "publicLine") {
        return {
          ...row,
          goal: null,
          items: [],
        };
      }
      return row;
    },
  });

  const slice = defineSlice<PlanSurfaceRow>({
    id: "plan.active",
    source,
    title: "Active Plans",
    more: target.screen("plan.active"),
    select: (row) => row.openCount > 0 || row.doneCount < row.activeCount,
    project(row): Item {
      const measures: Measure[] = [
        { kind: "count", value: row.doneCount, total: row.activeCount, label: "done" },
      ];
      if (row.openCount > 0) {
        measures.push({ kind: "count", value: row.openCount, label: "open" });
      }
      const title = row.goal ?? row.of;
      return {
        id: `plan/${row.of}`,
        subject: { kind: "plan", id: row.of },
        severity: row.openCount > 0 ? "act" : "info",
        short: row.openCount > 0 ? `${title} (${String(row.openCount)} open)` : `${title} (${String(row.doneCount)}/${String(row.activeCount)})`,
        title,
        subtitle: `rev ${String(row.rev)} · ${String(row.doneCount)}/${String(row.activeCount)} done`,
        origin: "agent",
        measures,
        progress: buildPlanProgress(row),
        open: target.screen("plan.active", { of: row.of }),
        commands: ["plan.set"],
        sortAt: row.at,
      };
    },
  });

  const uiModule = defineUiModule({
    id: "plan",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "plan.active",
        title: "Plans",
        params: z.object({
          of: z.string().optional(),
          rev: z.union([z.number().int().positive(), z.string()]).optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["plan.set"],
        description: "Revisable plans with progress bars and revision-by-revision diffs.",
      },
    ],
  });

  return { source, slice, uiModule };
}
