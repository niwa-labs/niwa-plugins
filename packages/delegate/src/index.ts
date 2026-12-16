/**
 * The delegate plugin: it answers for the owner the requests put to one agent.
 *
 * A request addressed to the agent is answered from the owner's decision about the same question in
 * the same area, when one stands. A request of an area that has a judge goes to the judge, with the
 * context the data owners give for it. The agent, or anyone a grant lets decide the area, may decide
 * it within that bound. What is left goes to the owner, and his answer is his decision from then on,
 * unless it was given for this time only. Whatever was passed on for a request is withdrawn when the
 * request is over without it.
 *
 * Decisions, their revision history, handling claims, and forwards are stored in indexed SQLite
 * tables (`delegate_decisions`, `delegate_decision_revisions`, `delegate_handlings`,
 * `delegate_forwards`) alongside emitted journal records.
 */

import { and, asc, desc, eq, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import {
  DeniedError,
  EntityDescription,
  IdIndex,
  UnknownId,
  ValidationError,
  action,
  actionRef,
  answerMismatch,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  issueId,
  pickedOptions,
  recordId,
  stableJson,
  timestamp,
} from "@niwa-labs/niwa/core";
import type { Address, Answer, HandlerContext, JournalReader, OptionFlavor, Question, Seq, StoredRecord } from "@niwa-labs/niwa/core";
import { bindingOf, plugin } from "@niwa-labs/niwa/plugin";
import type { CallerBinding, DrizzleDb, MessagesOptions, Plugin, PluginDb, PluginMigration } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";
import {
  REQUEST_TYPES,
  RequestAnswered,
  RequestCancelledRecord,
  RequestCreated,
  RequestExpiredRecord,
  RequestId,
  fold as foldRequests,
  operatorAnswered,
  requestAsk,
  requestCancel,
  requestResolve,
} from "@niwa-labs/niwa/requests/records";
import type { RequestState } from "@niwa-labs/niwa/requests/records";
import { z } from "zod";

import {
  ContextAnswer,
  DELEGATE_TYPES,
  HandlingStarted,
  DecisionMade,
  DecisionRevoked,
  RequestForwarded,
  contextSource,
  delegateDecide,
  delegateDecisionList,
  delegateRecall,
  delegateRevoke,
} from "./records.ts";
import type { ContextItem, ContextRequest, DecisionId, DecisionKind } from "./records.ts";
import { createDelegateSurfaces } from "./surface.ts";

export * from "./records.ts";

export interface DelegateOptions {
  /** The agent the requests are addressed to: delegate answers what is put to it. */
  readonly agent: string;
  /** The judge of an area: the address a request of that area is passed to before the owner. */
  readonly judges?: Readonly<Record<string, Address>>;
  /**
   * The actions that answer a request for context (`contextSource`), asked before a request goes to
   * a judge. A memory serves one; delegate knows it only by name.
   */
  readonly context?: readonly string[];
  /** How long a judge has to answer before the request goes on to the owner. Default: an hour. */
  readonly judgeWaitMs?: number;
  /** What address a caller speaks as: the same binding the messages module uses. */
  readonly messages?: MessagesOptions;
}

/** How long a judge has to answer, by default. */
export const DEFAULT_JUDGE_WAIT_MS = 3_600_000;

/** How many times the owner is asked again for an answer the request's own question refuses. */
const MAX_OWNER_ROUNDS = 3;

/** The longest description a list shows, and the shortest. */
const DESCRIPTION_MAX_CHARS = 60;
const DESCRIPTION_MIN_CHARS = 3;

type Created = z.infer<typeof RequestCreated.schema>;
type Decision = z.infer<typeof DecisionMade.schema>;

/** Drizzle table holding decisions indexed for recall (including `asOf`), listing, and lookup. */
export const delegateDecisionsTable = sqliteTable(
  "delegate_decisions",
  {
    id: text("id").primaryKey(),
    seed: text("seed").notNull(),
    description: text("description").notNull(),
    question: text("question").notNull(),
    area: text("area").notNull(),
    kind: text("kind").notNull(),
    answerJson: text("answer_json").notNull(),
    request: text("request").notNull(),
    groundsJson: text("grounds_json").notNull(),
    byJson: text("by_json"),
    madeSeq: integer("made_seq").notNull(),
    revoked: integer("revoked").notNull(),
    revokedSeq: integer("revoked_seq"),
    revokedByJson: text("revoked_by_json"),
    revokedReason: text("revoked_reason"),
  },
  (table) => [
    uniqueIndex("delegate_decisions_request_kind_uidx").on(table.request, table.kind),
    index("delegate_decisions_recall_idx").on(table.kind, table.area, table.question, table.madeSeq),
    index("delegate_decisions_area_seq_idx").on(table.area, table.madeSeq),
    index("delegate_decisions_seq_idx").on(table.madeSeq),
  ],
);

/** Drizzle table holding per-decision lifecycle revisions (`made`, `revoked`) with journal seq. */
export const delegateDecisionRevisionsTable = sqliteTable(
  "delegate_decision_revisions",
  {
    decisionId: text("decision_id").notNull(),
    rev: integer("rev").notNull(),
    seq: integer("seq").notNull(),
    event: text("event").notNull(),
    byJson: text("by_json"),
    reason: text("reason"),
  },
  (table) => [
    primaryKey({ columns: [table.decisionId, table.rev] }),
    index("delegate_decision_revisions_seq_idx").on(table.decisionId, table.seq),
  ],
);

/** Drizzle table recording which requests have been claimed by a delegate handler. */
export const delegateHandlingsTable = sqliteTable("delegate_handlings", {
  request: text("request").primaryKey(),
  seq: integer("seq").notNull(),
});

/** Drizzle table indexing forwarded requests by original request. */
export const delegateForwardsTable = sqliteTable(
  "delegate_forwards",
  {
    request: text("request").notNull(),
    invocation: text("invocation").notNull(),
    toJson: text("to_json").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.request, table.invocation, table.seq] }),
    index("delegate_forwards_request_idx").on(table.request),
  ],
);

