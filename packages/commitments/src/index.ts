/**
 * The commitments plugin: promises with a deadline, delivered to an agent's inbox when they come due,
 * and done, missed or cancelled.
 *
 * Commitments are stored in an indexed SQLite table (`commitments`) alongside emitted journal records.
 * The deadline is a sleep of the timers, asked through their action; the inbox is the agents plugin's,
 * reached through `agent.notify`.
 */

import { and, asc, eq, sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  DeniedError,
  EntityDescription,
  IdIndex,
  UnknownId,
  action,
  confirmOptions,
  isYes,
  recordId,
  seq,
  stableJson,
} from "@niwa-labs/core";
import type { ActionContext, Address, RecordId, Seq, Step, StoredRecord } from "@niwa-labs/core";
import { AGENT_BRIEFING, agentNotify } from "@niwa-labs/agent/records";
import { COCKPIT_MODULE, bindingOf, plugin } from "@niwa-labs/plugin";
import type { CallerBinding, DrizzleDb, MessagesOptions, Plugin, PluginDb, PluginMigration } from "@niwa-labs/plugin";
import { REQUEST_TYPES, RequestCancelled, RequestCreated, RequestExpired, fold as foldRequest, requestAsk, requestCancel } from "@niwa-labs/requests/records";
import { TimerSlept, timerSleepRequest } from "@niwa-labs/timer/records";
import { fileURLToPath } from "node:url";

import type { z } from "zod";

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

