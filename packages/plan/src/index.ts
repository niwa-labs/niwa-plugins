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

import { fileURLToPath } from "node:url";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { CatchableError, NotSent, action, stableJson } from "@niwa-labs/core";
import { COCKPIT_MODULE, plugin } from "@niwa-labs/plugin";
import type { Plugin, PluginDb, PluginMigration } from "@niwa-labs/plugin";

import { PLAN_TYPES, PlanRevised, PlanUnchanged, planGet, planList, planSet } from "./records.ts";
import type { PlanItem, PlanRevisedData, PlanSummary, PlanView } from "./records.ts";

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
];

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
    // The page of this plugin in the cockpit: a client module, offered by the path of its source.
    api.offer(COCKPIT_MODULE, { id: "plan", entry: fileURLToPath(new URL("./cockpit/index.tsx", import.meta.url)) });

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
        run: async (input, ctx) => {
          const db = requireDb(api.db);
          const now = Math.trunc(clock());
          const contentHash = contentOf(input);
          const itemsJson = JSON.stringify(input.items);
          const openCount = input.items.filter((item) => item.state === "open").length;

          const outcome = db.transaction((tx) => {
            const prior = tx
              .select()
              .from(planOperationsTable)
              .where(eq(planOperationsTable.operationId, String(ctx.operationId)))
              .get();
            if (prior !== undefined && prior.of === input.of) {
              return { kind: "replay" as const, of: prior.of, rev: prior.rev, revised: prior.revised !== 0 };
            }

            const head = tx.select().from(plansTable).where(eq(plansTable.of, input.of)).get();
            const rev = head?.rev ?? 0;
            const basedOn = input.expect ?? rev;
            if (basedOn !== rev) {
              throw staleError(input.of, rev, basedOn);
            }

            if (head !== undefined && head.contentHash === contentHash) {
              tx.insert(planOperationsTable)
                .values({ operationId: String(ctx.operationId), of: input.of, rev, revised: 0 })
                .onConflictDoNothing()
                .run();
              return { kind: "unchanged" as const, of: input.of, basedOn, rev };
            }

            const nextRev = basedOn + 1;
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

            return { kind: "revised" as const, of: input.of, basedOn, rev: nextRev };
          });

          if (outcome.kind === "replay") {
            return { of: outcome.of, rev: outcome.rev, revised: outcome.revised };
          }
          if (outcome.kind === "unchanged") {
            await ctx.emit(PlanUnchanged, { of: outcome.of, basedOn: outcome.basedOn });
            return { of: outcome.of, rev: outcome.rev, revised: false };
          }
          await ctx.emit(PlanRevised, {
            of: outcome.of,
            basedOn: outcome.basedOn,
            rev: outcome.rev,
            ...(input.goal === undefined ? {} : { goal: input.goal }),
            items: input.items,
          });
          return { of: outcome.of, rev: outcome.rev, revised: true };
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
          const head = db.client.select().from(plansTable).where(eq(plansTable.of, input.of)).get();
          if (head === undefined) throw new PlanRefusal("unknown-plan", `there is no plan of "${input.of}"`);
          const targetRev = input.rev ?? head.rev;
          const row = db.client
            .select()
            .from(planRevisionsTable)
            .where(and(eq(planRevisionsTable.of, input.of), eq(planRevisionsTable.rev, targetRev)))
            .get();
          if (row === undefined) throw new PlanRefusal("unknown-revision", `the plan has no revision ${targetRev}`);
          return {
            of: row.of,
            rev: row.rev,
            ...(row.goal === null ? {} : { goal: row.goal }),
            items: JSON.parse(row.itemsJson) as PlanItem[],
            revisions: head.revisionCount,
            at: row.at,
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
          const rows =
            input.open === true
              ? db.client
                  .select()
                  .from(plansTable)
                  .where(gt(plansTable.openCount, 0))
                  .orderBy(asc(plansTable.createdOrder))
                  .all()
              : db.client.select().from(plansTable).orderBy(asc(plansTable.createdOrder)).all();
          const plans: PlanSummary[] = rows.map((row) => ({
            of: row.of,
            rev: row.rev,
            ...(row.goal === null ? {} : { goal: row.goal }),
            items: row.itemCount,
            open: row.openCount,
          }));
          return { plans };
        },
      }),
    );
  });
}
