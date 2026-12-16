/**
 * The evidence module: attestations and what they cover.
 *
 * `evidence.attest` writes one attestation, with the caller as its author: the transport binds who
 * called (`bind`, by default a client speaks as itself and the owner as the owner), and a caller that
 * stands for nobody (the host, a handler with no address) cannot attest. `evidence.covers` answers
 * whether a requirement is covered, from the attestations alone, and why not when it is not.
 *
 * Coverage is exact: a merge result covers the pair of commits it ran on and no other, so a target
 * branch that moved makes it stale; an ordinary pipeline of the head is not a merge result; a verdict
 * covers the commit it was given on, and not when every passing one is by an author the requirement
 * excludes (the author of the patch, for one) or a later one failed.
 *
 * An attestation counts only when the caller the host recorded for it is the author it names, so a
 * principal allowed to write the record type cannot put another's name on it. Reads take the journal by
 * subject, and a list is paged.
 */

import { and, asc, desc, eq, gt, inArray, lt, or } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import {
  CatchableError,
  ValidationError,
  action,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  seq,
  stableJson,
} from "@niwa-labs/niwa/core";
import type { Address, Caller, JournalReader, StoredRecord } from "@niwa-labs/niwa/core";
import { bindingOf, plugin } from "@niwa-labs/niwa/plugin";
import type { CallerBinding, DrizzleDb, Plugin, PluginDb, PluginMigration } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";

import { Attested, EVIDENCE_TYPES, evidenceAttest, evidenceCovers, evidenceList } from "./records.ts";
import type { Attestation, Claim, ListedAttestation, Requirement, Uncovered } from "./records.ts";
import { createEvidenceSurface } from "./surface.ts";

export * from "./records.ts";

/** Drizzle table storing verified attestations indexed by subject and journal sequence. */
export const evidenceAttestations = sqliteTable(
  "evidence_attestations",
  {
    id: text("id").primaryKey(),
    seq: integer("seq").notNull(),
    subject: text("subject").notNull(),
    claimJson: text("claim_json").notNull(),
    authorJson: text("author_json").notNull(),
    actorJson: text("actor_json").notNull(),
    at: integer("at").notNull(),
  },
  (table) => [
    index("evidence_attestations_subject_seq_idx").on(table.subject, table.seq),
    index("evidence_attestations_seq_idx").on(table.seq),
  ],
);

const EVIDENCE_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_evidence_attestations",
    sql: `
CREATE TABLE IF NOT EXISTS evidence_attestations (
  id          TEXT    PRIMARY KEY,
  seq         INTEGER NOT NULL,
  subject     TEXT    NOT NULL,
  claim_json  TEXT    NOT NULL,
  author_json TEXT    NOT NULL,
  actor_json  TEXT    NOT NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS evidence_attestations_subject_seq_idx
  ON evidence_attestations (subject, seq);
CREATE INDEX IF NOT EXISTS evidence_attestations_seq_idx
  ON evidence_attestations (seq);
`,
  },
];

/** Why an attestation was not written, or a read was not answered. */
export type EvidenceRefusalCode = "no-author" | "journal-unavailable";

/** A refusal of the evidence module: the caller's to catch. */
export class EvidenceRefusal extends CatchableError {
  override name = "EvidenceRefusal";
  override readonly code: EvidenceRefusalCode;

