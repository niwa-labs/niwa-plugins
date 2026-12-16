/**
 * The plan plugin: revisable plans, read back at any revision.
 *
 * - **plan.set** writes the next revision of the plan of something: a goal and the whole list of
 *   items. A set that changes nothing records which revision it returned.
 * - **plan.get** reads a plan at its latest revision, or at one asked for.
 * - **plan.list** lists the plans, and the ones with a decision still ahead.
 *
 * What an agent ticks off while it works is not here: that checklist is read from the history of
 * its session.
 *
 * Plans and their revision history are stored in indexed SQLite tables (`plans`, `plan_revisions`,
 * `plan_operations`) alongside emitted `plan.revised` / `plan.unchanged` journal records.
 */

import { and, asc, desc, eq, gt, lt, or, sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import {
  CatchableError,
  NotSent,
  ValidationError,
  action,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  previewText,
  stableJson,
} from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin, PluginDb, PluginMigration } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";

import { PLAN_TYPES, PlanRevised, PlanUnchanged, planGet, planList, planSet } from "./records.ts";
import type { PlanItem, PlanRevisedData, PlanSummary, PlanView, PlanViewItem } from "./records.ts";
import { createPlanSurfaces } from "./surface.ts";

export * from "./records.ts";

/** Why a plan, or a revision of it, was refused. */
export type PlanRefusalCode = "unknown-plan" | "unknown-revision" | "stale";

/**
 * A plan, or a revision of it, that cannot be had: the caller asked for what is not there, or for a
 * change on a revision that is no longer the latest. It is the caller's to catch, and `code` says
 * which; nothing was written.
 */