/** Drizzle table mapping forwarded request ids to their reactive continuation state. */
export const delegatePendingForwardsTable = sqliteTable(
  "delegate_pending_forwards",
  {
    forwardRequestId: text("forward_request_id").primaryKey(),
    originalRequestId: text("original_request_id").notNull(),
    stage: text("stage").notNull(),
    area: text("area"),
    judgeJson: text("judge_json"),
    round: integer("round").notNull(),
  },
  (table) => [index("delegate_pending_forwards_original_idx").on(table.originalRequestId)],
);

/** Drizzle table linking an original request to every child request forwarded for it. */
export const delegateForwardedRequestsTable = sqliteTable(
  "delegate_forwarded_requests",
  {
    originalRequest: text("original_request").notNull(),
    forwardRequest: text("forward_request").notNull(),
  },
  (table) => [primaryKey({ columns: [table.originalRequest, table.forwardRequest] })],
);

const DELEGATE_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_delegate_tables",
    sql: `
CREATE TABLE IF NOT EXISTS delegate_decisions (
  id              TEXT    PRIMARY KEY,
  seed            TEXT    NOT NULL,
  description     TEXT    NOT NULL,
  question        TEXT    NOT NULL,
  area            TEXT    NOT NULL,
  kind            TEXT    NOT NULL,
  answer_json     TEXT    NOT NULL,
  request         TEXT    NOT NULL,
  grounds_json    TEXT    NOT NULL,
  by_json         TEXT,
  made_seq        INTEGER NOT NULL,
  revoked         INTEGER NOT NULL DEFAULT 0,
  revoked_seq     INTEGER,
  revoked_by_json TEXT,
  revoked_reason  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS delegate_decisions_request_kind_uidx
  ON delegate_decisions (request, kind);
CREATE INDEX IF NOT EXISTS delegate_decisions_recall_idx
  ON delegate_decisions (kind, area, question, made_seq);
CREATE INDEX IF NOT EXISTS delegate_decisions_area_seq_idx
  ON delegate_decisions (area, made_seq);
CREATE INDEX IF NOT EXISTS delegate_decisions_seq_idx
  ON delegate_decisions (made_seq);

CREATE TABLE IF NOT EXISTS delegate_decision_revisions (
  decision_id TEXT    NOT NULL,
  rev         INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  event       TEXT    NOT NULL,
  by_json     TEXT,
  reason      TEXT,
  PRIMARY KEY (decision_id, rev)
);
CREATE INDEX IF NOT EXISTS delegate_decision_revisions_seq_idx
  ON delegate_decision_revisions (decision_id, seq);

CREATE TABLE IF NOT EXISTS delegate_handlings (
  request TEXT    PRIMARY KEY,
  seq     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS delegate_forwards (
  request    TEXT    NOT NULL,
  invocation TEXT    NOT NULL,
  to_json    TEXT    NOT NULL,
  seq        INTEGER NOT NULL,
  PRIMARY KEY (request, invocation, seq)
);
CREATE INDEX IF NOT EXISTS delegate_forwards_request_idx
  ON delegate_forwards (request);
`,
  },
  {
    version: 2,
    name: "create_delegate_pending_forwards",
    sql: `
CREATE TABLE IF NOT EXISTS delegate_pending_forwards (
  forward_request_id  TEXT    PRIMARY KEY,
  original_request_id TEXT    NOT NULL,
  stage               TEXT    NOT NULL,
  area                TEXT,
  judge_json          TEXT,
  round               INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS delegate_pending_forwards_original_idx
  ON delegate_pending_forwards (original_request_id);

CREATE TABLE IF NOT EXISTS delegate_forwarded_requests (
  original_request TEXT NOT NULL,
  forward_request  TEXT NOT NULL,
  PRIMARY KEY (original_request, forward_request)
);
`,
  },
];

type DecisionRow = typeof delegateDecisionsTable.$inferSelect;

function decodeDecision(row: DecisionRow): Decision {
  return {
    id: row.id as DecisionId,
    description: row.description as EntityDescription,
    question: row.question,
    area: row.area,
    kind: row.kind as DecisionKind,
    answer: JSON.parse(row.answerJson) as Answer,
    request: row.request as RequestId,
    grounds: JSON.parse(row.groundsJson) as string[],
    ...(row.byJson === null ? {} : { by: JSON.parse(row.byJson) as Address }),
  };
}

