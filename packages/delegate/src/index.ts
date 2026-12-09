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

import { and, asc, desc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import {
  DeniedError,
  EntityDescription,
  IdIndex,
  UnknownId,
  ValidationError,
  action,
  answerMismatch,
  issueId,
  pickedOptions,
  recordId,
  stableJson,
  timestamp,
} from "@niwa-labs/core";
import type { Address, Answer, JournalReader, OptionFlavor, Question, Seq, Step, StoredRecord } from "@niwa-labs/core";
import { bindingOf, plugin } from "@niwa-labs/plugin";
import type { CallerBinding, DrizzleDb, MessagesOptions, Plugin, PluginDb, PluginMigration } from "@niwa-labs/plugin";
import {
  REQUEST_TYPES,
  RequestAnswered,
  RequestCancelled,
  RequestCancelledRecord,
  RequestCreated,
  RequestExpired,
  RequestExpiredRecord,
  RequestId,
  fold as foldRequests,
  operatorAnswered,
  requestAsk,
  requestCancel,
  requestResolve,
} from "@niwa-labs/requests/records";
import type { RequestState } from "@niwa-labs/requests/records";
import type { z } from "zod";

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

/** Drizzle table indexing forwarded requests by original request and handler invocation. */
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

function applyCommittedRecord(db: PluginDb, row: StoredRecord): void {
  if (!db.open) return;
  const atSeq = Number(row.seq);
  db.transaction((tx) => {
    if (row.type === DecisionMade.name) {
      const parsed = DecisionMade.schema.safeParse(row.data);
      if (parsed.success) recordDecisionMade(tx.client, parsed.data, atSeq);
      return;
    }
    if (row.type === DecisionRevoked.name) {
      const parsed = DecisionRevoked.schema.safeParse(row.data);
      if (parsed.success) recordDecisionRevoked(tx.client, parsed.data.decision, atSeq, parsed.data.by, parsed.data.reason);
      return;
    }
    if (row.type === HandlingStarted.name) {
      const parsed = HandlingStarted.schema.safeParse(row.data);
      if (parsed.success) {
        tx.insert(delegateHandlingsTable).values({ request: parsed.data.request, seq: atSeq }).onConflictDoNothing().run();
      }
      return;
    }
    if (row.type === RequestForwarded.name && row.actor.kind === "handler") {
      const parsed = RequestForwarded.schema.safeParse(row.data);
      if (parsed.success) {
        tx.insert(delegateForwardsTable)
          .values({
            request: parsed.data.request,
            invocation: String(row.actor.invocation),
            toJson: JSON.stringify(parsed.data.to),
            seq: atSeq,
          })
          .onConflictDoNothing()
          .run();
      }
    }
  });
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

/** The decisions in the order they were made, each with whether it was revoked. */
function decisionsOf(rows: readonly StoredRecord[]): Array<{ decision: Decision; revoked: boolean }> {
  const revoked = new Set(rows.filter((row) => row.type === DecisionRevoked.name).map((row) => DecisionRevoked.schema.parse(row.data).decision));
  return rows
    .filter((row) => row.type === DecisionMade.name)
    .map((row) => {
      const decision = DecisionMade.schema.parse(row.data);
      return { decision, revoked: revoked.has(decision.id) };
    });
}

/** What choosing an option is worth for one time only. */
const ONE_TIME: ReadonlySet<OptionFlavor> = new Set(["allow_once", "reject_once"]);

/** Whether an answer holds for this one request only: it picks an option that allows or refuses once. */
export function isOneTime(input: Question, answer: Answer): boolean {
  return pickedOptions(input, answer).some((option) => ONE_TIME.has(option.flavor));
}

/**
 * The owner's decision that answers a question, when one stands: the last one made for the same key
 * in the same area and not revoked. A question without an area names no decision, and neither does
 * a decision that was good for one time only: the next request is put to the owner again.
 */
export function recallOf(rows: readonly StoredRecord[], question: string, input: Question): Decision | undefined {
  const area = input.area;
  if (area === undefined) return undefined;
  const key = questionKey(question, input);
  const last = decisionsOf(rows)
    .filter((one) => !one.revoked && one.decision.kind === "owner" && one.decision.question === key && one.decision.area === area)
    .at(-1)?.decision;
  return last === undefined || isOneTime(input, last.answer) ? undefined : last;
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

    const delegateTypeNames = new Set<string>(DELEGATE_TYPES.map((type) => type.name));
    api.onCommit((records) => {
      for (const row of records) {
        if (delegateTypeNames.has(row.type)) applyCommittedRecord(api.db, row);
      }
    });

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

    /** The invocations of delegate-answer that passed a request on. */
    const forwardersOf = (request: RequestId): ReadonlySet<string> => {
      if (!api.db.open) return new Set();
      const rows = api.db.client
        .select({ invocation: delegateForwardsTable.invocation })
        .from(delegateForwardsTable)
        .where(eq(delegateForwardsTable.request, request))
        .all();
      return new Set(rows.map((row) => row.invocation));
    };
    const askedBy = (row: StoredRecord, invocations: ReadonlySet<string>): boolean => row.actor.kind === "handler" && invocations.has(String(row.actor.invocation));
    /** The requests delegate passed on for a request, as of a position. */
    const passedOn = (request: RequestId, created: Seq, at: Seq): Created[] => {
      const invocations = forwardersOf(request);
      if (invocations.size === 0) return [];
      return (journal()?.query({ types: [RequestCreated.name], filter: { "from.kind": "agent", "from.id": opts.agent }, from: created }) ?? [])
        .filter((row) => row.seq <= at && askedBy(row, invocations))
        .map((row) => RequestCreated.schema.parse(row.data));
    };
    const withdraw = async (step: Step, request: RequestId) => {
      await step.outcome(requestCancel, { id: request, reason: "the request it was passed on for is over", by: self });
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
    const contextFor = async (step: Step, created: Created, judge: Address, at: Seq) => {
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
        const outcome = await step.outcome(source, asked);
        if (outcome.status !== "completed") continue;
        const answer = ContextAnswer.safeParse(outcome.value);
        if (!answer.success) continue;
        items.push(...answer.data.items);
        withheld += answer.data.withheld.length;
      }
      return { items, withheld };
    };

    /** Pass a request on to an address, and give back what it answers. Undefined when it ended unanswered. */
    const passOn = async (step: Step, created: Created, to: Address, input: Question, key: string, deadline?: number) => {
      await step.emit(RequestForwarded, { request: created.id, to }, { key });
      try {
        const asked = await step(requestAsk, {
          to, question: created.question, input, from: self,
          ...(to.kind === "owner" ? { answerPolicy: "owner-only" as const } : {}),
          ...(deadline === undefined ? {} : { deadline: timestamp(deadline) }),
        });
        return "answer" in asked ? asked : undefined;
      } catch (error) {
        if (error instanceof RequestCancelled || error instanceof RequestExpired) return { ended: error.request };
        throw error;
      }
    };

    /**
     * Hand an answer to its request. The question of the request may refuse it (a form held to more
     * than its schema says), and then the request stays open and the answer is not taken.
     */
    const take = async (step: Step, created: Created, answer: Answer, found?: Found): Promise<Taken> => {
      const outcome = await step.outcome(requestResolve, { id: created.id, answer, ...(found === undefined ? {} : { info: found }) });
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

    // A request put to the agent: recalled, judged, or forwarded to the owner. Each waits for its own
    // answer, side by side with the others.
    api.on(
      RequestCreated,
      { id: "delegate-answer", filter: { "to.kind": "agent", "to.id": opts.agent }, concurrency: { by: data => data.id }, requires: REQUIRED },
      async (created, step, at) => {
        await step.emit(HandlingStarted, { request: created.id }, { key: "claim" });
        const recalled = recallFromDb(api.db, created.question, created.input, Number(at.seq));
        if (recalled !== undefined) {
          const taken = await take(step, created, recalled.answer, { how: "recalled", area: recalled.area, source: recalled.id });
          if (taken.status !== "refused") return;
        }
        const area = created.input.area;
        const judge = area === undefined ? undefined : judges.get(area);
        if (area !== undefined && judge !== undefined) {
          const context = await contextFor(step, created, judge, at.seq);
          const input = { ...created.input, detail: withContext(created.input.detail, context.items, context.withheld) } as Question;
          const deadline = (await step.now({ key: "judge-asked" })) + judgeWait;
          const judged = await passOn(step, created, judge, input, "judge", deadline);
          if (judged !== undefined && "answer" in judged) {
            const taken = await take(step, created, judged.answer, { how: "judged", area, source: judged.id });
            if (taken.status === "over") return;
            if (taken.status === "answered") {
              const decision = judge.kind === "owner"
                ? decided(created, "owner", judged.answer, ownerGrounds(judged.id), judge)
                : judgeDecision(created, judged, judge);
              if (decision !== undefined) await step.emit(DecisionMade, decision, { key: "decided" });
              return;
            }
          } else {
            const ended = judged === undefined ? undefined : endOf(judged.ended);
            if (ended !== undefined && stateAt(created.id, ended)?.status !== "open") return;
          }
        }
        let asking: Question = created.input;
        for (let round = 1; round <= MAX_OWNER_ROUNDS; round++) {
          const forwarded = await passOn(step, created, { kind: "owner" }, asking, round === 1 ? "owner" : `owner-${String(round)}`);
          if (forwarded === undefined) return;
          if (!("answer" in forwarded)) {
            const ended = endOf(forwarded.ended);
            if (ended !== undefined && stateAt(created.id, ended)?.status === "open") {
              await step.outcome(requestCancel, { id: created.id, reason: "the owner cancelled the forward", by: self });
            }
            return;
          }
          const taken = await take(step, created, forwarded.answer);
          if (taken.status === "refused") {
            const why = `Your answer was not accepted: ${taken.reason}`;
            asking = { ...created.input, detail: [created.input.detail, why].filter((line) => line !== undefined).join("\n") } as Question;
            continue;
          }
          const decision = decided(created, "owner", forwarded.answer, ownerGrounds(forwarded.id), { kind: "owner" });
          if (decision !== undefined) await step.emit(DecisionMade, decision, { key: "decided" });
          return;
        }
        await step.outcome(requestCancel, { id: created.id, reason: "the answers of the owner did not fit the question", by: self });
      },
    );

    // A request put to the agent that is over takes with it what was passed on for it and still waits.
    const closePassedOn = async (ended: { id: RequestId }, step: Step, at: StoredRecord) => {
      const found = createdOf(ended.id);
      if (found === undefined || !same(found.created.to, self)) return;
      for (const passed of passedOn(found.created.id, found.row.seq, at.seq)) {
        if (stateAt(passed.id, at.seq)?.status === "open") await withdraw(step, passed.id);
      }
    };
    api.on(RequestAnswered, { id: "delegate-close-answered", requires: REQUIRED }, closePassedOn);
    api.on(RequestCancelledRecord, { id: "delegate-close-cancelled", requires: REQUIRED }, closePassedOn);
    api.on(RequestExpiredRecord, { id: "delegate-close-expired", requires: REQUIRED }, closePassedOn);

    // What was passed on after its request was already over is withdrawn as soon as it is created.
    api.on(
      RequestCreated,
      { id: "delegate-close-late", filter: { "from.kind": "agent", "from.id": opts.agent }, requires: REQUIRED },
      async (passed, step, at) => {
        const cause = at.cause === null ? undefined : journal()?.get(at.cause);
        if (cause?.type !== RequestCreated.name) return;
        const original = RequestCreated.schema.parse(cause.data);
        if (!same(original.to, self) || !askedBy(at, forwardersOf(original.id))) return;
        if (stateAt(original.id, at.seq)?.status !== "open") await withdraw(step, passed.id);
      },
    );

    // A decision of the agent answers the request it decided. When the request does not take it,
    // because it ended otherwise first or its question refuses the answer, the decision is revoked.
    api.on(DecisionMade, { id: "delegate-decided", filter: { kind: "agent" }, requires: REQUIRED }, async (decision, step) => {
      const outcome = await step.outcome(requestResolve, { id: decision.request, answer: decision.answer, info: { how: "decided", area: decision.area, source: decision.id } });
      if (outcome.status === "completed" && outcome.value.answered) return;
      const reason = outcome.status === "failed" ? outcome.error : "the request did not take the answer";
      await step.emit(DecisionRevoked, { decision: decision.id, reason }, { key: "revoked" });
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

    api.action(
      action(delegateDecisionList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          if (!api.db.open) return { items: [] };
          const conditions = [];
          if (input.area !== undefined) conditions.push(eq(delegateDecisionsTable.area, input.area));
          if (input.kind !== undefined) conditions.push(eq(delegateDecisionsTable.kind, input.kind));
          const rows =
            conditions.length === 0
              ? api.db.client.select().from(delegateDecisionsTable).orderBy(asc(delegateDecisionsTable.madeSeq)).all()
              : api.db.client
                  .select()
                  .from(delegateDecisionsTable)
                  .where(conditions.length === 1 ? conditions[0]! : and(...conditions))
                  .orderBy(asc(delegateDecisionsTable.madeSeq))
                  .all();
          return {
            items: rows.map((row) => ({
              id: row.id as DecisionId,
              description: row.description as EntityDescription,
              area: row.area,
              kind: row.kind as DecisionKind,
              request: row.request as RequestId,
              revoked: row.revoked !== 0,
            })),
          };
        },
      }),
    );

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
  });
}