export class PlanRefusal extends CatchableError {
  override name = "PlanRefusal";
  override readonly code: PlanRefusalCode;
  readonly effectPossible = false;
  constructor(code: PlanRefusalCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Drizzle table holding the latest head summary of each plan. */
export const plansTable = sqliteTable(
  "plans",
  {
    of: text("of").primaryKey(),
    rev: integer("rev").notNull(),
    goal: text("goal"),
    itemsJson: text("items_json").notNull(),
    itemCount: integer("item_count").notNull(),
    openCount: integer("open_count").notNull(),
    revisionCount: integer("revision_count").notNull(),
    contentHash: text("content_hash").notNull(),
    at: integer("at").notNull(),
    createdOrder: integer("created_order").notNull(),
  },
  (table) => [
    index("plans_open_idx").on(table.openCount),
    index("plans_order_idx").on(table.createdOrder),
  ],
);

/** Drizzle table holding every immutable revision of each plan. */
export const planRevisionsTable = sqliteTable(
  "plan_revisions",
  {
    of: text("of").notNull(),
    rev: integer("rev").notNull(),
    goal: text("goal"),
    itemsJson: text("items_json").notNull(),
    at: integer("at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.of, table.rev] })],
);

/** Drizzle table recording idempotent outcomes of `plan.set` operations. */
export const planOperationsTable = sqliteTable("plan_operations", {
  operationId: text("operation_id").primaryKey(),
  of: text("of").notNull(),
  rev: integer("rev").notNull(),
  revised: integer("revised").notNull(),
});

const PLAN_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_plan_tables",
    sql: `
CREATE TABLE IF NOT EXISTS plans (
  of             TEXT    PRIMARY KEY,
  rev            INTEGER NOT NULL,
  goal           TEXT,
  items_json     TEXT    NOT NULL,
  item_count     INTEGER NOT NULL,
  open_count     INTEGER NOT NULL,
  revision_count INTEGER NOT NULL,
  content_hash   TEXT    NOT NULL,
  at             INTEGER NOT NULL,
  created_order  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS plans_open_idx ON plans (open_count);
CREATE INDEX IF NOT EXISTS plans_order_idx ON plans (created_order);

CREATE TABLE IF NOT EXISTS plan_revisions (
  of         TEXT    NOT NULL,
  rev        INTEGER NOT NULL,
  goal       TEXT,
  items_json TEXT    NOT NULL,
  at         INTEGER NOT NULL,
  PRIMARY KEY (of, rev)
);

CREATE TABLE IF NOT EXISTS plan_operations (
  operation_id TEXT    PRIMARY KEY,
  of           TEXT    NOT NULL,
  rev          INTEGER NOT NULL,
  revised      INTEGER NOT NULL
);
`,
  },
  {
    version: 2,
    name: "index_plans_at_of",
    sql: `
CREATE INDEX IF NOT EXISTS plans_at_of_idx ON plans (at DESC, of ASC);
`,
  },
];

const DEFAULT_PLAN_PAGE_LIMIT = 20;
const PlanListCursorKeySchema = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);
const PlanGetCursorKeySchema = z.number().int().positive();

function projectPlanItem(item: PlanItem, detail: "summary" | "full"): PlanViewItem {
  const cleanedNote = item.note === undefined || item.note.trim().length === 0 ? undefined : item.note;
  if (detail === "full") {
    return {
      id: item.id,
      text: item.text,
      state: item.state,
      ...(cleanedNote === undefined ? {} : { note: cleanedNote }),
      ...(item.expectedCalls === undefined ? {} : { expectedCalls: item.expectedCalls }),
    };
  }
  const textPreview = previewText(item.text, 240);
  const notePreview = cleanedNote === undefined ? undefined : previewText(cleanedNote, 240);
  return {
    id: item.id,
    text: textPreview.text,
    ...(textPreview.truncated ? { textTruncated: true as const } : {}),
    state: item.state,
    ...(notePreview === undefined
      ? {}
      : {
          note: notePreview.text,
          ...(notePreview.truncated ? { noteTruncated: true as const } : {}),
        }),
    ...(item.expectedCalls === undefined ? {} : { expectedCalls: item.expectedCalls }),
  };
}

/** What a set holds, as one text: equal text is the same revision. */
function contentOf(data: Pick<PlanRevisedData, "goal" | "items">): string {
  return stableJson({ goal: data.goal ?? null, items: data.items });
}

function staleError(of: string, revision: number, basedOn: number): PlanRefusal {
  return new PlanRefusal("stale", `the plan of "${of}" is at revision ${revision}, not ${basedOn}: read it again before revising`);
}

function requireDb(db: PluginDb | undefined): PluginDb {
  if (db === undefined || !db.open) {
    throw new NotSent("the plans are read from the database, and the host is not serving it");
  }
  return db;
}

/** The plan plugin. */
export function plan(): Plugin {
  return plugin("plan", (api) => {
    api.db.migrate(PLAN_MIGRATIONS);
    api.declare(...PLAN_TYPES);

    const surfaces = createPlanSurfaces({ db: api.db });
    api.offer(SURFACE_SOURCE, surfaces.source);
    api.offer(GLANCE_SLICE, surfaces.slice);
    api.offer(UI_MODULE, surfaces.uiModule);

    let clock: () => number = Date.now;
    api.service((ctx) => {
      clock = () => ctx.now();
      return () => {};
    });

    api.action(
      action(planSet, {
        // A call cut off before its outcome was known is made again under the same operation: it
        // finds its recorded revision or its receipt for an unchanged plan.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        idempotent: true,
        run: (input, ctx) => {
          requireDb(api.db);
          const now = Math.trunc(clock());
          const contentHash = contentOf(input);
          const itemsJson = JSON.stringify(input.items);
          const openCount = input.items.filter((item) => item.state === "open").length;

          return ctx.db.transaction((tx) => {
            const prior = tx
              .select()
              .from(planOperationsTable)
              .where(eq(planOperationsTable.operationId, String(ctx.operationId)))
              .get();
            if (prior !== undefined && prior.of === input.of) {
              return { of: prior.of, rev: prior.rev, revised: prior.revised !== 0 };
            }

            const head = tx.select().from(plansTable).where(eq(plansTable.of, input.of)).get();
            const rev = head?.rev ?? 0;
            const basedOn = input.expect ?? rev;
            if (basedOn !== rev) {
              throw staleError(input.of, rev, basedOn);
            }

            if (head !== undefined && head.contentHash === contentHash) {
              tx.emit(PlanUnchanged, { of: input.of, basedOn });
              tx.insert(planOperationsTable)
                .values({ operationId: String(ctx.operationId), of: input.of, rev, revised: 0 })
                .onConflictDoNothing()
                .run();
              return { of: input.of, rev, revised: false };
            }

            const nextRev = basedOn + 1;
            tx.emit(PlanRevised, {
              of: input.of,
              basedOn,
              rev: nextRev,
              ...(input.goal === undefined ? {} : { goal: input.goal }),
              items: input.items,
            });

            tx.insert(planRevisionsTable)
              .values({
                of: input.of,
                rev: nextRev,
                goal: input.goal ?? null,
                itemsJson,
                at: now,
              })
              .run();

            if (head === undefined) {
              const orderRow = tx
                .select({ maxOrder: sql<number>`coalesce(max(${plansTable.createdOrder}), 0)` })
                .from(plansTable)
                .get();
              const createdOrder = (orderRow?.maxOrder ?? 0) + 1;
              tx.insert(plansTable)
                .values({
                  of: input.of,
                  rev: nextRev,
                  goal: input.goal ?? null,
                  itemsJson,
                  itemCount: input.items.length,
                  openCount,
                  revisionCount: 1,
                  contentHash,
                  at: now,
                  createdOrder,
                })
                .run();
            } else {
              tx.update(plansTable)
                .set({
                  rev: nextRev,
                  goal: input.goal ?? null,
                  itemsJson,
                  itemCount: input.items.length,
                  openCount,
                  revisionCount: head.revisionCount + 1,
                  contentHash,
                  at: now,
                })
                .where(eq(plansTable.of, input.of))
                .run();
            }

            tx.insert(planOperationsTable)
              .values({ operationId: String(ctx.operationId), of: input.of, rev: nextRev, revised: 1 })
              .onConflictDoNothing()
              .run();

            return { of: input.of, rev: nextRev, revised: true };
          });
        },
      }),
    );

    api.action(
      action(planGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input): PlanView => {
          const db = requireDb(api.db);
          const detail = input.detail ?? "summary";
          const limit = input.limit ?? DEFAULT_PLAN_PAGE_LIMIT;
          const filterHash = hashCursorFilter({ of: input.of, state: input.state, detail });
          const decodedCursor =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: planGet.name,
                  filterHash,
                  keySchema: PlanGetCursorKeySchema,
                });
          if (decodedCursor !== undefined) {
            if (typeof decodedCursor.snapshot !== "number" || !Number.isInteger(decodedCursor.snapshot) || decodedCursor.snapshot < 1) {
              throw new ValidationError(
                `the cursor is not valid for "${planGet.name}": pass nextCursor from the previous page with the same filters`,
              );
            }
            if (input.rev !== undefined && input.rev !== decodedCursor.snapshot) {
              throw new ValidationError(
                `the cursor is pinned to revision ${String(decodedCursor.snapshot)}, not ${String(input.rev)}`,
              );
            }
          }

          const head = db.client.select().from(plansTable).where(eq(plansTable.of, input.of)).get();
          if (head === undefined) throw new PlanRefusal("unknown-plan", `there is no plan of "${input.of}"`);
          const targetRev =
            decodedCursor !== undefined
              ? (decodedCursor.snapshot as number)
              : (input.rev ?? head.rev);
          const row = db.client
            .select()
            .from(planRevisionsTable)
            .where(and(eq(planRevisionsTable.of, input.of), eq(planRevisionsTable.rev, targetRev)))
            .get();
          if (row === undefined) throw new PlanRefusal("unknown-revision", `the plan has no revision ${targetRev}`);

          const allItems = JSON.parse(row.itemsJson) as PlanItem[];
          let openCount = 0;
          let doneCount = 0;
          let droppedCount = 0;
          for (const item of allItems) {
            if (item.state === "open") openCount += 1;
            else if (item.state === "done") doneCount += 1;
            else if (item.state === "dropped") droppedCount += 1;
          }

          const filtered = input.state === undefined ? allItems : allItems.filter((item) => item.state === input.state);
          const offset = decodedCursor?.key ?? 0;
          if (offset > filtered.length) {
            throw new ValidationError(
              `the cursor is not valid for "${planGet.name}": pass nextCursor from the previous page with the same filters`,
            );
          }
          const pageItems = filtered.slice(offset, offset + limit).map((item) => projectPlanItem(item, detail));
          const nextOffset = offset + pageItems.length;
          const hasMore = nextOffset < filtered.length;
          const nextCursor = hasMore
            ? encodeCursor({
                a: planGet.name,
                f: filterHash,
                s: targetRev,
                k: nextOffset,
              })
            : undefined;

          return {
            of: row.of,
            rev: row.rev,
            ...(row.goal === null ? {} : { goal: row.goal }),
            items: pageItems,
            openCount,
            doneCount,
            droppedCount,
            revisions: head.revisionCount,
            at: row.at,
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        },
      }),
    );