function recordDecisionMade(client: DrizzleDb, decision: Decision, atSeq: number): void {
  const existing = client
    .select({ id: delegateDecisionsTable.id })
    .from(delegateDecisionsTable)
    .where(eq(delegateDecisionsTable.id, decision.id))
    .get();
  if (existing !== undefined) return;
  client
    .insert(delegateDecisionsTable)
    .values({
      id: decision.id,
      seed: `decision:${decision.request}:${decision.kind}`,
      description: decision.description,
      question: decision.question,
      area: decision.area,
      kind: decision.kind,
      answerJson: JSON.stringify(decision.answer),
      request: decision.request,
      groundsJson: JSON.stringify(decision.grounds),
      byJson: decision.by === undefined ? null : JSON.stringify(decision.by),
      madeSeq: atSeq,
      revoked: 0,
      revokedSeq: null,
      revokedByJson: null,
      revokedReason: null,
    })
    .onConflictDoNothing()
    .run();
  client
    .insert(delegateDecisionRevisionsTable)
    .values({
      decisionId: decision.id,
      rev: 1,
      seq: atSeq,
      event: "made",
      byJson: decision.by === undefined ? null : JSON.stringify(decision.by),
      reason: null,
    })
    .onConflictDoNothing()
    .run();
}

function recordDecisionRevoked(
  client: DrizzleDb,
  decisionId: DecisionId,
  atSeq: number,
  by: Address | undefined,
  reason: string | undefined,
): void {
  const existing = client
    .select({ revoked: delegateDecisionsTable.revoked, revokedSeq: delegateDecisionsTable.revokedSeq })
    .from(delegateDecisionsTable)
    .where(eq(delegateDecisionsTable.id, decisionId))
    .get();
  if (existing === undefined) return;
  if (existing.revoked === 0) {
    client
      .update(delegateDecisionsTable)
      .set({
        revoked: 1,
        revokedSeq: atSeq,
        revokedByJson: by === undefined ? null : JSON.stringify(by),
        revokedReason: reason ?? null,
      })
      .where(eq(delegateDecisionsTable.id, decisionId))
      .run();
  }
  const revRow = client
    .select({ maxRev: sql<number>`coalesce(max(${delegateDecisionRevisionsTable.rev}), 0)` })
    .from(delegateDecisionRevisionsTable)
    .where(eq(delegateDecisionRevisionsTable.decisionId, decisionId))
    .get();
  const nextRev = (revRow?.maxRev ?? 0) + 1;
  const alreadyAtSeq = client
    .select({ rev: delegateDecisionRevisionsTable.rev })
    .from(delegateDecisionRevisionsTable)
    .where(
      and(
        eq(delegateDecisionRevisionsTable.decisionId, decisionId),
        eq(delegateDecisionRevisionsTable.seq, atSeq),
        eq(delegateDecisionRevisionsTable.event, "revoked"),
      ),
    )
    .get();
  if (alreadyAtSeq === undefined) {
    client
      .insert(delegateDecisionRevisionsTable)
      .values({
        decisionId,
        rev: nextRev,
        seq: atSeq,
        event: "revoked",
        byJson: by === undefined ? null : JSON.stringify(by),
        reason: reason ?? null,
      })
      .onConflictDoNothing()
      .run();
  }
}

/** How an answer given to a request was found, as `request.resolve` keeps it. */
interface Found {
  readonly how: string;
  readonly area: string;
  readonly source: string;
}

/** What became of an answer handed to its request. */
type Taken =
  /** The request is answered by it. */
  | { readonly status: "answered" }
  /** The request was over before it came. */
  | { readonly status: "over" }
  /** The request's own question refuses it. */
  | { readonly status: "refused"; readonly reason: string };

/** The key of a question: its name and what was asked, without the area. */
export function questionKey(question: string, input: Question): string {
  const { area: _area, ...rest } = input;
  return `${question}|${stableJson(rest)}`;
}

/** What choosing an option is worth for one time only. */
const ONE_TIME: ReadonlySet<OptionFlavor> = new Set(["allow_once", "reject_once"]);

/** Whether an answer holds for this one request only: it picks an option that allows or refuses once. */
export function isOneTime(input: Question, answer: Answer): boolean {
  return pickedOptions(input, answer).some((option) => ONE_TIME.has(option.flavor));
}

function recallFromDb(db: PluginDb, question: string, input: Question, asOf?: number): Decision | undefined {
  const area = input.area;
  if (area === undefined || !db.open) return undefined;
  const key = questionKey(question, input);
  const cond =
    asOf === undefined
      ? and(
          eq(delegateDecisionsTable.kind, "owner"),
          eq(delegateDecisionsTable.area, area),
          eq(delegateDecisionsTable.question, key),
          eq(delegateDecisionsTable.revoked, 0),
        )
      : and(
          eq(delegateDecisionsTable.kind, "owner"),
          eq(delegateDecisionsTable.area, area),
          eq(delegateDecisionsTable.question, key),
          lte(delegateDecisionsTable.madeSeq, asOf),
          or(isNull(delegateDecisionsTable.revokedSeq), gt(delegateDecisionsTable.revokedSeq, asOf)),
        );
  const row = db.client
    .select()
    .from(delegateDecisionsTable)
    .where(cond)
    .orderBy(desc(delegateDecisionsTable.madeSeq))
    .limit(1)
    .get();
  if (row === undefined) return undefined;
  const last = decodeDecision(row);
  return isOneTime(input, last.answer) ? undefined : last;
}

/** A description a person reads in a list, from the title of a question: one line, cut to what a list shows. */
function describe(title: string): EntityDescription {
  const line = title.replace(/\s+/g, " ").trim();
  let short = "";
  if (line.length <= DESCRIPTION_MAX_CHARS) short = line;
  else {
    for (const character of line) {
      if (short.length + character.length > DESCRIPTION_MAX_CHARS - 1) break;
      short += character;
    }
    short = `${short.trimEnd()}…`;
  }
  return EntityDescription.parse(short.length >= DESCRIPTION_MIN_CHARS ? short : "Decision");
}

