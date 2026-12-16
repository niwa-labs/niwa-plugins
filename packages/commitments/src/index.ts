/**
 * The commitments plugin: promises with a deadline, delivered to an agent's inbox when they come due,
 * and done, missed or cancelled.
 *
 * Commitments are stored in an indexed SQLite table (`commitments`) alongside emitted journal records.
 * The deadline is a sleep of the timers, asked through their action; the inbox is the agents plugin's,
 * reached through `agent.notify`.
 */

import { and, asc, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  DeniedError,
  EntityDescription,
  IdIndex,
  UnknownId,
  action,
  actionRef,
  confirmOptions,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  isYes,
  previewText,
  recordId,
  stableJson,
} from "@niwa-labs/niwa/core";
import type { ActionContext, Address, HandlerContext, RecordId, StoredRecord } from "@niwa-labs/niwa/core";
import { AGENT_BRIEFING, agentNotify } from "@niwa-labs/niwa/agent/records";
import { bindingOf, plugin } from "@niwa-labs/niwa/plugin";
import type { CallerBinding, DrizzleDb, MessagesOptions, Plugin, PluginDb, PluginMigration } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";
import { RequestAnswered, RequestCancelledRecord, RequestCreated, RequestExpiredRecord, requestAsk, requestCancel, requestFind, requestGet } from "@niwa-labs/niwa/requests/records";
import { TimerSlept, timerSleepRequest } from "@niwa-labs/niwa/timer/records";

import { z } from "zod";

import {
  COMMITMENT_TYPES,
  CONFIRM_QUESTION,
  CommitmentCancelled,
  CommitmentDeclined,
  CommitmentDelivered,
  CommitmentKept,
  CommitmentMade,
  CommitmentMissed,
  CommitmentProposed,
  ENDED,
  MAX_MOMENT,
  commitmentBriefing,
  commitmentCancel,
  commitmentDone,
  commitmentGet,
  commitmentList,
  commitmentMake,
} from "./records.ts";
import type { CommitmentBasis, CommitmentEntity, CommitmentId, CommitmentParty, CommitmentStatus } from "./records.ts";
import { createCommitmentsSurfaces } from "./surface.ts";

export * from "./records.ts";

/** The grace after a deadline before an open commitment is missed, by default: an hour. */
export const DEFAULT_GRACE_MS = 3_600_000;

export interface CommitmentsOptions {
  /** What address a caller speaks as: the same binding the messages module uses. */
  readonly messages?: MessagesOptions;
  /** How long after its deadline a commitment that is not done is missed. */
  readonly graceMs?: number;
}

/** A commitment was asked to do what its status does not allow: it ended, or it is still proposed. */
export class CommitmentClosed extends Error {
  override name = "CommitmentClosed";
  readonly code = "CommitmentClosed";
  constructor(
    readonly id: CommitmentId,
    readonly status: CommitmentStatus,
  ) {
    super(`the commitment "${id}" is ${status}`);
  }
}

type Terms = z.infer<typeof CommitmentProposed.schema>;

/** Drizzle table holding each commitment's current state and terms. */
export const commitmentsTable = sqliteTable(
  "commitments",
  {
    id: text("id").primaryKey(),
    seed: text("seed").notNull(),
    text: text("text").notNull(),
    description: text("description").notNull(),
    byJson: text("by_json").notNull(),
    to: text("to").notNull(),
    party: text("party").notNull(),
    due: integer("due"),
    status: text("status").notNull(),
    basisJson: text("basis_json"),
    proposalRecordId: text("proposal_record_id"),
    endedByJson: text("ended_by_json"),
    note: text("note"),
    createdOrder: integer("created_order").notNull(),
  },
  (table) => [
    index("commitments_status_idx").on(table.status),
    index("commitments_to_idx").on(table.to),
    index("commitments_order_idx").on(table.createdOrder),
  ],
);

/** Drizzle table holding idempotent outcomes of `commitment.done` and `commitment.cancel` operations. */
export const commitmentOperationsTable = sqliteTable("commitment_operations", {
  operationId: text("operation_id").primaryKey(),
  kind: text("kind").notNull(),
  commitmentId: text("commitment_id").notNull(),
  status: text("status").notNull(),
});

/** Drizzle table mapping open confirmation requests to proposed commitments. */
export const commitmentPendingRequestsTable = sqliteTable("commitment_pending_requests", {
  requestId: text("request_id").primaryKey(),
  commitmentId: text("commitment_id").notNull(),
  termsJson: text("terms_json").notNull(),
});