function applyCommittedRecord(db: PluginDb, row: StoredRecord): void {
  if (!db.open) return;
  db.transaction((tx) => {
    if (row.type === CommitmentProposed.name) {
      const parsed = CommitmentProposed.schema.safeParse(row.data);
      if (!parsed.success) return;
      const terms = parsed.data;
      const existing = tx.select().from(commitmentsTable).where(eq(commitmentsTable.id, terms.id)).get();
      if (existing === undefined) {
        tx.insert(commitmentsTable)
          .values({
            id: terms.id,
            seed: String(row.id),
            text: terms.text,
            description: terms.description,
            byJson: JSON.stringify(terms.by),
            to: terms.to,
            party: terms.party,
            due: terms.due ?? null,
            status: "proposed",
            basisJson: null,
            proposalRecordId: String(row.id),
            endedByJson: null,
            note: null,
            createdOrder: nextOrder(tx.client),
          })
          .run();
      } else if (existing.proposalRecordId === null) {
        tx.update(commitmentsTable)
          .set({ proposalRecordId: String(row.id) })
          .where(eq(commitmentsTable.id, terms.id))
          .run();
      }
      return;
    }

    if (row.type === CommitmentMade.name) {
      const parsed = CommitmentMade.schema.safeParse(row.data);
      if (!parsed.success) return;
      const { basis, ...terms } = parsed.data;
      const existing = tx.select().from(commitmentsTable).where(eq(commitmentsTable.id, terms.id)).get();
      if (existing === undefined) {
        tx.insert(commitmentsTable)
          .values({
            id: terms.id,
            seed: String(row.id),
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
      } else if (existing.status === "proposed") {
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

    const id = (row.data as { id?: string } | null)?.id;
    if (typeof id !== "string") return;
    const existing = tx.select().from(commitmentsTable).where(eq(commitmentsTable.id, id)).get();
    if (existing === undefined) return;
    const status = existing.status as CommitmentStatus;

    if (row.type === CommitmentDelivered.name && status === "open") {
      tx.update(commitmentsTable).set({ status: "due" }).where(eq(commitmentsTable.id, id)).run();
    } else if (row.type === CommitmentMissed.name && (status === "due" || status === "open")) {
      tx.update(commitmentsTable).set({ status: "missed" }).where(eq(commitmentsTable.id, id)).run();
    } else if (row.type === CommitmentDeclined.name && status === "proposed") {
      tx.update(commitmentsTable).set({ status: "declined" }).where(eq(commitmentsTable.id, id)).run();
    } else if (row.type === CommitmentKept.name && (status === "open" || status === "due" || status === "missed")) {
      const parsed = CommitmentKept.schema.safeParse(row.data);
      if (!parsed.success) return;
      tx.update(commitmentsTable)
        .set({
          status: status === "missed" ? "kept-late" : "kept",
          endedByJson: parsed.data.by === undefined ? null : JSON.stringify(parsed.data.by),
          note: parsed.data.note ?? null,
        })
        .where(eq(commitmentsTable.id, id))
        .run();
    } else if (row.type === CommitmentCancelled.name && !ENDED.includes(status)) {
      const parsed = CommitmentCancelled.schema.safeParse(row.data);
      if (!parsed.success) return;
      tx.update(commitmentsTable)
        .set({
          status: "cancelled",
          endedByJson: parsed.data.by === undefined ? null : JSON.stringify(parsed.data.by),
          note: parsed.data.reason ?? null,
        })
        .where(eq(commitmentsTable.id, id))
        .run();
    }
  });
}

/** The commitments plugin. */
export function commitments(opts: CommitmentsOptions = {}): Plugin {
  const bind: CallerBinding = bindingOf(opts.messages);
  const grace = opts.graceMs ?? DEFAULT_GRACE_MS;
  if (!Number.isSafeInteger(grace) || grace < 0) throw new RangeError(`graceMs is a number of milliseconds, not negative: ${String(grace)}`);
  return plugin("commitments", (api) => {
    api.db.migrate(COMMITMENTS_MIGRATIONS);
    api.declare(...COMMITMENT_TYPES);
    // The cards of the commitments in the cockpit: a client module, offered by the path of its source.
    api.offer(COCKPIT_MODULE, { id: "commitments", entry: fileURLToPath(new URL("./cockpit/index.tsx", import.meta.url)) });

    const journal = () => api.journal?.();

    const commitmentTypeNames = new Set<string>(COMMITMENT_TYPES.map((type) => type.name));
    api.onCommit((records) => {
      for (const row of records) {
        if (commitmentTypeNames.has(row.type)) applyCommittedRecord(api.db, row);
      }
    });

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

    const entityOf = (found: StoredCommitment): CommitmentEntity => ({
      ...found.terms,
      id: found.terms.id,
      status: found.status,
      ...(found.basis === undefined ? {} : { basis: found.basis }),
      ...(found.endedBy === undefined ? {} : { endedBy: found.endedBy }),
      ...(found.note === undefined ? {} : { note: found.note }),
    });

    api.action(
      action(commitmentList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          const conditions = [];
          if (input.status !== undefined) conditions.push(eq(commitmentsTable.status, input.status));
          if (input.to !== undefined) conditions.push(eq(commitmentsTable.to, input.to));
          const rows =
            conditions.length === 0
              ? api.db.client.select().from(commitmentsTable).orderBy(asc(commitmentsTable.createdOrder)).all()
              : api.db.client
                  .select()
                  .from(commitmentsTable)
                  .where(conditions.length === 1 ? conditions[0]! : and(...conditions))
                  .orderBy(asc(commitmentsTable.createdOrder))
                  .all();
          const caller = bind(ctx.caller);
          return {
            items: rows.map((row) => {
              const one = decodeRow(row);
              return {
                id: one.terms.id,
                description: one.terms.description,
                by: one.terms.by,
                canCancel: mayCancel(one, caller),
                status: one.status,
                party: one.terms.party,
                to: one.terms.to,
                ...(one.terms.due === undefined ? {} : { due: one.terms.due }),
              };
            }),
          };
        },
      }),
    );

    api.action(
      action(commitmentGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => entityOf(requireCommitment(input.id)),
      }),
    );

    // The section of an agent's briefing: what it is to deliver and what it promised, not yet ended.
    api.offer(AGENT_BRIEFING, { title: "Commitments", action: commitmentBriefing.name });
    api.action(
      action(commitmentBriefing, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async ({ agent }) => {
          const self: Address = { kind: "agent", id: agent };
          const rows = api.db.client
            .select()
            .from(commitmentsTable)
            .where(sql`${commitmentsTable.status} NOT IN ('kept', 'kept-late', 'missed', 'cancelled', 'declined')`)
            .orderBy(asc(commitmentsTable.createdOrder))
            .all();
          const lines = rows
            .map(decodeRow)
            .filter((one) => one.terms.to === agent || same(one.terms.by, self))
            .map((one) => `${one.terms.id}  ${one.status}  ${one.terms.due === undefined ? "no deadline" : `due ${when(one.terms.due)}`}  ${one.terms.description}`);
          return { text: lines.join("\n") };
        },
      }),
    );

    /** Whether a proposal still waits for the owner: an answer to one that ended decides nothing. */
    const stillProposed = (id: CommitmentId): boolean => readById(id)?.status === "proposed";

    // A proposal is put to the owner. The asks wait side by side: one he leaves open holds no other.
    api.on(CommitmentProposed, { id: "commitment-confirm", concurrency: Infinity }, async (terms, step) => {
      const due = terms.due === undefined ? "" : ` by ${when(terms.due)}`;
      try {
        const asked = await step(requestAsk, {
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
        if (!("answer" in asked)) return;
        if (!stillProposed(terms.id)) return;
        if (isYes(asked.answer)) await step.emit(CommitmentMade, { ...terms, basis: { kind: "owner-confirmed", request: asked.id } });
        else await step.emit(CommitmentDeclined, { id: terms.id, request: asked.id });
      } catch (error) {
        if (!(error instanceof RequestCancelled) && !(error instanceof RequestExpired)) throw error;
        if (stillProposed(terms.id)) await step.emit(CommitmentDeclined, { id: terms.id, request: error.request });
      }
    });

    /** The question that confirms a proposal, when it was asked before `at` and is still open then. */
    const openConfirmation = (proposal: RecordId, at: Seq): z.infer<typeof RequestCreated.schema> | undefined => {
      const reader = journal();
      const asked = reader?.since(seq(0), [RequestCreated.name]).find((row) => row.seq <= at && row.cause === proposal);
      if (reader === undefined || asked === undefined) return undefined;
      const created = RequestCreated.schema.parse(asked.data);
      const ended = reader.since(asked.seq, REQUEST_TYPES.map((type) => type.name)).filter((row) => row.seq <= at && (row.data as { id?: string }).id === created.id);
      return foldRequest([asked, ...ended], bind).get(created.id)?.status === "open" ? created : undefined;
    };
    const withdraw = async (step: Step, request: z.infer<typeof RequestCreated.schema>, by: Address) => {
      await step.outcome(requestCancel, { id: request.id, reason: "the proposed commitment was cancelled", by });
    };

    // A cancelled proposal takes its question with it, whether it was asked before the cancel ...
    api.on(CommitmentCancelled, { id: "commitment-withdraw" }, async (data, step, at) => {
      const found = readById(data.id);
      if (found?.proposal === undefined || found.basis !== undefined) return;
      const open = openConfirmation(found.proposal, at.seq);
      if (open !== undefined) await withdraw(step, open, found.terms.by);
    });
    // ... or asked after it.
    api.on(RequestCreated, { id: "commitment-withdraw-late", filter: { question: CONFIRM_QUESTION } }, async (created, step, at) => {
      if (at.cause === null) return;
      const proposal = journal()?.get(at.cause);
      if (proposal?.type !== CommitmentProposed.name) return;
      const found = readById(CommitmentProposed.schema.parse(proposal.data).id);
      if (found?.status === "cancelled") await withdraw(step, created, found.terms.by);
    });

    // A commitment with a deadline sleeps until it.
    api.on(CommitmentMade, { id: "commitment-due" }, async (made, step) => {
      if (made.due === undefined) return;
      await step(timerSleepRequest, { at: made.due, key: sleepKeyOf(made.id, "due") });
    });

    // At the deadline an open commitment is told to its agent; after the grace one that is not done is
    // missed, delivered or not.
    api.on(TimerSlept, { id: "commitment-wake", requires: [TimerSlept], concurrency: Infinity }, async (wake, step, at) => {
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
        const told = await step.outcome(agentNotify, { agent: found.terms.to, text: `Commitment ${found.terms.id} is due now: ${found.terms.text}` });
        if (outrun()) return;
        if (told.status === "completed") await step.emit(CommitmentDelivered, { id: found.terms.id, due, at: at.at });
        await step(timerSleepRequest, { at: due + grace, key: sleepKeyOf(found.terms.id, "grace") });
      } else if (which === "grace" && (found.status === "due" || found.status === "open")) {
        if (outrun()) return;
        await step.emit(CommitmentMissed, { id: found.terms.id, due, at: at.at });
        await step.outcome(agentNotify, { agent: found.terms.to, text: `Commitment ${found.terms.id} was missed: ${found.terms.text}` });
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
  });
}