/** Whether two addresses are the same. */
function same(a: Address | undefined, b: Address | undefined): boolean {
  return a !== undefined && b !== undefined && stableJson(a) === stableJson(b);
}

/** The context the data owners gave, as lines a judge reads under the question. */
function withContext(detail: string | undefined, items: readonly ContextItem[], withheld: number): string | undefined {
  if (items.length === 0 && withheld === 0) return detail;
  const lines = items.map(({ text, project, source }) => {
    const owner = "id" in source.owner ? `${source.owner.kind} ${source.owner.id}` : source.owner.kind;
    const holds = project === undefined ? "" : `holds in ${project}; `;
    return `- ${text} (${holds}${source.note} of ${owner} at ${String(source.seq)})`;
  });
  if (withheld > 0) lines.push(`- ${String(withheld)} more not shown: this reader may not have them.`);
  return [detail, "Context:", ...lines].filter((line) => line !== undefined).join("\n");
}

/** The request types delegate needs the host to declare: it answers, withdraws and waits on them. */
const REQUIRED = [RequestCreated, RequestAnswered, RequestCancelledRecord, RequestExpiredRecord] as const;

/** The delegate plugin. */
export function delegate(opts: DelegateOptions): Plugin {
  const self: Address = { kind: "agent", id: opts.agent };
  // A map, not the object it was given: an area named like a property of every object is not a judge.
  const judges = new Map(Object.entries(opts.judges ?? {}));
  const judgeWait = opts.judgeWaitMs ?? DEFAULT_JUDGE_WAIT_MS;
  for (const [area, judge] of judges) {
    if (same(judge, self)) throw new TypeError(`the judge of "${area}" is the agent delegate answers for: it would be asked its own question`);
  }
  const sources = (opts.context ?? []).map((name) => contextSource(name));
  const bind: CallerBinding = bindingOf(opts.messages);

  return plugin("delegate", (api) => {
    api.db.migrate(DELEGATE_MIGRATIONS);
    api.declare(...DELEGATE_TYPES);

    const delegateRecordRef = actionRef("delegate._record", {
      description: "Internal atomic recorder for delegate handlers.",
      internal: true,
      input: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("forward"), data: RequestForwarded.schema }),
        z.object({ kind: z.literal("handling"), data: HandlingStarted.schema }),
        z.object({ kind: z.literal("decision"), data: DecisionMade.schema }),
        z.object({ kind: z.literal("revoked"), data: DecisionRevoked.schema }),
      ]),
      output: z.object({ ok: z.literal(true) }),
    });
    api.action(
      action(delegateRecordRef, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          if (ctx.caller.kind !== "handler" || !String(ctx.caller.handler).startsWith("delegate/")) {
            throw new DeniedError("delegate._record is reserved for delegate handlers");
          }
          const handlerName = String(ctx.caller.handler);
          ctx.db.transaction((tx) => {
            if (input.kind === "forward") {
              const stored = tx.emit(RequestForwarded, input.data);
              tx.insert(delegateForwardsTable)
                .values({
                  request: input.data.request,
                  invocation: handlerName,
                  toJson: JSON.stringify(input.data.to),
                  seq: Number(stored.seq),
                })
                .onConflictDoNothing()
                .run();
              return;
            }
            if (input.kind === "handling") {
              const stored = tx.emit(HandlingStarted, input.data);
              tx.insert(delegateHandlingsTable)
                .values({ request: input.data.request, seq: Number(stored.seq) })
                .onConflictDoNothing()
                .run();
              return;
            }
            if (input.kind === "decision") {
              const stored = tx.emit(DecisionMade, input.data);
              recordDecisionMade(tx.client, input.data, Number(stored.seq));
              return;
            }
            const stored = tx.emit(DecisionRevoked, input.data);
            recordDecisionRevoked(tx.client, input.data.decision, Number(stored.seq), input.data.by, input.data.reason);
          });
          return { ok: true as const };
        },
      }),
    );

    const journal = (): JournalReader | undefined => api.journal?.();

    const decisionSeeds = (client: DrizzleDb = api.db.client): Array<{ id: string; seed: string }> =>
      client
        .select({ id: delegateDecisionsTable.id, seed: delegateDecisionsTable.seed })
        .from(delegateDecisionsTable)
        .orderBy(asc(delegateDecisionsTable.madeSeq))
        .all();

    const ids = new IdIndex("decision", () => (api.db.open ? decisionSeeds() : []));

    const resolveDecisionId = (text: string): DecisionId => {
      if (api.db.open) {
        const exact = api.db.client
          .select({ id: delegateDecisionsTable.id })
          .from(delegateDecisionsTable)
          .where(eq(delegateDecisionsTable.id, text))
          .get();
        if (exact !== undefined) return exact.id as DecisionId;
      }
      return ids.require(text);
    };

    /** The id a decision of a request gets: one request is decided once by each kind of decider. */
    const decisionIdOf = (request: RequestId, kind: DecisionKind, client?: DrizzleDb): DecisionId =>
      issueId(
        "decision",
        recordId(`decision:${request}:${kind}`),
        api.db.open ? decisionSeeds(client) : [],
      );

    /** The ids of the requests put to the agent, to name one by a short text. */
    const requestIds = new IdIndex("request", () =>
      (journal()?.find({ type: RequestCreated.name }) ?? [])
        .map((row) => ({ created: RequestCreated.schema.parse(row.data), seed: String(row.id) }))
        .filter(({ created }) => same(created.to, self))
        .map(({ created, seed }) => ({ id: created.id, seed })),
    );

    /** The request with this id as it was created, and the record that created it. */
    const createdOf = (id: string): { created: Created; row: StoredRecord } | undefined => {
      const row = journal()?.find({ type: RequestCreated.name, field: "id", equals: id }).at(0);
      return row === undefined ? undefined : { created: RequestCreated.schema.parse(row.data), row };
    };
    /** The request a text names among those put to the agent: its id, or a unique start or end of it. */
    const requestNamed = (text: string): { created: Created; row: StoredRecord } => {
      const found = createdOf(text) ?? createdOf(requestIds.require(text));
      if (found === undefined) throw new UnknownId(text, "request");
      return found;
    };
    /** The records about one request, in the order they were written. */
    const recordsAbout = (id: string, types: readonly { readonly name: string }[]): StoredRecord[] =>
      types
        .flatMap((type) => journal()?.find({ type: type.name as StoredRecord["type"], field: "id", equals: id }) ?? [])
        .sort((a, b) => a.seq - b.seq);
    /** Where a request stands as of a position: the records about it written up to then. */
    const stateAt = (id: string, at: Seq): RequestState | undefined =>
      foldRequests(recordsAbout(id, REQUEST_TYPES).filter((row) => row.seq <= at), bind).get(id as RequestId);

    /** The child request ids delegate passed on for a request. */
    const passedOnIds = (request: RequestId): RequestId[] => {
      if (!api.db.open) return [];
      const rows = api.db.client
        .select({ forwardRequest: delegateForwardedRequestsTable.forwardRequest })
        .from(delegateForwardedRequestsTable)
        .where(eq(delegateForwardedRequestsTable.originalRequest, request))
        .all();
      return rows.map((row) => row.forwardRequest as RequestId);
    };
    const withdraw = async (ctx: HandlerContext, request: RequestId) => {
      await ctx.outcome(requestCancel, { id: request, reason: "the request it was passed on for is over", by: self });
    };

    /** The decision of a request, written once, as the request is answered. */
    const decided = (
      created: Created,
      kind: DecisionKind,
      answer: Answer,
      grounds: readonly string[],
      by: Address | undefined,
      client?: DrizzleDb,
    ): Decision | undefined => {
      const area = created.input.area;
      if (area === undefined) return undefined;
      return {
        id: decisionIdOf(created.id, kind, client),
        description: describe(created.input.title),
        question: questionKey(created.question, created.input),
        area,
        kind,
        answer,
        request: created.id,
        grounds: [...grounds],
        ...(by === undefined ? {} : { by }),
      };
    };

    /** Ask the data owners for the context a judge needs, as the journal stood when the request was made. */
    const contextFor = async (ctx: HandlerContext, created: Created, judge: Address, at: Seq) => {
      const asked: ContextRequest = {
        memory: opts.agent,
        query: created.input.title.slice(0, 500),
        purpose: `judge a request${created.input.area === undefined ? "" : ` about ${created.input.area}`} put to ${opts.agent} for the owner`,
        for: judge,
        at,
      };
      const items: ContextItem[] = [];
      let withheld = 0;
      for (const source of sources) {
        const outcome = await ctx.outcome(source, asked);
        if (outcome.status !== "completed") continue;
        const answer = ContextAnswer.safeParse(outcome.value);
        if (!answer.success) continue;
        items.push(...answer.data.items);
        withheld += answer.data.withheldCount ?? answer.data.withheld?.length ?? 0;
      }
      return { items, withheld };
    };

    type ForwardTerminalEvent =
      | { readonly type: typeof RequestAnswered.name; readonly data: z.output<typeof RequestAnswered.schema> }
      | { readonly type: typeof RequestCancelledRecord.name; readonly data: z.output<typeof RequestCancelledRecord.schema> }
      | { readonly type: typeof RequestExpiredRecord.name; readonly data: z.output<typeof RequestExpiredRecord.schema> };

    const terminalForwardRecord = (requestId: RequestId): { readonly event: ForwardTerminalEvent; readonly record: StoredRecord } | undefined => {
      const hit = recordsAbout(requestId, [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord]).at(0);
      if (hit === undefined) return undefined;
      if (hit.type === RequestAnswered.name) {
        return { event: { type: RequestAnswered.name, data: RequestAnswered.schema.parse(hit.data) }, record: hit };
      }
      if (hit.type === RequestCancelledRecord.name) {
        return { event: { type: RequestCancelledRecord.name, data: RequestCancelledRecord.schema.parse(hit.data) }, record: hit };
      }
      return { event: { type: RequestExpiredRecord.name, data: RequestExpiredRecord.schema.parse(hit.data) }, record: hit };
    };

    const settlingForwards = new Set<string>();
    const settleForward = async (event: ForwardTerminalEvent, ctx: HandlerContext, at: StoredRecord): Promise<void> => {
      if (!api.db.open || settlingForwards.has(event.data.id)) return;
      const pending = api.db.client
        .select()
        .from(delegatePendingForwardsTable)
        .where(eq(delegatePendingForwardsTable.forwardRequestId, event.data.id))
        .get();
      if (pending === undefined) return;
      settlingForwards.add(event.data.id);
      try {
        const original = createdOf(pending.originalRequestId as RequestId);
        if (original !== undefined) {
          const created = original.created;

          if (pending.stage === "judge") {
            const area = pending.area ?? created.input.area;
            const judge = pending.judgeJson === null ? undefined : (JSON.parse(pending.judgeJson) as Address);
            let done = false;
            if (event.type === RequestAnswered.name && area !== undefined && judge !== undefined) {
              const answered = event.data as z.output<typeof RequestAnswered.schema>;
              const judged = { id: answered.id, answer: answered.answer };
              const taken = await take(ctx, created, judged.answer, { how: "judged", area, source: judged.id });
              if (taken.status === "over") done = true;
              else if (taken.status === "answered") {
                const decision = judge.kind === "owner"
                  ? decided(created, "owner", judged.answer, ownerGrounds(judged.id), judge)
                  : judgeDecision(created, judged, judge);
                if (decision !== undefined) await ctx.call(delegateRecordRef, { kind: "decision", data: decision });
                done = true;
              }
            } else if (stateAt(created.id, at.seq)?.status !== "open") {
              done = true;
            }
            if (!done) {
              await openForward(ctx, created, { kind: "owner" }, created.input, { stage: "owner", round: 1 });
            }
          } else {
            // stage === "owner"
            if (event.type !== RequestAnswered.name) {
              if (stateAt(created.id, at.seq)?.status === "open") {
                await ctx.outcome(requestCancel, { id: created.id, reason: "the owner cancelled the forward", by: self });
              }
            } else {
              const answered = event.data as z.output<typeof RequestAnswered.schema>;
              const taken = await take(ctx, created, answered.answer);
              if (taken.status === "refused") {
                if (pending.round < MAX_OWNER_ROUNDS) {
                  const why = `Your answer was not accepted: ${taken.reason}`;
                  const asking = { ...created.input, detail: [created.input.detail, why].filter((line) => line !== undefined).join("\n") } as Question;
                  await openForward(ctx, created, { kind: "owner" }, asking, { stage: "owner", round: pending.round + 1 });
                } else {
                  await ctx.outcome(requestCancel, { id: created.id, reason: "the answers of the owner did not fit the question", by: self });
                }
              } else if (taken.status === "answered") {
                const decision = decided(created, "owner", answered.answer, ownerGrounds(answered.id), { kind: "owner" });
                if (decision !== undefined) await ctx.call(delegateRecordRef, { kind: "decision", data: decision });
              }
            }
          }
        }
        api.db.client
          .delete(delegatePendingForwardsTable)
          .where(eq(delegatePendingForwardsTable.forwardRequestId, event.data.id))
          .run();
      } finally {
        settlingForwards.delete(event.data.id);
      }
    };

    /** Open a non-blocking forwarded request and persist its continuation state. */
    const openForward = async (
      ctx: HandlerContext,
      created: Created,
      to: Address,
      input: Question,
      meta: { readonly stage: "judge" | "owner"; readonly area?: string; readonly judge?: Address; readonly round: number },
      deadline?: number,
    ): Promise<void> => {
      await ctx.call(delegateRecordRef, { kind: "forward", data: { request: created.id, to } });
      const asked = await ctx.outcome(requestAsk, {
        to,
        question: created.question,
        input,
        from: self,
        ...(to.kind === "owner" ? { answerPolicy: "owner-only" as const } : {}),
        ...(deadline === undefined ? {} : { deadline: timestamp(deadline) }),
      });
      if (asked.status !== "completed") return;
      api.db.transaction((tx) => {
        tx.insert(delegateForwardedRequestsTable)
          .values({ originalRequest: created.id, forwardRequest: asked.value.id })
          .onConflictDoNothing()
          .run();
        tx.insert(delegatePendingForwardsTable)
          .values({
            forwardRequestId: asked.value.id,
            originalRequestId: created.id,
            stage: meta.stage,
            area: meta.area ?? null,
            judgeJson: meta.judge === undefined ? null : JSON.stringify(meta.judge),
            round: meta.round,
          })
          .onConflictDoNothing()
          .run();
      });
      // If the original request already ended while the forward was being created, withdraw the forward now.
      if (endOf(created.id) !== undefined) {
        await withdraw(ctx, asked.value.id);
      }
      // If the forwarded request was answered/cancelled/expired synchronously before the pending row was persisted, settle it now.
      const already = terminalForwardRecord(asked.value.id);
      if (already !== undefined) {
        await settleForward(already.event, ctx, already.record);
      }
    };

    /**
     * Hand an answer to its request. The question of the request may refuse it (a form held to more
     * than its schema says), and then the request stays open and the answer is not taken.
     */
    const take = async (ctx: HandlerContext, created: Created, answer: Answer, found?: Found): Promise<Taken> => {
      const outcome = await ctx.outcome(requestResolve, { id: created.id, answer, ...(found === undefined ? {} : { info: found }) });
      if (outcome.status === "completed") return outcome.value.answered ? { status: "answered" } : { status: "over" };
      return outcome.status === "failed" ? { status: "refused", reason: outcome.error } : { status: "over" };
    };

    /** Where the record that ended a request is. */
    const endOf = (request: RequestId): Seq | undefined => recordsAbout(request, [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord]).at(0)?.seq;

    const ownerGrounds = (id: RequestId): string[] => {
      const request = createdOf(id);
      return request === undefined ? [] : [String(request.row.id)];
    };

    const judgeDecision = (created: Created, judged: { id: RequestId; answer: Answer }, judge: Address) => {
      const birth = createdOf(judged.id);
      if (birth === undefined) return undefined;
      const row = journal()?.query({ types: [RequestAnswered.name], filter: { id: judged.id }, from: birth.row.seq }, 1)[0];
      if (row === undefined) return undefined;
      const receipt = RequestAnswered.schema.parse(row.data);
      if (stableJson(receipt.answer) !== stableJson(judged.answer)) return undefined;
      const grounds = [String(row.id)];
      if (receipt.how === undefined && receipt.by?.kind === "owner" && operatorAnswered(row, bind)) {
        return decided(created, "owner", judged.answer, grounds, { kind: "owner" });
      }
      const author = bind(row.actor);
      return decided(created, "judge", judged.answer, grounds, author !== undefined && same(author, judge) ? judge : undefined);
    };

    // A request put to the agent: recalled immediately, or forwarded non-blockingly to judge / owner.
    api.on(
      RequestCreated,
      { id: "delegate-answer", filter: { "to.kind": "agent", "to.id": opts.agent }, concurrency: { by: data => data.id }, requires: REQUIRED },
      async (created, ctx, at) => {
        await ctx.call(delegateRecordRef, { kind: "handling", data: { request: created.id } });
        const recalled = recallFromDb(api.db, created.question, created.input, Number(at.seq));
        if (recalled !== undefined) {
          const taken = await take(ctx, created, recalled.answer, { how: "recalled", area: recalled.area, source: recalled.id });
          if (taken.status !== "refused") return;
        }
        const area = created.input.area;
        const judge = area === undefined ? undefined : judges.get(area);
        if (area !== undefined && judge !== undefined) {
          const context = await contextFor(ctx, created, judge, at.seq);
          const input = { ...created.input, detail: withContext(created.input.detail, context.items, context.withheld) } as Question;
          const deadline = ctx.now() + judgeWait;
          await openForward(ctx, created, judge, input, { stage: "judge", area, judge, round: 0 }, deadline);
          return;
        }
        await openForward(ctx, created, { kind: "owner" }, created.input, { stage: "owner", round: 1 });
      },
    );

    // Reactive state machine advancing judge -> owner -> multi-round owner confirmation.
    api.on(
      [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord],
      { id: "delegate-forward-resolved", concurrency: Infinity, requires: REQUIRED },
      async (event, ctx, at) => {
        await settleForward(event as ForwardTerminalEvent, ctx, at);
      },
    );

    // A request put to the agent that is over takes with it what was passed on for it and still waits.
    const closePassedOn = async (ended: { id: RequestId }, ctx: HandlerContext, at: StoredRecord) => {
      const found = createdOf(ended.id);
      if (found === undefined || !same(found.created.to, self)) return;
      for (const passedId of passedOnIds(found.created.id)) {
        if (stateAt(passedId, at.seq)?.status === "open") await withdraw(ctx, passedId);
      }
    };
    api.on(RequestAnswered, { id: "delegate-close-answered", requires: REQUIRED }, closePassedOn);
    api.on(RequestCancelledRecord, { id: "delegate-close-cancelled", requires: REQUIRED }, closePassedOn);
    api.on(RequestExpiredRecord, { id: "delegate-close-expired", requires: REQUIRED }, closePassedOn);

    // A decision of the agent answers the request it decided. When the request does not take it,
    // because it ended otherwise first or its question refuses the answer, the decision is revoked.
    api.on(DecisionMade, { id: "delegate-decided", filter: { kind: "agent" }, requires: REQUIRED }, async (decision, ctx) => {
      const outcome = await ctx.outcome(requestResolve, { id: decision.request, answer: decision.answer, info: { how: "decided", area: decision.area, source: decision.id } });
      if (outcome.status === "completed" && outcome.value.answered) return;
      const reason = outcome.status === "failed" ? outcome.error : "the request did not take the answer";
      await ctx.call(delegateRecordRef, { kind: "revoked", data: { decision: decision.id, reason } });
    });

    api.action(
      action(delegateDecide, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          const { created } = requestNamed(input.request);
          if (!same(created.to, self)) throw new DeniedError(`the request "${created.id}" is not put to ${opts.agent}`);
          if (created.input.area !== input.area) {
            throw new DeniedError(`the request "${created.id}" is about the area "${created.input.area ?? "(none)"}", not "${input.area}"`);
          }
          const mismatch = answerMismatch(created.input, input.answer);
          if (mismatch !== undefined) throw new ValidationError(`the answer is not one the question of "${created.id}" takes: ${mismatch}`);

          return ctx.db.transaction((tx) => {
            const priorRow = tx
              .select()
              .from(delegateDecisionsTable)
              .where(and(eq(delegateDecisionsTable.request, created.id), eq(delegateDecisionsTable.kind, "agent")))
              .get();
            if (priorRow !== undefined) {
              if (priorRow.revoked !== 0) {
                throw new DeniedError(`the decision of the request "${created.id}" was revoked: the request did not take it`);
              }
              const priorAnswer = JSON.parse(priorRow.answerJson) as Answer;
              if (stableJson(priorAnswer) !== stableJson(input.answer)) {
                throw new DeniedError(`the request "${created.id}" is already decided otherwise`);
              }
              return { decision: priorRow.id as DecisionId };
            }
            const state = journal() === undefined ? undefined : stateAt(created.id, journal()!.last());
            if (state?.status !== "open") throw new DeniedError(`the request "${created.id}" is ${state?.status ?? "unknown"}`);
            const decision = decided(created, "agent", input.answer, input.grounds, bind(ctx.caller), tx.client);
            if (decision === undefined) throw new DeniedError(`the request "${created.id}" names no area to decide in`);
            const stored = tx.emit(DecisionMade, decision);
            recordDecisionMade(tx.client, decision, Number(stored.seq));
            return { decision: decision.id };
          });
        },
      }),
    );

    api.action(
      action(delegateRecall, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const found = recallFromDb(api.db, input.question, input.input, input.asOf);
          return found === undefined ? { found: false as const } : { found: true as const, answer: found.answer, area: found.area, decision: found.id };
        },
      }),
    );

    api.action(
      action(delegateRevoke, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          const by = bind(ctx.caller);
          if (by?.kind !== "owner") throw new DeniedError("only the owner may revoke a decision");
          const id = resolveDecisionId(input.decision);
          return ctx.db.transaction((tx) => {
            const stored = tx.emit(DecisionRevoked, { decision: id, by, ...(input.reason === undefined ? {} : { reason: input.reason }) });
            recordDecisionRevoked(tx.client, id, Number(stored.seq), by, input.reason);
            return { decision: id };
          });
        },
      }),
    );

    const DECISION_LIST_CURSOR_KEY = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);

    api.action(
      action(delegateDecisionList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          if (input.id !== undefined && input.cursor !== undefined) {
            throw new ValidationError("id and cursor cannot be combined");
          }
          if (input.id !== undefined) {
            if (!api.db.open) throw new UnknownId(input.id, "decision");
            const resolvedId = resolveDecisionId(input.id);
            const row = api.db.client
              .select()
              .from(delegateDecisionsTable)
              .where(eq(delegateDecisionsTable.id, resolvedId))
              .get();
            if (row === undefined) throw new UnknownId(input.id, "decision");
            return {
              items: [
                {
                  id: row.id as DecisionId,
                  description: row.description as EntityDescription,
                  area: row.area,
                  kind: row.kind as DecisionKind,
                  request: row.request as RequestId,
                  ...(row.revoked !== 0 ? { revoked: true as const } : {}),
                  question: row.question,
                  answer: JSON.parse(row.answerJson) as Answer,
                  grounds: JSON.parse(row.groundsJson) as string[],
                  ...(row.byJson === null ? {} : { by: JSON.parse(row.byJson) as Address }),
                  madeSeq: row.madeSeq,
                  ...(row.revokedSeq === null ? {} : { revokedSeq: row.revokedSeq }),
                  ...(row.revokedByJson === null ? {} : { revokedBy: JSON.parse(row.revokedByJson) as Address }),
                  ...(row.revokedReason === null ? {} : { revokedReason: row.revokedReason }),
                },
              ],
            };
          }
          if (!api.db.open) return { items: [] };
          const pageLimit = input.limit ?? 20;
          const includeRevoked = input.includeRevoked ?? false;
          const filterHash = hashCursorFilter({
            area: input.area ?? null,
            kind: input.kind ?? null,
            includeRevoked,
          });
          const beforeCursor =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: "delegate.decision.list",
                  filterHash,
                  keySchema: DECISION_LIST_CURSOR_KEY,
                }).key;
          const conditions = [];
          if (input.area !== undefined) conditions.push(eq(delegateDecisionsTable.area, input.area));
          if (input.kind !== undefined) conditions.push(eq(delegateDecisionsTable.kind, input.kind));
          if (!includeRevoked) conditions.push(eq(delegateDecisionsTable.revoked, 0));
          if (beforeCursor !== undefined) {
            conditions.push(
              or(
                lt(delegateDecisionsTable.madeSeq, beforeCursor[0]),
                and(eq(delegateDecisionsTable.madeSeq, beforeCursor[0]), lt(delegateDecisionsTable.id, beforeCursor[1])),
              )!,
            );
          }
          const query = api.db.client.select().from(delegateDecisionsTable);
          const rows = (
            conditions.length === 0
              ? query
              : query.where(conditions.length === 1 ? conditions[0]! : and(...conditions))
          )
            .orderBy(desc(delegateDecisionsTable.madeSeq), desc(delegateDecisionsTable.id))
            .limit(pageLimit + 1)
            .all();
          const hasMore = rows.length > pageLimit;
          const page = rows.slice(0, pageLimit);
          const last = page.at(-1);
          return {
            items: page.map((row) => ({
              id: row.id as DecisionId,
              description: row.description as EntityDescription,
              area: row.area,
              kind: row.kind as DecisionKind,
              request: row.request as RequestId,
              ...(row.revoked !== 0 ? { revoked: true as const } : {}),
            })),
            ...(hasMore && last !== undefined
              ? {
                  nextCursor: encodeCursor({
                    a: "delegate.decision.list",
                    f: filterHash,
                    k: [last.madeSeq, last.id],
                  }),
                  hasMore: true as const,
                }
              : {}),
          };
        },
      }),
    );

    const surfaces = createDelegateSurfaces({ db: api.db });
    api.offer(SURFACE_SOURCE, surfaces.source);
    api.offer(GLANCE_SLICE, surfaces.slice);
    api.offer(UI_MODULE, surfaces.uiModule);

    api.summarize(() => {
      if (!api.db.open) return { decisions: 0, revoked: 0 };
      const rows = api.db.client
        .select({ revoked: delegateDecisionsTable.revoked, total: sql<number>`count(*)` })
        .from(delegateDecisionsTable)
        .groupBy(delegateDecisionsTable.revoked)
        .all();
      let decisions = 0;
      let revoked = 0;
      for (const row of rows) {
        if (row.revoked === 0) decisions = row.total;
        else revoked = row.total;
      }
      return { decisions, revoked };
    });
  }, { summary: "Delegated request decisions, policy recall, and revocations", skill: "niwa-memory" });
}