  constructor(code: EvidenceRefusalCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** What the evidence module is given. */
export interface EvidenceOptions {
  /**
   * The address a caller attests as. Default: `principalBinding`.
   *
   * It must be a function of the caller alone: coverage binds the recorded caller of every attestation
   * again when it reads it, and an attestation whose author the binding no longer gives is not counted.
   * A composition that excludes an author by session or agent (`notBy`) supplies a binding that gives
   * that address, so the exclusion holds when the session is relaunched under a new token.
   */
  readonly bind?: CallerBinding;
}

/**
 * The default binding of an author: the principal of the connection's token, which stays the same
 * across the connections of that token but not across a new one (a session relaunched under a new
 * token is another client here). The owner attests as the owner; another principal as the client
 * `<kind>:<id>` (`session:reviewer`, `run:r-12`); a connection with no principal as itself. The host
 * and a handler stand for nobody.
 */
export const principalBinding: CallerBinding = (caller) => {
  if (caller.kind !== "client") return undefined;
  if (caller.principal === undefined) return bindingOf()(caller);
  if (caller.principal.kind === "owner") return { kind: "owner" };
  return { kind: "client", id: `${caller.principal.kind}:${caller.principal.id}` };
};

/** How many attestations a read of the journal takes at a time. */
const BATCH = 500;

/** The default size of a page of `evidence.list`. */
const PAGE = 20;

/** The default size of a `by` page of `evidence.covers` when `includeBy: true`. */
const COVERS_BY_PAGE = 10;

const EvidenceCursorKeySchema = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);
const CoversByCursorKeySchema = z.string().min(1);

/**
 * Whether the host-recorded writer of a record stands behind the author in its payload. Every
 * writer is resolved through the binding, so a payload naming another author, or a record written
 * by a caller that stands for nobody (such as the host or a handler), is not counted.
 */
function writtenBy(actor: Caller, author: Address, bind: CallerBinding): boolean {
  const bound = bind(actor);
  return bound !== undefined && stableJson(bound) === stableJson(author);
}

function attestationOf(stored: StoredRecord, bind: CallerBinding): Attestation | undefined {
  const parsed = Attested.schema.safeParse(stored.data);
  if (!parsed.success || !writtenBy(stored.actor, parsed.data.author, bind)) return undefined;
  return { id: stored.id, seq: stored.seq, at: stored.at, ...parsed.data };
}

/** What a read of the attestations asks for. */
export interface AttestationQuery {
  /** Only this subject's. */
  readonly subject?: string;
  /** Only those written after this position. */
  readonly after?: number;
  /** At most this many. */
  readonly limit?: number;
}

/**
 * The attestations of the journal in the order they were written, the ones a caller really wrote. A
 * subject is read by its key, so the history of other subjects is neither loaded nor parsed. With a
 * `limit`, `next` is the position to go on after when the page is full. A journal that is not there
 * is an error: an empty history is an answer only of a journal that was read.
 */
export function readAttestations(
  journal: JournalReader | undefined,
  bind: CallerBinding,
  query: AttestationQuery,
): { items: Attestation[]; next?: number } {
  if (journal === undefined) throw new EvidenceRefusal("journal-unavailable", "the journal cannot be read now, so nothing can be said about what was attested");
  const items: Attestation[] = [];
  let cursor = query.after ?? 0;
  for (;;) {
    const rows =
      query.subject === undefined
        ? journal.since(seq(cursor), [Attested.name], BATCH)
        : journal.find({ type: Attested.name, field: "subject", equals: query.subject, after: seq(cursor) });
    for (const row of rows) {
      cursor = row.seq;
      const one = attestationOf(row, bind);
      if (one === undefined) continue;
      if (query.limit !== undefined && items.length === query.limit) {
        const last = items.at(-1);
        return { items, ...(last === undefined ? {} : { next: last.seq }) };
      }
      items.push(one);
    }
    if (query.subject !== undefined || rows.length < BATCH) return { items };
  }
}

/** Whether the requirement is covered by these attestations of its subject, and by which. */
export function coverage(all: readonly Attestation[], requirement: Requirement): { covered: boolean; by: string[]; why?: Uncovered } {
  const selected = (pipeline: number) => requirement.kind !== "ci" || requirement.at !== "merge-result" || requirement.pipeline === undefined || requirement.pipeline === pipeline;
  const mine = all.filter((one) => one.subject === requirement.subject);
  const no = (why: Uncovered) => ({ covered: false, by: [], why });
  if (requirement.kind === "ci" && requirement.at === "merge-result") {
    const results = mine.flatMap((one) => (one.claim.kind === "ci" && one.claim.at === "merge-result" && one.claim.sourceSha === requirement.sourceSha && selected(one.claim.pipeline) ? [{ one, claim: one.claim }] : []));
    const exact = results.filter(({ claim }) => claim.targetSha === requirement.targetSha);
    if (exact.length > 0) return { covered: true, by: exact.map(({ one }) => one.id) };
    if (results.length > 0) return no("target-moved");
    const head = mine.some((one) => one.claim.kind === "ci" && one.claim.at === "head" && one.claim.sha === requirement.sourceSha && selected(one.claim.pipeline));
    return no(head ? "not-merge-result" : "none");
  }
  if (requirement.kind === "ci") {
    const heads = mine.filter((one) => one.claim.kind === "ci" && one.claim.at === "head" && one.claim.sha === requirement.sha);
    return heads.length > 0 ? { covered: true, by: heads.map((one) => one.id) } : no("none");
  }
  const verdicts = mine.flatMap((one) => (one.claim.kind === "verdict" && one.claim.name === requirement.name && one.claim.sha === requirement.sha ? [{ one, claim: one.claim }] : []));
  if (verdicts.length === 0) return no("none");
  const excluded = new Set((requirement.notBy ?? []).map((address) => stableJson(address)));
  const allowed = verdicts.filter(({ one }) => !excluded.has(stableJson(one.author)));
  if (allowed.length === 0) return no("excluded-author");
  const last = allowed.at(-1);
  if (last === undefined || last.claim.outcome === "fail") return no("failed");
  return { covered: true, by: [last.one.id] };
}

function insertVerifiedRow(client: DrizzleDb, stored: StoredRecord, bind: CallerBinding): void {
  if (stored.type !== Attested.name) return;
  const parsed = Attested.schema.safeParse(stored.data);
  if (!parsed.success || !writtenBy(stored.actor, parsed.data.author, bind)) return;
  client
    .insert(evidenceAttestations)
    .values({
      id: String(stored.id),
      seq: Number(stored.seq),
      subject: parsed.data.subject,
      claimJson: JSON.stringify(parsed.data.claim),
      authorJson: JSON.stringify(parsed.data.author),
      actorJson: JSON.stringify(stored.actor),
      at: Number(stored.at),
    })
    .onConflictDoNothing()
    .run();
}

function hasAttestation(db: PluginDb, id: string): boolean {
  if (!db.open) return false;
  return (
    db.client
      .select({ id: evidenceAttestations.id })
      .from(evidenceAttestations)
      .where(eq(evidenceAttestations.id, id))
      .get() !== undefined
  );
}

function insertVerified(db: PluginDb, stored: StoredRecord, bind: CallerBinding): void {
  if (!db.open || hasAttestation(db, String(stored.id))) return;
  insertVerifiedRow(db.client, stored, bind);
}

interface EvidenceFilters {
  readonly subject?: string;
  readonly kind?: "ci" | "verdict";
  readonly name?: string;
  readonly sha?: string;
  readonly authorKey?: string;
}

function claimHasSha(claim: Claim, sha: string): boolean {
  if (claim.kind === "verdict" || claim.at === "head") return claim.sha === sha;
  return claim.sourceSha === sha || claim.targetSha === sha || claim.mergeSha === sha;
}

function matchesEvidenceFilters(one: Attestation, filters: EvidenceFilters): boolean {
  if (filters.kind !== undefined && one.claim.kind !== filters.kind) return false;
  if (filters.name !== undefined && (one.claim.kind !== "verdict" || one.claim.name !== filters.name)) return false;
  if (filters.sha !== undefined && !claimHasSha(one.claim, filters.sha)) return false;
  if (filters.authorKey !== undefined && stableJson(one.author) !== filters.authorKey) return false;
  return true;
}

function queryAttestations(
  db: PluginDb,
  bind: CallerBinding,
  query: EvidenceFilters & {
    readonly order: "asc" | "desc";
    readonly after?: number;
    readonly cursorKey?: readonly [number, string];
    readonly limit?: number;
  },
): { items: Attestation[]; hasMore: boolean } {
  if (!db.open) {
    throw new EvidenceRefusal("journal-unavailable", "the journal cannot be read now, so nothing can be said about what was attested");
  }
  const items: Attestation[] = [];
  const targetCount = query.limit === undefined ? undefined : query.limit + 1;
  let boundKey: readonly [number, string] | undefined = query.cursorKey;
  let afterSeq: number | undefined = query.cursorKey === undefined && query.order === "asc" ? (query.after ?? 0) : undefined;

  for (;;) {
    const conditions = [];
    if (query.subject !== undefined) conditions.push(eq(evidenceAttestations.subject, query.subject));
    if (boundKey !== undefined) {
      const [boundSeq, boundId] = boundKey;
      conditions.push(
        query.order === "asc"
          ? or(
              gt(evidenceAttestations.seq, boundSeq),
              and(eq(evidenceAttestations.seq, boundSeq), gt(evidenceAttestations.id, boundId)),
            )!
          : or(
              lt(evidenceAttestations.seq, boundSeq),
              and(eq(evidenceAttestations.seq, boundSeq), lt(evidenceAttestations.id, boundId)),
            )!,
      );
    } else if (afterSeq !== undefined) {
      conditions.push(gt(evidenceAttestations.seq, afterSeq));
    }

    const baseQuery = db.client.select().from(evidenceAttestations);
    const orderedQuery =
      conditions.length === 0
        ? baseQuery
        : baseQuery.where(conditions.length === 1 ? conditions[0]! : and(...conditions));
    const rows = orderedQuery
      .orderBy(
        query.order === "asc" ? asc(evidenceAttestations.seq) : desc(evidenceAttestations.seq),
        query.order === "asc" ? asc(evidenceAttestations.id) : desc(evidenceAttestations.id),
      )
      .limit(BATCH)
      .all();

    for (const row of rows) {
      boundKey = [row.seq, row.id];
      afterSeq = undefined;
      const author = JSON.parse(row.authorJson) as Address;
      const actor = JSON.parse(row.actorJson) as Caller;
      if (!writtenBy(actor, author, bind)) continue;
      const one: Attestation = {
        id: row.id,
        seq: row.seq,
        subject: row.subject,
        claim: JSON.parse(row.claimJson) as Claim,
        author,
        at: row.at,
      };
      if (!matchesEvidenceFilters(one, query)) continue;
      items.push(one);
      if (targetCount !== undefined && items.length === targetCount) {
        return { items: items.slice(0, query.limit), hasMore: true };
      }
    }
    if (rows.length < BATCH) return { items, hasMore: false };
  }
}

function readVerifiedForSurface(
  db: PluginDb,
  bind: CallerBinding,
  subjects?: readonly string[],
): Attestation[] {
  if (!db.open) return [];
  if (subjects !== undefined && subjects.length === 0) return [];
  const baseQuery = db.client.select().from(evidenceAttestations);
  const rows = (
    subjects === undefined
      ? baseQuery
      : baseQuery.where(inArray(evidenceAttestations.subject, [...subjects]))
  )
    .orderBy(asc(evidenceAttestations.seq), asc(evidenceAttestations.id))
    .all();

  const items: Attestation[] = [];
  for (const row of rows) {
    const author = JSON.parse(row.authorJson) as Address;
    const actor = JSON.parse(row.actorJson) as Caller;
    if (!writtenBy(actor, author, bind)) continue;
    items.push({
      id: row.id,
      seq: row.seq,
      subject: row.subject,
      claim: JSON.parse(row.claimJson) as Claim,
      author,
      at: row.at,
    });
  }
  return items;
}

/** The evidence module. */
export function evidence(options: EvidenceOptions = {}): Plugin {
  const bind = options.bind ?? principalBinding;

  return plugin(
    "evidence",
    (api) => {
      api.db.migrate(EVIDENCE_MIGRATIONS);
      api.declare(...EVIDENCE_TYPES);
      const surface = createEvidenceSurface({
        readVerified: (subjects) => readVerifiedForSurface(api.db, bind, subjects),
      });
      for (const src of surface.sources) api.offer(SURFACE_SOURCE, src);
      for (const slice of surface.slices) api.offer(GLANCE_SLICE, slice);
      api.offer(UI_MODULE, surface.uiModule);

      // Index verified `evidence.attested` records written directly to the journal (skipping rows
      // already committed atomically by `evidence.attest`), with a durable subscription for crash recovery.
      api.onCommit((records) => {
        for (const stored of records) {
          if (stored.type === Attested.name) insertVerified(api.db, stored, bind);
        }
      });
      api.on(Attested, { id: "evidence-index", from: "start" }, (_data, _step, stored) => {
        insertVerified(api.db, stored, bind);
      });

      api.action(
        action(evidenceAttest, {
          // The record follows the operation, so a repeat answers the attestation it wrote.
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run(input, ctx) {
            const author = bind(ctx.caller);
            if (author === undefined) throw new EvidenceRefusal("no-author", "an attestation needs an author, and this caller speaks for nobody");
            return ctx.db.transaction((tx) => {
              const stored = tx.emit(Attested, { subject: input.subject, claim: input.claim, author });
              insertVerifiedRow(tx.client, stored, bind);
              return { id: stored.id, author };
            });
          },
        }),
      );

      api.action(
        action(evidenceCovers, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input) => {
            const includeBy = input.includeBy === true;
            if (input.cursor !== undefined && !includeBy) {
              throw new ValidationError('cursor requires includeBy: true on "evidence.covers"');
            }
            const filterHash = hashCursorFilter({ requirement: input.requirement });
            const cursorId =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: evidenceCovers.name,
                    filterHash,
                    keySchema: CoversByCursorKeySchema,
                  }).key;

            const allForSubject = queryAttestations(api.db, bind, {
              subject: input.requirement.subject,
              order: "asc",
            }).items;
            const verdict = coverage(allForSubject, input.requirement);

            if (!includeBy) {
              return {
                covered: verdict.covered,
                ...(verdict.by.length > 0 ? { byCount: verdict.by.length } : {}),
                ...(verdict.why === undefined ? {} : { why: verdict.why }),
              };
            }

            const limit = input.limit ?? COVERS_BY_PAGE;
            let start = 0;
            if (cursorId !== undefined) {
              const idx = verdict.by.indexOf(cursorId);
              if (idx < 0) {
                throw new ValidationError(
                  `the cursor is not valid for "${evidenceCovers.name}": pass nextCursor from the previous page with the same requirement`,
                );
              }
              start = idx + 1;
            }
            const pageBy = verdict.by.slice(start, start + limit);
            const hasMore = start + pageBy.length < verdict.by.length;
            const lastId = pageBy.at(-1);
            const nextCursor =
              hasMore && lastId !== undefined
                ? encodeCursor({
                    a: evidenceCovers.name,
                    f: filterHash,
                    k: lastId,
                  })
                : undefined;

            return {
              covered: verdict.covered,
              by: pageBy,
              byCount: verdict.by.length,
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
              ...(verdict.why === undefined ? {} : { why: verdict.why }),
            };
          },
        }),
      );

      api.action(
        action(evidenceList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input) => {
            const order: "asc" | "desc" = input.after !== undefined || input.order === "asc" ? "asc" : "desc";
            const limit = input.limit ?? PAGE;
            const authorKey = input.author === undefined ? undefined : stableJson(input.author);
            const filterHash = hashCursorFilter({
              subject: input.subject,
              kind: input.kind,
              name: input.name,
              sha: input.sha,
              author: authorKey,
              order,
            });
            const cursorKey =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: evidenceList.name,
                    filterHash,
                    keySchema: EvidenceCursorKeySchema,
                  }).key;

            const result = queryAttestations(api.db, bind, {
              ...(input.subject === undefined ? {} : { subject: input.subject }),
              ...(input.kind === undefined ? {} : { kind: input.kind }),
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.sha === undefined ? {} : { sha: input.sha }),
              ...(authorKey === undefined ? {} : { authorKey }),
              order,
              ...(input.after === undefined ? {} : { after: input.after }),
              ...(cursorKey === undefined ? {} : { cursorKey }),
              limit,
            });

            const items: ListedAttestation[] =
              input.subject === undefined
                ? result.items
                : result.items.map(({ subject: _hoisted, ...rest }) => rest);

            const last = result.items.at(-1);
            if (order === "asc") {
              return {
                ...(input.subject === undefined ? {} : { subject: input.subject }),
                items,
                ...(result.hasMore && last !== undefined ? { next: last.seq, hasMore: true as const } : {}),
              };
            }

            const nextCursor =
              result.hasMore && last !== undefined
                ? encodeCursor({
                    a: evidenceList.name,
                    f: filterHash,
                    k: [last.seq, last.id] as const,
                  })
                : undefined;

            return {
              ...(input.subject === undefined ? {} : { subject: input.subject }),
              items,
              ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
            };
          },
        }),
      );
    },
    { summary: "Code and pipeline attestations and coverage checks" },
  );
}