const COMMITMENTS_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_commitments_tables",
    sql: `
CREATE TABLE IF NOT EXISTS commitments (
  id                 TEXT    PRIMARY KEY,
  seed               TEXT    NOT NULL,
  text               TEXT    NOT NULL,
  description        TEXT    NOT NULL,
  by_json            TEXT    NOT NULL,
  "to"               TEXT    NOT NULL,
  party              TEXT    NOT NULL,
  due                INTEGER,
  status             TEXT    NOT NULL,
  basis_json         TEXT,
  proposal_record_id TEXT,
  ended_by_json      TEXT,
  note               TEXT,
  created_order      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS commitments_status_idx ON commitments (status);
CREATE INDEX IF NOT EXISTS commitments_to_idx ON commitments ("to");
CREATE INDEX IF NOT EXISTS commitments_order_idx ON commitments (created_order);

CREATE TABLE IF NOT EXISTS commitment_operations (
  operation_id  TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  commitment_id TEXT NOT NULL,
  status        TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    name: "create_commitment_pending_requests",
    sql: `
CREATE TABLE IF NOT EXISTS commitment_pending_requests (
  request_id    TEXT PRIMARY KEY,
  commitment_id TEXT NOT NULL,
  terms_json    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS commitment_pending_requests_commitment_idx
  ON commitment_pending_requests (commitment_id);
`,
  },
];

type CommitmentRow = typeof commitmentsTable.$inferSelect;

/** One commitment as the database holds it. */
interface StoredCommitment {
  readonly id: CommitmentId;
  readonly terms: Terms;
  readonly status: CommitmentStatus;
  readonly basis?: CommitmentBasis;
  readonly proposal?: RecordId;
  readonly endedBy?: Address;
  readonly note?: string;
}

function decodeRow(row: CommitmentRow): StoredCommitment {
  const id = row.id as CommitmentId;
  const terms: Terms = {
    id,
    text: row.text,
    description: row.description as EntityDescription,
    by: JSON.parse(row.byJson) as Address,
    to: row.to,
    party: row.party as CommitmentParty,
    ...(row.due === null ? {} : { due: row.due }),
  };
  return {
    id,
    terms,
    status: row.status as CommitmentStatus,
    ...(row.basisJson === null ? {} : { basis: JSON.parse(row.basisJson) as CommitmentBasis }),
    ...(row.proposalRecordId === null ? {} : { proposal: recordId(row.proposalRecordId) }),
    ...(row.endedByJson === null ? {} : { endedBy: JSON.parse(row.endedByJson) as Address }),
    ...(row.note === null ? {} : { note: row.note }),
  };
}

function mayCancel(one: StoredCommitment, by: Address | undefined): boolean {
  return by !== undefined && !ENDED.includes(one.status) && (same(by, OWNER) ||
    (same(by, one.terms.by) && (one.terms.party === "self" || one.status === "proposed")));
}

/** The record an action writes first: the one a commitment is born in, and the seed of its id. */
function birthOf(ctx: ActionContext): RecordId {
  return recordId(`${ctx.operationId}/emit/1`);
}

/** A description a person reads in a list, made from the text when none was given. */
function describe(text: string): EntityDescription {
  const line = (text.split("\n")[0] ?? "").trim();
  const short = line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
  return EntityDescription.parse(short.length >= 3 ? short : "Commitment");
}

/** Whether two addresses are the same. */
function same(a: Address | undefined, b: Address | undefined): boolean {
  return a !== undefined && b !== undefined && stableJson(a) === stableJson(b);
}

const OWNER: Address = { kind: "owner" };

/** The key of a sleep of a commitment: its deadline, or the end of the grace after it. */
function sleepKeyOf(id: string, which: "due" | "grace"): string {
  return `commitment:${id}:${which}`;
}
const SLEEP_KEY = /^commitment:(com-[0-9a-f]+):(due|grace)$/;

/** What a record says in words, and who it says wrote them, by the shape of the record that holds them. */
function wordsOf(row: StoredRecord | undefined): { text: string; author: { kind?: unknown } | undefined } | undefined {
  const data = row?.data as
    | { text?: unknown; body?: { text?: unknown }; from?: { kind?: unknown }; author?: { kind?: unknown } }
    | null
    | undefined;
  if (data === null || data === undefined || typeof data !== "object") return undefined;
  const text = typeof data.body?.text === "string" ? data.body.text : data.text;
  if (typeof text !== "string" || text.trim().length === 0) return undefined;
  return { text, author: typeof data.body?.text === "string" ? data.from : (data.author ?? data.from) };
}

/**
 * The owner's own words in a record, or nothing when it is not his: it has words, and he wrote it, or
 * the plugin that wrote it says he is its author. What a client wrote names its author by the client
 * alone: a client that may write a record could write any author into it.
 */
function ownersWords(row: StoredRecord | undefined): string | undefined {
  const words = wordsOf(row);
  if (row === undefined || words === undefined) return undefined;
  if (row.actor.kind === "client") return row.actor.principal?.kind === "owner" && (words.author === undefined || words.author.kind === "owner") ? words.text : undefined;
  return words.author?.kind === "owner" ? words.text : undefined;
}

/** A text as it is compared when one is said to quote another: no case, one space between words, no closing mark. */
function plain(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").replace(/[\s.!?,;:]+$/, "").trim();
}

/** When a moment is, as a person reads it. */
function when(at: number): string {
  return new Date(at).toISOString().replace(/:\d\d\.\d{3}Z$/, "Z");
}

function nextOrder(client: DrizzleDb): number {
  const row = client
    .select({ maxOrder: sql<number>`coalesce(max(${commitmentsTable.createdOrder}), 0)` })
    .from(commitmentsTable)
    .get();
  return (row?.maxOrder ?? 0) + 1;
}

const ACTIVE_STATUSES: readonly CommitmentStatus[] = ["proposed", "open", "due"];
const DEFAULT_COMMITMENT_LIST_LIMIT = 20;
const DEFAULT_BRIEFING_LIMIT = 5;
const DEFAULT_BRIEFING_BUDGET = 2_000;
const CommitmentCursorKeySchema = z.tuple([z.number().int().positive(), z.string().min(1)]);
const utf8Encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/** The commitments plugin. */
export function commitments(opts: CommitmentsOptions = {}): Plugin {
  const bind: CallerBinding = bindingOf(opts.messages);
  const grace = opts.graceMs ?? DEFAULT_GRACE_MS;
  if (!Number.isSafeInteger(grace) || grace < 0) throw new RangeError(`graceMs is a number of milliseconds, not negative: ${String(grace)}`);
  return plugin("commitments", (api) => {
    api.db.migrate(COMMITMENTS_MIGRATIONS);
    api.declare(...COMMITMENT_TYPES);

    const surfaces = createCommitmentsSurfaces({ db: api.db, graceMs: grace });
    api.offer(SURFACE_SOURCE, surfaces.source);
    api.offer(GLANCE_SLICE, surfaces.slice);
    api.offer(UI_MODULE, surfaces.uiModule);

    const journal = () => api.journal?.();

    const commitmentRecordRef = actionRef("commitment._record", {
      description: "Internal atomic recorder for commitment handlers.",
      internal: true,
      input: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("made"), data: CommitmentMade.schema }),
        z.object({ kind: z.literal("declined"), data: CommitmentDeclined.schema }),
        z.object({ kind: z.literal("delivered"), data: CommitmentDelivered.schema }),
        z.object({ kind: z.literal("missed"), data: CommitmentMissed.schema }),
      ]),
      output: z.object({ ok: z.literal(true) }),
    });
    api.action(
      action(commitmentRecordRef, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          if (ctx.caller.kind !== "handler" || !String(ctx.caller.handler).startsWith("commitments/")) {
            throw new DeniedError("commitment._record is reserved for commitments handlers");
          }
          ctx.db.transaction((tx) => {
            if (input.kind === "made") {
              const { basis, ...terms } = input.data;
              const existing = tx.select().from(commitmentsTable).where(eq(commitmentsTable.id, terms.id)).get();
              if (existing !== undefined && existing.status !== "proposed") return;
              const stored = tx.emit(CommitmentMade, input.data);
              if (existing === undefined) {
                tx.insert(commitmentsTable)
                  .values({
                    id: terms.id,
                    seed: String(stored.id),
                    text: terms.text,
                    description: terms.description,
                    byJson: JSON.stringify(terms.by),
                    to: terms.to,
                    party: terms.party,
                    due: terms.due ?? null,
                    status: "open",
                    basisJson: JSON.stringify(basis),
                    proposalRecordId: null,
                    endedByJson: null,
                    note: null,
                    createdOrder: nextOrder(tx.client),
                  })
                  .run();
              } else {
                tx.update(commitmentsTable)
                  .set({
                    text: terms.text,
                    description: terms.description,
                    byJson: JSON.stringify(terms.by),
                    to: terms.to,
                    party: terms.party,
                    due: terms.due ?? null,
                    status: "open",
                    basisJson: JSON.stringify(basis),
                  })
                  .where(and(eq(commitmentsTable.id, terms.id), eq(commitmentsTable.status, "proposed")))
                  .run();
              }
              return;
            }
            if (input.kind === "declined") {
              const existing = tx.select().from(commitmentsTable).where(eq(commitmentsTable.id, input.data.id)).get();
              if (existing?.status !== "proposed") return;
              tx.emit(CommitmentDeclined, input.data);
              tx.update(commitmentsTable)
                .set({ status: "declined" })
                .where(and(eq(commitmentsTable.id, input.data.id), eq(commitmentsTable.status, "proposed")))
                .run();
              return;
            }
            if (input.kind === "delivered") {
              const existing = tx.select().from(commitmentsTable).where(eq(commitmentsTable.id, input.data.id)).get();
              if (existing?.status !== "open") return;
              tx.emit(CommitmentDelivered, input.data);
              tx.update(commitmentsTable)
                .set({ status: "due" })
                .where(and(eq(commitmentsTable.id, input.data.id), eq(commitmentsTable.status, "open")))
                .run();
              return;
            }
            const existing = tx.select().from(commitmentsTable).where(eq(commitmentsTable.id, input.data.id)).get();
            if (existing === undefined || (existing.status !== "due" && existing.status !== "open")) return;
            tx.emit(CommitmentMissed, input.data);
            tx.update(commitmentsTable)
              .set({ status: "missed" })
              .where(eq(commitmentsTable.id, input.data.id))
              .run();
          });
          return { ok: true as const };
        },
      }),
    );

    const ids = new IdIndex("commitment", () => {
      if (!api.db.open) return [];
      return api.db.client
        .select({ id: commitmentsTable.id, seed: commitmentsTable.seed })
        .from(commitmentsTable)
        .orderBy(asc(commitmentsTable.createdOrder))
        .all();
    });

    const readById = (id: string): StoredCommitment | undefined => {
      if (!api.db.open) return undefined;
      const row = api.db.client.select().from(commitmentsTable).where(eq(commitmentsTable.id, id)).get();
      return row === undefined ? undefined : decodeRow(row);
    };

    const resolveCommitmentId = (text: string): CommitmentId => {
      const exact = readById(text);
      if (exact !== undefined) return exact.id;
      return ids.require(text);
    };

    const requireCommitment = (text: string): StoredCommitment => {
      const id = resolveCommitmentId(text);
      const found = readById(id);
      if (found === undefined) throw new UnknownId(text, "commitment");
      return found;
    };

    const speaker = (ctx: ActionContext): Address => {
      const address = bind(ctx.caller);
      if (address === undefined) throw new DeniedError("a commitment is made and ended by someone who speaks as an address; this caller speaks as none");
      return address;
    };

    api.action(
      action(commitmentMake, {
        recovery: "do-not-repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const by = speaker(ctx);
          if (input.due !== undefined && input.due + grace > MAX_MOMENT) {
            throw new RangeError(`the deadline ${input.due} and the grace after it reach past the last moment a date holds`);
          }
          const birth = birthOf(ctx);
          const terms: Terms = {
            id: ids.issue(birth),
            text: input.text,
            description: input.description ?? describe(input.text),
            by,
            to: input.to,
            party: input.party,
            ...(input.due === undefined ? {} : { due: input.due }),
          };
          let basis: CommitmentBasis | undefined;
          if (same(by, OWNER)) basis = { kind: "owner" };
          else if (input.party === "self") basis = { kind: "own" };
          else if (input.basis !== undefined) {
            const said = ownersWords(journal()?.get(recordId(input.basis.record)));
            if (said === undefined) {
              throw new DeniedError(`"${input.basis.record}" is not a record of the owner's words: a promise for the owner stands only on his word`);
            }
            if (input.due === undefined && plain(said).includes(plain(input.text))) basis = input.basis;
          }

          return ctx.db.transaction((tx) => {
            const status = basis === undefined ? ("proposed" as const) : ("open" as const);
            const stored =
              basis === undefined
                ? tx.emit(CommitmentProposed, terms)
                : tx.emit(CommitmentMade, { ...terms, basis });
            tx.insert(commitmentsTable)
              .values({
                id: terms.id,
                seed: String(stored.id),
                text: terms.text,
                description: terms.description,
                byJson: JSON.stringify(terms.by),
                to: terms.to,
                party: terms.party,
                due: terms.due ?? null,
                status,
                basisJson: basis === undefined ? null : JSON.stringify(basis),
                proposalRecordId: basis === undefined ? String(stored.id) : null,
                endedByJson: null,
                note: null,
                createdOrder: nextOrder(tx.client),
              })
              .onConflictDoNothing()
              .run();
            return { id: terms.id, status };
          });
        },
      }),
    );

    api.action(
      action(commitmentDone, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const id = resolveCommitmentId(input.id);
          const by = speaker(ctx);

          return ctx.db.transaction((tx) => {
            const op = tx
              .select()
              .from(commitmentOperationsTable)
              .where(eq(commitmentOperationsTable.operationId, String(ctx.operationId)))
              .get();
            if (op !== undefined && op.kind === "done" && op.commitmentId === id) {
              return { id, status: op.status as CommitmentStatus };
            }
            const row = tx.select().from(commitmentsTable).where(eq(commitmentsTable.id, id)).get();
            if (row === undefined) throw new UnknownId(input.id, "commitment");
            const found = decodeRow(row);
            if (found.status !== "open" && found.status !== "due" && found.status !== "missed") {
              throw new CommitmentClosed(found.id, found.status);
            }
            if (!same(by, OWNER) && !same(by, found.terms.by)) {
              throw new DeniedError("only the one who made a commitment, or the owner, may say it is done");
            }
            const nextStatus = found.status === "missed" ? ("kept-late" as const) : ("kept" as const);
            tx.emit(CommitmentKept, {
              id: found.id,
              basedOn: found.status,
              by,
              ...(input.note === undefined ? {} : { note: input.note }),
            });
            tx.update(commitmentsTable)
              .set({
                status: nextStatus,
                endedByJson: JSON.stringify(by),
                note: input.note ?? null,
              })
              .where(and(eq(commitmentsTable.id, found.id), eq(commitmentsTable.status, found.status)))
              .run();
            tx.insert(commitmentOperationsTable)
              .values({ operationId: String(ctx.operationId), kind: "done", commitmentId: found.id, status: nextStatus })
              .onConflictDoNothing()
              .run();
            return { id: found.id, status: nextStatus };
          });
        },
      }),
    );

    api.action(
      action(commitmentCancel, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const id = resolveCommitmentId(input.id);
          const by = speaker(ctx);

          return ctx.db.transaction((tx) => {
            const op = tx
              .select()
              .from(commitmentOperationsTable)
              .where(eq(commitmentOperationsTable.operationId, String(ctx.operationId)))
              .get();
            if (op !== undefined && op.kind === "cancel" && op.commitmentId === id) {
              return { id, status: "cancelled" as const };
            }
            const row = tx.select().from(commitmentsTable).where(eq(commitmentsTable.id, id)).get();
            if (row === undefined) throw new UnknownId(input.id, "commitment");
            const found = decodeRow(row);
            if (found.status !== "open" && found.status !== "due" && found.status !== "proposed") {
              throw new CommitmentClosed(found.id, found.status);
            }
            if (!mayCancel(found, by)) {
              throw new DeniedError(
                found.terms.party === "owner"
                  ? "only the owner may cancel a commitment made for him"
                  : "only the one who made a commitment, or the owner, may cancel it",
              );
            }
            tx.emit(CommitmentCancelled, {
              id: found.id,
              basedOn: found.status,
              by,
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            });
            tx.update(commitmentsTable)
              .set({
                status: "cancelled",
                endedByJson: JSON.stringify(by),
                note: input.reason ?? null,
              })
              .where(and(eq(commitmentsTable.id, found.id), eq(commitmentsTable.status, found.status)))
              .run();
            tx.insert(commitmentOperationsTable)
              .values({ operationId: String(ctx.operationId), kind: "cancel", commitmentId: found.id, status: "cancelled" })
              .onConflictDoNothing()
              .run();
            return { id: found.id, status: "cancelled" as const };
          });
        },
      }),
    );

    const entityOf = (found: StoredCommitment, detail: "summary" | "full"): CommitmentEntity => {
      if (detail === "full") {
        return {
          ...found.terms,
          id: found.terms.id,
          status: found.status,
          ...(found.basis === undefined ? {} : { basis: found.basis }),
          ...(found.endedBy === undefined ? {} : { endedBy: found.endedBy }),
          ...(found.note === undefined ? {} : { note: found.note }),
        };
      }
      const preview = previewText(found.terms.text, 240);
      return {
        ...found.terms,
        id: found.terms.id,
        text: preview.text,
        ...(preview.truncated ? { truncated: true as const } : {}),
        status: found.status,
      };
    };

    api.action(
      action(commitmentList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          const limit = input.limit ?? DEFAULT_COMMITMENT_LIST_LIMIT;
          const activeOnly = input.status === undefined ? (input.activeOnly ?? true) : (input.activeOnly ?? false);
          const filterHash = hashCursorFilter({ status: input.status, to: input.to, activeOnly });
          const cursorKey =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: commitmentList.name,
                  filterHash,
                  keySchema: CommitmentCursorKeySchema,
                }).key;

          const conditions = [];
          if (input.status !== undefined) {
            conditions.push(eq(commitmentsTable.status, input.status));
          } else if (activeOnly) {
            conditions.push(inArray(commitmentsTable.status, [...ACTIVE_STATUSES]));
          }
          if (input.to !== undefined) conditions.push(eq(commitmentsTable.to, input.to));
          if (cursorKey !== undefined) {
            const [cursorOrder, cursorId] = cursorKey;
            conditions.push(
              or(
                lt(commitmentsTable.createdOrder, cursorOrder),
                and(eq(commitmentsTable.createdOrder, cursorOrder), lt(commitmentsTable.id, cursorId)),
              )!,
            );
          }

          const baseQuery = api.db.client.select().from(commitmentsTable);
          const fetched = (
            conditions.length === 0
              ? baseQuery
              : baseQuery.where(conditions.length === 1 ? conditions[0]! : and(...conditions))
          )
            .orderBy(desc(commitmentsTable.createdOrder), desc(commitmentsTable.id))
            .limit(limit + 1)
            .all();

          const hasMore = fetched.length > limit;
          const pageRows = hasMore ? fetched.slice(0, limit) : fetched;
          const caller = bind(ctx.caller);
          const items = pageRows.map((row) => {
            const one = decodeRow(row);
            const cancellableByCaller = mayCancel(one, caller);
            return {
              id: one.terms.id,
              description: one.terms.description,
              by: one.terms.by,
              ...(cancellableByCaller ? { canCancel: true as const } : {}),
              status: one.status,
              party: one.terms.party,
              to: one.terms.to,
              ...(one.terms.due === undefined ? {} : { due: one.terms.due }),
            };
          });
          const last = pageRows.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({
                  a: commitmentList.name,
                  f: filterHash,
                  k: [last.createdOrder, last.id] as const,
                })
              : undefined;

          return {
            items,
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        },
      }),
    );

    api.action(
      action(commitmentGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => entityOf(requireCommitment(input.id), input.detail ?? "summary"),
      }),
    );

    // The section of an agent's briefing: what it is to deliver and what it promised, not yet ended.
    api.offer(AGENT_BRIEFING, { title: "Commitments", action: commitmentBriefing.name });
    api.action(
      action(commitmentBriefing, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async ({ agent, budget, limit }) => {
          const self: Address = { kind: "agent", id: agent };
          const maxItems = limit ?? DEFAULT_BRIEFING_LIMIT;
          const maxBytes = (budget ?? DEFAULT_BRIEFING_BUDGET) * 4;
          const rows = api.db.client
            .select()
            .from(commitmentsTable)
            .where(inArray(commitmentsTable.status, [...ACTIVE_STATUSES]))
            .all();

          const matching = rows
            .map((row) => ({ item: decodeRow(row), createdOrder: row.createdOrder }))
            .filter(({ item }) => item.terms.to === agent || same(item.terms.by, self))
            .sort((a, b) => {
              const dueA = a.item.terms.due ?? Number.POSITIVE_INFINITY;
              const dueB = b.item.terms.due ?? Number.POSITIVE_INFINITY;
              if (dueA !== dueB) return dueA - dueB;
              const dueRankA = a.item.status === "due" ? 0 : 1;
              const dueRankB = b.item.status === "due" ? 0 : 1;
              if (dueRankA !== dueRankB) return dueRankA - dueRankB;
              if (a.createdOrder !== b.createdOrder) return b.createdOrder - a.createdOrder;
              return b.item.id.localeCompare(a.item.id);
            });

          if (matching.length === 0) return { text: "" };

          const continuationOf = (omitted: number): string =>
            `(${String(omitted)} more active commitment${omitted === 1 ? "" : "s"}; inspect via commitment.list({ to: ${JSON.stringify(agent)}, activeOnly: true }).)`;

          const packed: string[] = [];
          const cap = Math.min(maxItems, matching.length);
          for (let i = 0; i < cap; i += 1) {
            const one = matching[i]!.item;
            const line = `${one.terms.id}  ${one.status}  ${one.terms.due === undefined ? "no deadline" : `due ${when(one.terms.due)}`}  ${one.terms.description}`;
            const candidate = [...packed, line];
            const remainingAfter = matching.length - candidate.length;
            const withFooter = remainingAfter > 0 ? [...candidate, continuationOf(remainingAfter)] : candidate;
            if (packed.length > 0 && utf8Bytes(withFooter.join("\n")) > maxBytes) break;
            packed.push(line);
          }

          const omitted = matching.length - packed.length;
          if (omitted > 0) {
            packed.push(continuationOf(omitted));
            return {
              text: packed.join("\n"),
              truncated: true as const,
              omitted,
              total: matching.length,
            };
          }
          return { text: packed.join("\n") };
        },
      }),
    );

    /** Whether a proposal still waits for the owner: an answer to one that ended decides nothing. */
    const stillProposed = (id: CommitmentId): boolean => readById(id)?.status === "proposed";

    type ConfirmTerminalEvent =
      | { readonly type: typeof RequestAnswered.name; readonly data: z.output<typeof RequestAnswered.schema> }
      | { readonly type: typeof RequestCancelledRecord.name; readonly data: z.output<typeof RequestCancelledRecord.schema> }
      | { readonly type: typeof RequestExpiredRecord.name; readonly data: z.output<typeof RequestExpiredRecord.schema> };

    const terminalRequestEvent = (requestId: string): ConfirmTerminalEvent | undefined => {
      const reader = journal();
      if (reader === undefined) return undefined;
      const answered = reader.find({ type: RequestAnswered.name, field: "id", equals: requestId })[0];
      if (answered !== undefined) {
        return { type: RequestAnswered.name, data: RequestAnswered.schema.parse(answered.data) };
      }
      const cancelled = reader.find({ type: RequestCancelledRecord.name, field: "id", equals: requestId })[0];
      if (cancelled !== undefined) {
        return { type: RequestCancelledRecord.name, data: RequestCancelledRecord.schema.parse(cancelled.data) };
      }
      const expired = reader.find({ type: RequestExpiredRecord.name, field: "id", equals: requestId })[0];
      if (expired !== undefined) {
        return { type: RequestExpiredRecord.name, data: RequestExpiredRecord.schema.parse(expired.data) };
      }
      return undefined;
    };

    const settlingConfirm = new Set<string>();
    const settleConfirm = async (event: ConfirmTerminalEvent, ctx: HandlerContext): Promise<void> => {
      if (!api.db.open || settlingConfirm.has(event.data.id)) return;
      const pending = api.db.client
        .select()
        .from(commitmentPendingRequestsTable)
        .where(eq(commitmentPendingRequestsTable.requestId, event.data.id))
        .get();
      if (pending === undefined) return;
      settlingConfirm.add(event.data.id);
      try {
        const terms = CommitmentProposed.schema.parse(JSON.parse(pending.termsJson));
        if (stillProposed(terms.id)) {
          if (event.type === RequestAnswered.name) {
            const answered = event.data as z.output<typeof RequestAnswered.schema>;
            if (isYes(answered.answer)) {
              await ctx.call(commitmentRecordRef, { kind: "made", data: { ...terms, basis: { kind: "owner-confirmed", request: answered.id } } });
            } else {
              await ctx.call(commitmentRecordRef, { kind: "declined", data: { id: terms.id, request: answered.id } });
            }
          } else {
            await ctx.call(commitmentRecordRef, { kind: "declined", data: { id: terms.id, request: event.data.id } });
          }
        }
        api.db.client
          .delete(commitmentPendingRequestsTable)
          .where(eq(commitmentPendingRequestsTable.requestId, event.data.id))
          .run();
      } finally {
        settlingConfirm.delete(event.data.id);
      }
    };

    // A proposal is put to the owner non-blockingly; its outcome is settled reactively when the request ends.
    api.on(CommitmentProposed, { id: "commitment-confirm", concurrency: Infinity }, async (terms, ctx) => {
      if (!stillProposed(terms.id)) return;
      const due = terms.due === undefined ? "" : ` by ${when(terms.due)}`;
      const asked = await ctx.call(requestAsk, {
        to: OWNER,
        answerPolicy: "owner-only",
        question: CONFIRM_QUESTION,
        input: {
          kind: "confirm",
          title: `Promise for you${due}: ${terms.text}`,
          detail: `Proposed by ${terms.by.kind === "agent" ? `agent ${terms.by.id}` : terms.by.kind} as ${terms.id}. It stands only if you confirm it.`,
          options: confirmOptions(),
          allowOther: false,
        },
        from: terms.by,
      });
      api.db.transaction((tx) => {
        tx.insert(commitmentPendingRequestsTable)
          .values({ requestId: asked.id, commitmentId: terms.id, termsJson: JSON.stringify(terms) })
          .onConflictDoNothing()
          .run();
      });
      const already = terminalRequestEvent(asked.id);
      if (already !== undefined) await settleConfirm(already, ctx);
    });

    api.on(
      [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord],
      { id: "commitment-confirm-resolved", concurrency: Infinity },
      async (event, ctx) => {
        await settleConfirm(event as ConfirmTerminalEvent, ctx);
      },
    );

    const withdraw = async (ctx: HandlerContext, requestId: z.infer<typeof RequestCreated.schema>["id"], by: Address) => {
      await ctx.outcome(requestCancel, { id: requestId, reason: "the proposed commitment was cancelled", by });
    };

    // A cancelled proposal takes its question with it, whether it was asked before the cancel ...
    api.on(CommitmentCancelled, { id: "commitment-withdraw" }, async (data, ctx) => {
      const found = readById(data.id);
      if (found?.proposal === undefined || found.basis !== undefined) return;
      const pending = api.db.open
        ? api.db.client
            .select({ requestId: commitmentPendingRequestsTable.requestId })
            .from(commitmentPendingRequestsTable)
            .where(eq(commitmentPendingRequestsTable.commitmentId, data.id))
            .get()
        : undefined;
      let requestId = pending?.requestId as z.infer<typeof RequestCreated.schema>["id"] | undefined;
      if (requestId === undefined) {
        const asked = await ctx.outcome(requestFind, { cause: String(found.proposal), question: CONFIRM_QUESTION });
        if (asked.status === "completed") requestId = asked.value.id;
      }
      if (requestId === undefined) return;
      const state = await ctx.outcome(requestGet, { id: requestId });
      if (state.status !== "completed" || state.value.status !== "open") return;
      await withdraw(ctx, requestId, found.terms.by);
    });
    // ... or asked after it.
    api.on(RequestCreated, { id: "commitment-withdraw-late", filter: { question: CONFIRM_QUESTION } }, async (created, ctx, at) => {
      if (at.cause === null) return;
      const proposal = journal()?.get(at.cause);
      if (proposal?.type !== CommitmentProposed.name) return;
      const found = readById(CommitmentProposed.schema.parse(proposal.data).id);
      if (found?.status === "cancelled") await withdraw(ctx, created.id, found.terms.by);
    });

    // A commitment with a deadline sleeps until it.
    api.on(CommitmentMade, { id: "commitment-due" }, async (made, ctx) => {
      if (made.due === undefined) return;
      await ctx.call(timerSleepRequest, { at: made.due, key: sleepKeyOf(made.id, "due") });
    });

    // At the deadline an open commitment is told to its agent; after the grace one that is not done is
    // missed, delivered or not.
    api.on(TimerSlept, { id: "commitment-wake", requires: [TimerSlept], concurrency: Infinity }, async (wake, ctx, at) => {
      const matched = SLEEP_KEY.exec(wake.key);
      if (matched === null) return;
      const [, id, which] = matched;
      const found = id === undefined ? undefined : readById(id);
      const due = found?.terms.due;
      if (id === undefined || found === undefined || due === undefined) return;
      const outrun = (): boolean => {
        const status = readById(id)?.status;
        return status === "kept" || status === "cancelled";
      };
      if (which === "due" && found.status === "open") {
        if (outrun()) return;
        const told = await ctx.outcome(agentNotify, { agent: found.terms.to, text: `Commitment ${found.terms.id} is due now: ${found.terms.text}` });
        if (outrun()) return;
        if (told.status === "completed") await ctx.call(commitmentRecordRef, { kind: "delivered", data: { id: found.terms.id, due, at: at.at } });
        await ctx.call(timerSleepRequest, { at: due + grace, key: sleepKeyOf(found.terms.id, "grace") });
      } else if (which === "grace" && (found.status === "due" || found.status === "open")) {
        if (outrun()) return;
        await ctx.call(commitmentRecordRef, { kind: "missed", data: { id: found.terms.id, due, at: at.at } });
        await ctx.outcome(agentNotify, { agent: found.terms.to, text: `Commitment ${found.terms.id} was missed: ${found.terms.text}` });
      }
    });

    api.summarize(() => {
      if (!api.db.open) return {};
      const rows = api.db.client
        .select({ status: commitmentsTable.status, total: sql<number>`count(*)` })
        .from(commitmentsTable)
        .groupBy(commitmentsTable.status)
        .all();
      const counts: Record<string, number> = {};
      for (const row of rows) counts[row.status] = row.total;
      return counts;
    });
  }, { summary: "Promises, deadlines, reminders, and completion status", skill: "niwa-memory" });
}