    api.action(
      action(planList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const db = requireDb(api.db);
          const limit = input.limit ?? DEFAULT_PLAN_PAGE_LIMIT;
          const filterHash = hashCursorFilter({ open: input.open });
          const cursorKey =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: planList.name,
                  filterHash,
                  keySchema: PlanListCursorKeySchema,
                }).key;

          const conditions = [];
          if (input.open === true) conditions.push(gt(plansTable.openCount, 0));
          else if (input.open === false) conditions.push(eq(plansTable.openCount, 0));
          if (cursorKey !== undefined) {
            const [cursorAt, cursorOf] = cursorKey;
            conditions.push(
              or(
                lt(plansTable.at, cursorAt),
                and(eq(plansTable.at, cursorAt), gt(plansTable.of, cursorOf)),
              )!,
            );
          }

          const baseQuery = db.client.select().from(plansTable);
          const fetched = (
            conditions.length === 0
              ? baseQuery
              : baseQuery.where(conditions.length === 1 ? conditions[0]! : and(...conditions))
          )
            .orderBy(desc(plansTable.at), asc(plansTable.of))
            .limit(limit + 1)
            .all();

          const hasMore = fetched.length > limit;
          const pageRows = hasMore ? fetched.slice(0, limit) : fetched;
          const plans: PlanSummary[] = pageRows.map((row) => {
            const goalPreview = row.goal === null ? undefined : previewText(row.goal, 240);
            return {
              of: row.of,
              rev: row.rev,
              ...(goalPreview === undefined
                ? {}
                : {
                    goal: goalPreview.text,
                    ...(goalPreview.truncated ? { goalTruncated: true as const } : {}),
                  }),
              items: row.itemCount,
              open: row.openCount,
            };
          });
          const last = pageRows.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({
                  a: planList.name,
                  f: filterHash,
                  k: [last.at, last.of] as const,
                })
              : undefined;

          return {
            plans,
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        },
      }),
    );
  }, { summary: "Versioned plans, goals, and checklist items" });
}
