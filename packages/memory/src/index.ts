/**
 * The memory module: one memory implementation on a host, and a memory in it for every agent.
 *
 * A note is one conclusion with its source: whom it is about, the project it holds for, and whether the
 * owner stands behind it. Notes, historical revisions (`asOf`), pages, placements, shares, digests, and
 * full-text search (SQLite FTS5) are stored in indexed SQLite tables alongside emitted journal records.
 * Erasing a note physically removes sensitive text across `memory_notes`, `memory_note_revisions`, and
 * the FTS5 index.
 */

import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { and, asc, desc, eq, inArray } from "drizzle-orm";

import { z } from "zod";

import {
  SUMMARY_DEFAULT_MAX_BYTES,
  SUMMARY_HARD_MAX_BYTES,
  ValidationError,
  action,
  actionRef,
  agent as agentAddress,
  addressText,
  confirmOptions,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  isYes,
  owner,
  packPageWithinBytes,
  previewText,
  recordId,
  recordTypeName,
  sliceFieldUtf8,
  stableJson,
} from "@niwa-labs/niwa/core";
import type { ActionContext, Address, Caller, HandlerContext, JournalReader, StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { CallerBinding, DrizzleDb, Plugin, PluginDb } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";
import { AGENT_BRIEFING, AGENT_PROMPT_SECTION, AgentAttached, AgentDetached, AgentTurnQueued, SessionDigestTaken, agentGet } from "@niwa-labs/niwa/agent/records";
import type { TurnAuthor } from "@niwa-labs/niwa/agent/records";

import { QuestionName, RequestAnswered, RequestCancelledRecord, RequestExpiredRecord, requestAsk, requestCancel, requestFind, requestGet } from "@niwa-labs/niwa/requests/records";

import { consolidate } from "./consolidate.ts";
import type { ConsolidationLimits } from "./consolidate.ts";
import { conclusion, standing } from "./context.ts";
import type { Reader } from "./context.ts";
import {
  MEMORY_MIGRATIONS,
  bumpChanges,
  checkpointAfterErase,
  countLiveNotes,
  decodeNoteRow,
  deleteFts,
  memoryBatchReceiptsTable,
  memoryDigestsTable,
  memoryMetaTable,
  memoryNoteSourcesTable,
  memoryNotesTable,
  memoryOperationsTable,
  memoryPageItemsTable,
  memoryPagesTable,
  memoryPendingSharesTable,
  memorySharesTable,
  physicallyEraseNote,
  purposeKeyOf,
  queryFtsCandidates,
  readDigestsFromDb,
  readNote,
  readNotes,
  readPage,
  readPages,
  readShareState,
  reindexPageFts,
  reindexPagesReferencingNote,
  snapshotNoteRevision,
  snapshotPageRevision,
  upsertFts,
} from "./db.ts";
import { dataAs, sourceKey } from "./fold.ts";
import type { TakenDigest } from "./fold.ts";
import {
  MEMORY_TYPES,
  BatchCommitted,
  Consolidated,
  ConsolidationStarted,
  DigestTaken,
  NoteConfirmed,
  NoteCorroborated,
  NoteCorrected,
  NoteDropped,
  NoteErased,
  NoteId as NoteIdSchema,
  NoteLifted,
  NoteRetracted,
  NoteWritten,
  PageItemChanged,
  PageWritten,
  ShareAnswered,
  ShareWanted,
  memoryBatchCommit,
  memoryBrief,
  memoryConfirm,
  memoryConsolidate,
  memoryContext,
  memoryCorrect,
  memoryDrop,
  memoryErase,
  memoryGet,
  memoryLift,
  memoryList,
  memoryNote,
  memoryPageGet,
  memoryPageItemPut,
  memoryPageItemRemove,
  memoryPageList,
  memoryPageWrite,
  memoryRetract,
  memorySearch,
  memoryShare,
  memoryTop,
  canonicalDirectory,
} from "./records.ts";
import type { BatchCommitReceipt, MemoryName, NoteAbout, NoteId, NoteSource, NoteSummary, NoteView, PageName, PageSummary, PageView, SearchHit, Withheld } from "./records.ts";
import { holds, holdsFor } from "./holds.ts";
import { rank } from "./search.ts";
import { SHARE_QUESTION, shareDetail } from "./share-question.ts";
import { same } from "./same.ts";
import { createMemorySurfaces } from "./surface.ts";
import { topLayer } from "./top.ts";

export * from "./records.ts";
export {
  memoryBatchReceiptsTable,
  memoryDigestsTable,
  memoryMetaTable,
  memoryNoteRevisionsTable,
  memoryNoteSourcesTable,
  memoryNotesTable,
  memoryOperationsTable,
  memoryPageItemsTable,
  memoryPageRevisionsTable,
  memoryPagesTable,
  memorySharesTable,
} from "./db.ts";

/** What the module is given. */
export interface MemoryOptions {
  /**
   * The address a caller speaks as: the binding the composition gives the messages module, so a session
   * of an agent speaks as the agent. Default: a client with the owner's token speaks as the owner, and
   * nobody else speaks as anybody.
   */
  readonly bind?: CallerBinding;
  /** How much a memory holds and shows. */
  readonly limits?: Partial<MemoryLimits>;
}

/** How much a memory holds and shows, and when it consolidates. */
export interface MemoryLimits extends ConsolidationLimits {
  /** The most characters the top layer of a memory shows, headings included. Default 4000, about a thousand tokens. */
  readonly top: number;
  /** How many of the latest digests of sessions a search reads. Default 200. */
  readonly sessions: number;
  /** How many records change a memory before a digest coming in consolidates it. Default 20. */
  readonly consolidateEvery: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The limits a memory keeps unless the composition says otherwise: three sources lift a note, each part
 * of the top layer holds twelve, a memory holds five hundred notes, and an unconfirmed note of one source
 * goes stale after thirty days without a change.
 */
export const DEFAULT_LIMITS: MemoryLimits = { top: 4_000, sessions: 200, consolidateEvery: 20, liftAfter: 3, topNotes: 12, notes: 500, staleAfter: 30 * DAY_MS };

/** A refusal of the memory module: a memory the caller may not reach, a note it may not change. */
export class MemoryRefusal extends Error {
  override name = "MemoryRefusal";
  readonly staleIds?: readonly string[];
  constructor(
    readonly code:
      | "not-yours"
      | "no-memory"
      | "not-owner"
      | "no-note"
      | "no-page"
      | "no-page-item"
      | "stale-page"
      | "stale-batch"
      | "idempotency-conflict"
      | "invalid-batch"
      | "erased"
      | "unbound"
      | "no-addressee",
    message: string,
    opts?: { readonly staleIds?: readonly string[] },
  ) {
    super(message);
    if (opts?.staleIds !== undefined) this.staleIds = opts.staleIds;
  }
}

/** The default binding: a client with the owner's token is the owner; nobody else is anybody. */
function ownerOnly(caller: Caller): Address | undefined {
  return caller.kind === "client" && caller.principal?.kind === "owner" ? owner : undefined;
}

/** The id of a note: a hash of the operation that wrote it, so a call made again names the same note. */
function noteIdOf(operation: string): NoteId {
  return `note-${createHash("sha256").update(operation).digest("hex").slice(0, 12)}`;
}

/** The canonical form of a directory another module names, when it names one. */
function directoryOf(path: string | undefined): string | undefined {
  return path === undefined ? undefined : canonicalDirectory(path);
}

/** A digest a search reads, with its text when the journal still has it. */
export interface ReadDigest extends TakenDigest {
  readonly text: string;
}

const SEARCH_PREVIEW_MAX_CHARS = 280;

/** The notes that hold, the pages and the digests of a memory, as a search ranks them. */
export function searchable(
  notes: readonly NoteView[],
  pages: readonly PageView[],
  digests: readonly ReadDigest[],
  project: string | undefined,
  filter?: { readonly kind?: "note" | "page" | "session"; readonly about?: NoteAbout },
): Array<{ text: string; value: SearchHit }> {
  const visible = notes.filter((note) => holds(note) && holdsFor(note.project, project));
  const visibleIds = new Set(visible.map((note) => note.note));
  const includeNotes = filter?.kind === undefined || filter.kind === "note";
  const includePages = (filter?.kind === undefined || filter.kind === "page") && filter?.about === undefined;
  const includeDigests = (filter?.kind === undefined || filter.kind === "session") && filter?.about === undefined;

  const ofNotes = !includeNotes
    ? []
    : visible
        .filter((note) => filter?.about === undefined || note.about === filter.about)
        .map((note) => {
          const preview = previewText(note.text, SEARCH_PREVIEW_MAX_CHARS);
          return {
            order: note.written,
            text: `${note.text}\n${note.detail ?? ""}`,
            value: {
              kind: "note" as const,
              id: note.note,
              text: preview.text,
              ...(preview.truncated ? { truncated: true as const, totalChars: preview.totalChars } : {}),
              about: note.about,
              ...(note.project === undefined ? {} : { project: note.project }),
              score: 0,
              seq: note.seq,
            },
          };
        });
  const ofPages = !includePages
    ? []
    : pages
        .filter((page) => holdsFor(page.project, project))
        .map((page) => {
          const body = page.items
            .filter((item) => visibleIds.has(item.note))
            .map((item) => (item.context === undefined ? item.text : `${item.text}\n${item.context}`))
            .join("\n");
          const preview = previewText(body, SEARCH_PREVIEW_MAX_CHARS);
          return {
            order: page.seq,
            text: `${page.title}\n${body}`,
            value: {
              kind: "page" as const,
              id: page.page,
              title: page.title,
              text: preview.text,
              ...(preview.truncated ? { truncated: true as const, totalChars: preview.totalChars } : {}),
              ...(page.project === undefined ? {} : { project: page.project }),
              score: 0,
              seq: page.seq,
            },
          };
        });
  const ofDigests = !includeDigests
    ? []
    : digests
        .filter((digest) => holdsFor(digest.project, project))
        .map((digest) => {
          const preview = previewText(digest.text, SEARCH_PREVIEW_MAX_CHARS);
          return {
            order: digest.seq,
            text: digest.text,
            value: {
              kind: "session" as const,
              id: digest.turn,
              title: digest.session,
              text: preview.text,
              ...(preview.truncated ? { truncated: true as const, totalChars: preview.totalChars } : {}),
              ...(digest.project === undefined ? {} : { project: digest.project }),
              score: 0,
              seq: digest.seq,
            },
          };
        });
  return [...ofNotes, ...ofPages, ...ofDigests].sort((a, b) => a.order - b.order).map(({ text, value }) => ({ text, value }));
}

/** The name of the question that asks the owner whether a note about him may leave a memory. */
const SHARE_QUESTION_NAME = QuestionName.parse(SHARE_QUESTION);

function applyConsolidationToDb(
  client: DrizzleDb,
  sqlite: Database,
  memory: MemoryName,
  done: { merged: Array<{ note: NoteId; into: NoteId }>; lifted: NoteId[]; dropped: NoteId[]; retired: NoteId[] },
  atSeq: number,
  whenMs: number,
): void {
  const affectedNotes = new Set<NoteId>();
  const updateNote = (noteId: NoteId, patch: Partial<typeof memoryNotesTable.$inferInsert>): void => {
    const existing = client
      .select()
      .from(memoryNotesTable)
      .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, noteId)))
      .get();
    if (existing === undefined || existing.status === "erased") return;
    const updated = { ...existing, ...patch, seq: atSeq, changed: whenMs };
    client
      .update(memoryNotesTable)
      .set({ ...patch, seq: atSeq, changed: whenMs })
      .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, noteId)))
      .run();
    snapshotNoteRevision(client, updated);
    if (updated.status === "live") {
      upsertFts(sqlite, memory, "note", noteId, updated.project, `${updated.text}\n${updated.detail ?? ""}`);
    } else {
      deleteFts(sqlite, memory, "note", noteId);
    }
    affectedNotes.add(noteId);
  };

  for (const { note, into } of done.merged) {
    const away = client
      .select()
      .from(memoryNotesTable)
      .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, note)))
      .get();
    const awaySources = client
      .select({ sourceKey: memoryNoteSourcesTable.sourceKey })
      .from(memoryNoteSourcesTable)
      .where(and(eq(memoryNoteSourcesTable.memory, memory), eq(memoryNoteSourcesTable.note, note)))
      .all();
    for (const s of awaySources) {
      client
        .insert(memoryNoteSourcesTable)
        .values({ memory, note: into, sourceKey: s.sourceKey })
        .onConflictDoNothing()
        .run();
    }
    const keptCount = client
      .select({ sourceKey: memoryNoteSourcesTable.sourceKey })
      .from(memoryNoteSourcesTable)
      .where(and(eq(memoryNoteSourcesTable.memory, memory), eq(memoryNoteSourcesTable.note, into)))
      .all().length;
    updateNote(note, { status: "merged", top: 0, mergedInto: into });
    const survivor = client
      .select({ confirmed: memoryNotesTable.confirmed })
      .from(memoryNotesTable)
      .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, into)))
      .get();
    if (survivor !== undefined) {
      updateNote(into, {
        sources: Math.max(keptCount, 1),
        confirmed: survivor.confirmed !== 0 || away?.confirmed !== 0 ? 1 : 0,
      });
    }
  }
  for (const note of done.lifted) updateNote(note, { top: 1 });
  for (const note of done.dropped) updateNote(note, { top: 0 });
  for (const note of done.retired) updateNote(note, { status: "retired", top: 0 });
  for (const noteId of affectedNotes) reindexPagesReferencingNote(client, sqlite, memory, noteId);
}

/** The memory module. */
export function memory(options: MemoryOptions = {}): Plugin {
  const bind = options.bind ?? ownerOnly;
  const limits: MemoryLimits = { ...DEFAULT_LIMITS, ...options.limits };

  return plugin("memory", (api) => {
    api.db.migrate(MEMORY_MIGRATIONS);
    api.declare(...MEMORY_TYPES);

    const journal = (): JournalReader => {
      const reader = api.journal?.();
      if (reader === undefined) throw new Error("the memory is read from the journal, and the host is not serving it");
      return reader;
    };

    // The clock of the host: what a consolidation measures staleness by.
    let clock: () => number = Date.now;
    api.service((ctx) => {
      clock = () => ctx.now();
      return () => {};
    });

    const surfaces = createMemorySurfaces({ db: api.db, bind, clock: () => clock() });
    api.offer(SURFACE_SOURCE, surfaces.source);
    api.offer(GLANCE_SLICE, surfaces.slice);
    api.offer(UI_MODULE, surfaces.uiModule);

    // Internal handler-only action committing digest intake and share answers atomically with their records.
    const memoryRecordRef = actionRef("memory._record", {
      description: "Internal atomic recorder for memory handlers.",
      internal: true,
      input: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("digest"), data: DigestTaken.schema }),
        z.object({ kind: z.literal("share-answered"), data: ShareAnswered.schema }),
      ]),
      output: z.object({ ok: z.literal(true) }),
    });
    api.action(
      action(memoryRecordRef, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          if (ctx.caller.kind !== "handler" || !String(ctx.caller.handler).startsWith("memory/")) {
            throw new MemoryRefusal("not-yours", "memory._record is reserved for memory handlers");
          }
          if (input.kind === "digest") {
            const taken = input.data;
            const told = api.journal?.()?.get(recordId(taken.record));
            const parsed = told === undefined ? undefined : AgentTurnQueued.schema.safeParse(told.data);
            const digestText = parsed?.success === true ? parsed.data.text : "";
            ctx.db.transaction((tx) => {
              const stored = tx.emit(DigestTaken, taken);
              tx.insert(memoryDigestsTable)
                .values({
                  memory: taken.memory,
                  seq: Number(stored.seq),
                  turn: taken.turn,
                  recordId: taken.record,
                  session: taken.session,
                  project: taken.project ?? null,
                  text: digestText,
                })
                .onConflictDoNothing()
                .run();
              if (digestText.length > 0) {
                upsertFts(tx.sqlite, taken.memory, "session", taken.turn, taken.project, digestText);
              }
              bumpChanges(tx.client, taken.memory);
            });
            return { ok: true as const };
          }
          const answered = input.data;
          ctx.db.transaction((tx) => {
            const stored = tx.emit(ShareAnswered, answered);
            tx.insert(memorySharesTable)
              .values({
                memory: answered.memory,
                note: answered.note,
                revision: answered.revision,
                forJson: stableJson(answered.for),
                purposeKey: purposeKeyOf(answered.purpose),
                state: answered.allowed ? "allowed" : "refused",
                seq: Number(stored.seq),
                wantedRecordId: null,
              })
              .onConflictDoNothing()
              .run();
          });
          return { ok: true as const };
        },
      }),
    );

    /** Who writes, as a note says it: the address the caller speaks as, or niwa itself. */
    const authorOf = (caller: Caller): TurnAuthor => {
      const bound = bind(caller);
      if (bound !== undefined) return bound;
      if (caller.kind === "handler") return { kind: "niwa", by: String(caller.handler) };
      if (caller.kind === "host") return { kind: "niwa", by: "host" };
      throw new MemoryRefusal("unbound", "the caller is not bound to an address, so it reaches no memory");
    };

    /**
     * The memory a call reaches, and who makes it. An agent reaches its own; the owner and niwa itself
     * name the one they mean; any other address reaches none.
     */
    const reach = (ctx: ActionContext, named: MemoryName | undefined): { memory: MemoryName; by: TurnAuthor } => {
      const by = authorOf(ctx.caller);
      if (by.kind === "agent") {
        if (named !== undefined && named !== by.id) {
          throw new MemoryRefusal("not-yours", `agent ${by.id} reaches only its own memory, not the memory of ${named}`);
        }
        return { memory: by.id as MemoryName, by };
      }
      if (by.kind !== "owner" && by.kind !== "niwa") {
        throw new MemoryRefusal("not-yours", `${by.kind} ${"id" in by ? by.id : ""} has no memory of its own and reaches no other`);
      }
      if (named === undefined) throw new MemoryRefusal("no-memory", "name the memory: the agent whose memory it is");
      return { memory: named, by };
    };

    const noteOf = (memory: MemoryName, note: NoteId, at?: number): NoteView => {
      const found = readNote(api.db, memory, note, at);
      if (found === undefined) throw new MemoryRefusal("no-note", `the memory of ${memory} has no note ${note}`);
      return found;
    };

    const wrote = <T>(
      ctx: ActionContext,
      type: { readonly name: string; readonly schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } } },
      n = 1,
    ): { data: T; seq: number } | undefined => {
      const stored = journal().get(recordId(`${ctx.operationId}/emit/${String(n)}`));
      const data = stored === undefined ? undefined : dataAs(stored, type);
      return stored === undefined || data === undefined ? undefined : { data, seq: Number(stored.seq) };
    };

    const readOp = <T>(client: DrizzleDb, operationId: string, kind: string): T | undefined => {
      const row = client
        .select()
        .from(memoryOperationsTable)
        .where(and(eq(memoryOperationsTable.operationId, operationId), eq(memoryOperationsTable.kind, kind)))
        .get();
      return row === undefined ? undefined : (JSON.parse(row.resultJson) as T);
    };

    const saveOp = (client: DrizzleDb, operationId: string, kind: string, result: unknown): void => {
      client
        .insert(memoryOperationsTable)
        .values({ operationId, kind, resultJson: JSON.stringify(result) })
        .onConflictDoNothing()
        .run();
    };

    api.action(
      action(memoryNote, {
        // The id follows the operation: a call made again writes the same note once.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          const { memory, by } = reach(ctx, input.memory);
          if (input.source.kind === "owner" && by.kind !== "owner") {
            throw new MemoryRefusal("not-owner", "only the owner gives a note the owner as its source: what someone else says of him is their word");
          }
          return ctx.db.transaction((tx) => {
            const prior = readOp<{ memory: MemoryName; note: NoteId; corroborated: boolean }>(tx.client, String(ctx.operationId), "note");
            if (prior !== undefined) return prior;

            const liveNotes = tx
              .select()
              .from(memoryNotesTable)
              .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.status, "live"), eq(memoryNotesTable.about, input.about)))
              .orderBy(asc(memoryNotesTable.written))
              .all();
            const held = liveNotes.find((one) => (one.project ?? undefined) === input.project && same(one.text, input.text));
            if (held !== undefined) {
              const sKey = sourceKey(input.source, by);
              const counted = tx
                .select()
                .from(memoryNoteSourcesTable)
                .where(
                  and(
                    eq(memoryNoteSourcesTable.memory, memory),
                    eq(memoryNoteSourcesTable.note, held.note),
                    eq(memoryNoteSourcesTable.sourceKey, sKey),
                  ),
                )
                .get();
              if (counted === undefined) {
                const stored = tx.emit(NoteCorroborated, { memory, note: held.note as NoteId, source: input.source, by });
                tx.insert(memoryNoteSourcesTable)
                  .values({ memory, note: held.note, sourceKey: sKey })
                  .onConflictDoNothing()
                  .run();
                const sourcesCount = tx
                  .select({ sourceKey: memoryNoteSourcesTable.sourceKey })
                  .from(memoryNoteSourcesTable)
                  .where(and(eq(memoryNoteSourcesTable.memory, memory), eq(memoryNoteSourcesTable.note, held.note)))
                  .all().length;
                const ownersWord = input.source.kind === "owner" && by.kind === "owner";
                const updated = {
                  ...held,
                  sources: sourcesCount,
                  confirmed: held.confirmed !== 0 || ownersWord ? 1 : 0,
                  seq: Number(stored.seq),
                  changed: Number(stored.at),
                };
                tx.update(memoryNotesTable)
                  .set({
                    sources: updated.sources,
                    confirmed: updated.confirmed,
                    seq: updated.seq,
                    changed: updated.changed,
                  })
                  .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, held.note)))
                  .run();
                snapshotNoteRevision(tx.client, updated);
                bumpChanges(tx.client, memory);
              }
              const result = { memory, note: held.note as NoteId, corroborated: true };
              saveOp(tx.client, String(ctx.operationId), "note", result);
              return result;
            }

            const note = noteIdOf(String(ctx.operationId));
            const stored = tx.emit(NoteWritten, {
              memory,
              note,
              about: input.about,
              ...(input.project === undefined ? {} : { project: input.project }),
              source: input.source,
              by,
            });
            const atSeq = Number(stored.seq);
            const atMs = Number(stored.at);
            const ownersWord = input.source.kind === "owner" && by.kind === "owner";
            const row = {
              memory,
              note,
              text: input.text,
              detail: input.detail ?? null,
              about: input.about,
              project: input.project ?? null,
              sourceJson: JSON.stringify(input.source),
              byJson: JSON.stringify(by),
              status: "live",
              confirmed: ownersWord ? 1 : 0,
              sources: 1,
              top: 0,
              pinned: 0,
              revision: 1,
              changed: atMs,
              written: atSeq,
              seq: atSeq,
              mergedInto: null,
            };
            tx.insert(memoryNotesTable).values(row).onConflictDoNothing().run();
            tx.insert(memoryNoteSourcesTable)
              .values({ memory, note, sourceKey: sourceKey(input.source, by) })
              .onConflictDoNothing()
              .run();
            snapshotNoteRevision(tx.client, row);
            upsertFts(tx.sqlite, memory, "note", note, input.project, `${input.text}\n${input.detail ?? ""}`);
            bumpChanges(tx.client, memory);
            const result = { memory, note, corroborated: false };
            saveOp(tx.client, String(ctx.operationId), "note", result);
            return result;
          });
        },
      }),
    );

    const MEMORY_LIST_CURSOR_KEY = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);
    const PAGE_LIST_CURSOR_KEY = z.string().min(1);
    const PAGE_GET_CURSOR_KEY = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);
    const CONSOLIDATE_SECTIONS = ["merged", "lifted", "dropped", "retired"] as const;
    type ConsolidateSection = (typeof CONSOLIDATE_SECTIONS)[number];
    const CONSOLIDATE_CURSOR_KEY = z.union([
      z.tuple([z.enum(CONSOLIDATE_SECTIONS), z.number().int().nonnegative()]),
      z.tuple([z.enum(CONSOLIDATE_SECTIONS), z.number().int().nonnegative(), z.number().int().nonnegative()]),
    ]);
    const CONTEXT_CURSOR_KEY = z.number().int().nonnegative();

    api.action(
      action(memoryGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input, ctx) => {
          const { memory } = reach(ctx, input.memory);
          if (input.field === undefined && (input.offsetBytes !== undefined || input.maxBytes !== undefined)) {
            throw new ValidationError('offsetBytes and maxBytes require field ("detail" or "text")');
          }
          const note = noteOf(memory, input.note, input.at);
          if (input.field === "detail") {
            const chunk = sliceFieldUtf8({
              field: "detail",
              content: note.detail ?? "",
              offsetBytes: input.offsetBytes,
              maxBytes: input.maxBytes,
            });
            const { detail: _omitted, ...rest } = note;
            return { ...rest, chunk };
          }
          if (input.field === "text") {
            const chunk = sliceFieldUtf8({
              field: "text",
              content: note.text,
              offsetBytes: input.offsetBytes,
              maxBytes: input.maxBytes,
            });
            return { ...note, text: chunk.text, chunk };
          }
          return note;
        },
      }),
    );

    api.action(
      action(memoryList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input, ctx) => {
          const { memory } = reach(ctx, input.memory);
          const pageLimit = input.limit ?? 10;
          const includeDetail = input.includeDetail ?? false;
          const filterHash = hashCursorFilter({
            memory,
            project: input.project ?? null,
            about: input.about ?? null,
            topOnly: input.topOnly ?? false,
            confirmed: input.confirmed ?? null,
            includeDetail,
            at: input.at ?? null,
          });
          const beforeCursor =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: "memory.list",
                  filterHash,
                  keySchema: MEMORY_LIST_CURSOR_KEY,
                }).key;

          const allLive: NoteView[] =
            input.at === undefined
              ? api.db.client
                  .select()
                  .from(memoryNotesTable)
                  .where(
                    and(
                      eq(memoryNotesTable.memory, memory),
                      eq(memoryNotesTable.status, "live"),
                      ...(input.about === undefined ? [] : [eq(memoryNotesTable.about, input.about)]),
                      ...(input.topOnly === true ? [eq(memoryNotesTable.top, 1)] : []),
                      ...(input.confirmed === undefined ? [] : [eq(memoryNotesTable.confirmed, input.confirmed ? 1 : 0)]),
                    ),
                  )
                  .orderBy(desc(memoryNotesTable.seq), desc(memoryNotesTable.note))
                  .all()
                  .map(decodeNoteRow)
              : readNotes(api.db, memory, input.at)
                  .filter(holds)
                  .filter((note) => input.about === undefined || note.about === input.about)
                  .filter((note) => input.topOnly !== true || note.top)
                  .filter((note) => input.confirmed === undefined || note.confirmed === input.confirmed)
                  .sort((a, b) => b.seq - a.seq || (a.note < b.note ? 1 : a.note > b.note ? -1 : 0));

          const matching = allLive.filter((note) => holdsFor(note.project, input.project));
          const total = matching.length;
          const afterCursor =
            beforeCursor === undefined
              ? matching
              : matching.filter(
                  (note) => note.seq < beforeCursor[0] || (note.seq === beforeCursor[0] && note.note < beforeCursor[1]),
                );

          const hasMoreByLimit = afterCursor.length > pageLimit;
          const windowViews = afterCursor.slice(0, pageLimit);
          const toSummary = (n: NoteView): NoteSummary => {
            const preview = includeDetail ? { text: n.text } : previewText(n.text, 240);
            return {
              note: n.note,
              text: preview.text,
              ...(preview.truncated ? { truncated: true as const, totalChars: preview.totalChars } : {}),
              ...(includeDetail && n.detail !== undefined ? { detail: n.detail } : {}),
              ...(n.detail !== undefined ? { hasDetail: true as const } : {}),
              about: n.about,
              ...(n.project === undefined ? {} : { project: n.project }),
              ...(n.top ? { top: true as const } : {}),
              ...(n.pinned ? { pinned: true as const } : {}),
              ...(n.confirmed ? { confirmed: true as const } : {}),
              revision: n.revision,
            };
          };
          const windowSummaries = windowViews.map(toSummary);
          const maxBytes = includeDetail ? SUMMARY_HARD_MAX_BYTES : SUMMARY_DEFAULT_MAX_BYTES;
          const packed = packPageWithinBytes(
            windowSummaries,
            maxBytes,
            (items, hasMore) => ({
              memory,
              notes: items,
              total,
              ...(hasMore ? { nextCursor: "c".repeat(96), hasMore: true as const } : {}),
            }),
            hasMoreByLimit,
          );
          const hasMore = hasMoreByLimit || packed.stoppedByBytes;
          const lastView = packed.items.length > 0 ? windowViews[packed.items.length - 1] : undefined;
          return {
            memory,
            notes: packed.items,
            total,
            ...(hasMore && lastView !== undefined
              ? {
                  nextCursor: encodeCursor({
                    a: "memory.list",
                    f: filterHash,
                    ...(input.at === undefined ? {} : { s: input.at }),
                    k: [lastView.seq, lastView.note],
                  }),
                  hasMore: true as const,
                }
              : {}),
          };
        },
      }),
    );

    api.action(
      action(memoryConfirm, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        idempotent: true,
        run: (input, ctx) => {
          if (bind(ctx.caller)?.kind !== "owner") throw new MemoryRefusal("not-owner", "only the owner confirms a note: a confirmation is his word");
          return ctx.db.transaction((tx) => {
            const existing = tx
              .select()
              .from(memoryNotesTable)
              .where(and(eq(memoryNotesTable.memory, input.memory), eq(memoryNotesTable.note, input.note)))
              .get();
            if (existing === undefined) throw new MemoryRefusal("no-note", `the memory of ${input.memory} has no note ${input.note}`);
            if (existing.status === "erased") throw new MemoryRefusal("erased", `the note ${input.note} was erased`);
            if (existing.confirmed === 0) {
              const stored = tx.emit(NoteConfirmed, { memory: input.memory, note: input.note, by: owner });
              const updated = { ...existing, confirmed: 1, seq: Number(stored.seq), changed: Number(stored.at) };
              tx.update(memoryNotesTable)
                .set({ confirmed: 1, seq: updated.seq, changed: updated.changed })
                .where(and(eq(memoryNotesTable.memory, input.memory), eq(memoryNotesTable.note, input.note)))
                .run();
              snapshotNoteRevision(tx.client, updated);
              bumpChanges(tx.client, input.memory);
            }
            return { note: input.note, confirmed: true };
          });
        },
      }),
    );

    api.action(
      action(memoryCorrect, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          const { memory, by } = reach(ctx, input.memory);
          return ctx.db.transaction((tx) => {
            const prior = readOp<{ note: NoteId; revision: number }>(tx.client, String(ctx.operationId), "correct");
            if (prior !== undefined) return prior;
            const existing = tx
              .select()
              .from(memoryNotesTable)
              .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, input.note)))
              .get();
            if (existing === undefined) throw new MemoryRefusal("no-note", `the memory of ${memory} has no note ${input.note}`);
            if (existing.status === "erased") throw new MemoryRefusal("erased", `the note ${input.note} was erased`);
            const stored = tx.emit(NoteCorrected, {
              memory,
              note: input.note,
              by,
            });
            const source: NoteSource = by.kind === "owner" ? { kind: "owner" } : { kind: "inferred" };
            const revision = existing.revision + 1;
            const updated = {
              ...existing,
              text: input.text,
              detail: input.detail ?? null,
              sourceJson: JSON.stringify(source),
              byJson: JSON.stringify(by),
              sources: 1,
              top: existing.pinned !== 0 && existing.top !== 0 ? 1 : 0,
              revision,
              confirmed: by.kind === "owner" ? 1 : 0,
              seq: Number(stored.seq),
              changed: Number(stored.at),
            };
            tx.update(memoryNotesTable)
              .set({
                text: updated.text,
                detail: updated.detail,
                sourceJson: updated.sourceJson,
                byJson: updated.byJson,
                sources: updated.sources,
                top: updated.top,
                revision: updated.revision,
                confirmed: updated.confirmed,
                seq: updated.seq,
                changed: updated.changed,
              })
              .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, input.note)))
              .run();
            tx.delete(memoryNoteSourcesTable)
              .where(and(eq(memoryNoteSourcesTable.memory, memory), eq(memoryNoteSourcesTable.note, input.note)))
              .run();
            tx.insert(memoryNoteSourcesTable)
              .values({ memory, note: input.note, sourceKey: sourceKey(source, by) })
              .run();
            snapshotNoteRevision(tx.client, updated);
            if (updated.status === "live") {
              upsertFts(tx.sqlite, memory, "note", input.note, updated.project, `${updated.text}\n${updated.detail ?? ""}`);
            }
            reindexPagesReferencingNote(tx.client, tx.sqlite, memory, input.note);
            bumpChanges(tx.client, memory);
            const result = { note: input.note, revision };
            saveOp(tx.client, String(ctx.operationId), "correct", result);
            return result;
          });
        },
      }),
    );

    api.action(
      action(memoryRetract, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        idempotent: true,
        run: (input, ctx) => {
          const { memory, by } = reach(ctx, input.memory);
          return ctx.db.transaction((tx) => {
            const existing = tx
              .select()
              .from(memoryNotesTable)
              .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, input.note)))
              .get();
            if (existing === undefined) throw new MemoryRefusal("no-note", `the memory of ${memory} has no note ${input.note}`);
            if (existing.status === "erased") throw new MemoryRefusal("erased", `the note ${input.note} was erased`);
            if (existing.status === "live") {
              const stored = tx.emit(NoteRetracted, {
                memory,
                note: input.note,
                ...(input.reason === undefined ? {} : { reason: input.reason }),
                by,
              });
              const updated = { ...existing, status: "retracted", seq: Number(stored.seq), changed: Number(stored.at) };
              tx.update(memoryNotesTable)
                .set({ status: "retracted", seq: updated.seq, changed: updated.changed })
                .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, input.note)))
                .run();
              snapshotNoteRevision(tx.client, updated);
              deleteFts(tx.sqlite, memory, "note", input.note);
              reindexPagesReferencingNote(tx.client, tx.sqlite, memory, input.note);
              bumpChanges(tx.client, memory);
            }
            return { note: input.note };
          });
        },
      }),
    );

    api.action(
      action(memoryErase, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        idempotent: true,
        destructive: true,
        run: (input, ctx) => {
          const { memory, by } = reach(ctx, input.memory);
          let erased = false;
          const result = ctx.db.transaction((tx) => {
            const existing = tx
              .select()
              .from(memoryNotesTable)
              .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, input.note)))
              .get();
            if (existing === undefined) throw new MemoryRefusal("no-note", `the memory of ${memory} has no note ${input.note}`);
            if (existing.status !== "erased") {
              const stored = tx.emit(NoteErased, { memory, note: input.note, by });
              physicallyEraseNote(tx.client, tx.sqlite, memory, input.note, Number(stored.seq), Number(stored.at));
              bumpChanges(tx.client, memory);
              erased = true;
            }
            return { note: input.note };
          });
          if (erased) checkpointAfterErase(api.db.sqlite);
          return result;
        },
      }),
    );

    api.action(
      action(memoryPageWrite, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          const { memory, by } = reach(ctx, input.memory);
          return ctx.db.transaction((tx) => {
            const prior = readOp<{ page: PageName; revision: number }>(tx.client, String(ctx.operationId), "page.write");
            if (prior !== undefined) return prior;
            const current = tx
              .select()
              .from(memoryPagesTable)
              .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, input.page)))
              .get();
            const currentRev = current?.revision ?? 0;
            const basedOn = input.revision ?? currentRev;
            if (basedOn !== currentRev) {
              throw new MemoryRefusal("stale-page", `the page ${input.page} is at revision ${currentRev}, not ${basedOn}: read it again`);
            }
            const revision = basedOn + 1;
            const stored = tx.emit(PageWritten, {
              basedOn,
              memory,
              page: input.page,
              title: input.title,
              ...(input.project === undefined ? {} : { project: input.project }),
              revision,
              by,
            });
            const atSeq = Number(stored.seq);
            tx.insert(memoryPagesTable)
              .values({
                memory,
                page: input.page,
                title: input.title,
                project: input.project ?? null,
                revision,
                byJson: JSON.stringify(by),
                seq: atSeq,
              })
              .onConflictDoUpdate({
                target: [memoryPagesTable.memory, memoryPagesTable.page],
                set: {
                  title: input.title,
                  project: input.project ?? null,
                  revision,
                  byJson: JSON.stringify(by),
                  seq: atSeq,
                },
              })
              .run();
            snapshotPageRevision(tx.client, memory, input.page, atSeq);
            reindexPageFts(tx.client, tx.sqlite, memory, input.page);
            bumpChanges(tx.client, memory);
            const result = { page: input.page, revision };
            saveOp(tx.client, String(ctx.operationId), "page.write", result);
            return result;
          });
        },
      }),
    );

    const changePageItem = (
      ctx: ActionContext,
      input:
        | ({ kind: "put" } & z.output<typeof memoryPageItemPut.input>)
        | ({ kind: "remove" } & z.output<typeof memoryPageItemRemove.input>),
    ) => {
      const { memory, by } = reach(ctx, input.memory);
      const opKind = `page.item.${input.kind}`;
      return ctx.db.transaction((tx) => {
        const prior = readOp<{ page: PageName; revision: number }>(tx.client, String(ctx.operationId), opKind);
        if (prior !== undefined) return prior;

        const { page, item } = input;
        const current = tx
          .select()
          .from(memoryPagesTable)
          .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, page)))
          .get();
        if (current === undefined) throw new MemoryRefusal("no-page", `the memory of ${memory} has no page ${page}`);
        const basedOn = input.revision ?? current.revision;
        if (basedOn !== current.revision) {
          throw new MemoryRefusal("stale-page", `the page ${page} is at revision ${current.revision}, not ${basedOn}: read it again`);
        }

        if (input.kind === "put") {
          const noteRow = tx
            .select()
            .from(memoryNotesTable)
            .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, input.note)))
            .get();
          if (noteRow === undefined) throw new MemoryRefusal("no-note", `the memory of ${memory} has no note ${input.note}`);
          if (noteRow.status === "erased") throw new MemoryRefusal("erased", `the note ${input.note} was erased`);
          if (noteRow.status !== "live") throw new MemoryRefusal("no-note", `the note ${input.note} no longer holds`);
        } else {
          const itemRow = tx
            .select({ item: memoryPageItemsTable.item })
            .from(memoryPageItemsTable)
            .where(and(eq(memoryPageItemsTable.memory, memory), eq(memoryPageItemsTable.page, page), eq(memoryPageItemsTable.item, item)))
            .get();
          if (itemRow === undefined) throw new MemoryRefusal("no-page-item", `the page ${page} has no item ${item}`);
        }

        const revision = basedOn + 1;
        const change = { memory, page, item, basedOn, revision, by };
        const stored = tx.emit(
          PageItemChanged,
          input.kind === "put"
            ? {
                ...change,
                kind: "put",
                note: input.note,
                position: input.position,
                ...(input.context === undefined ? {} : { context: input.context }),
              }
            : { ...change, kind: "remove" },
        );
        const atSeq = Number(stored.seq);

        if (input.kind === "put") {
          tx.insert(memoryPageItemsTable)
            .values({
              memory,
              page,
              item,
              note: input.note,
              position: input.position,
              context: input.context ?? null,
            })
            .onConflictDoUpdate({
              target: [memoryPageItemsTable.memory, memoryPageItemsTable.page, memoryPageItemsTable.item],
              set: {
                note: input.note,
                position: input.position,
                context: input.context ?? null,
              },
            })
            .run();
        } else {
          tx.delete(memoryPageItemsTable)
            .where(and(eq(memoryPageItemsTable.memory, memory), eq(memoryPageItemsTable.page, page), eq(memoryPageItemsTable.item, item)))
            .run();
        }

        tx.update(memoryPagesTable)
          .set({ revision, byJson: JSON.stringify(by), seq: atSeq })
          .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, page)))
          .run();
        snapshotPageRevision(tx.client, memory, page, atSeq);
        reindexPageFts(tx.client, tx.sqlite, memory, page);
        bumpChanges(tx.client, memory);
        const result = { page, revision };
        saveOp(tx.client, String(ctx.operationId), opKind, result);
        return result;
      });
    };

    api.action(
      action(memoryPageItemPut, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => changePageItem(ctx, { ...input, kind: "put" }),
      }),
    );

    api.action(
      action(memoryPageItemRemove, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => changePageItem(ctx, { ...input, kind: "remove" }),
      }),
    );

    api.action(
      action(memoryBatchCommit, {
        recovery: "repeat-with-key",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          const bound = bind(ctx.caller);
          if (bound?.kind !== "owner") {
            throw new MemoryRefusal("not-owner", "only the owner may commit a memory batch");
          }
          const principal =
            ctx.caller.kind === "client" && ctx.caller.principal !== undefined
              ? ctx.caller.principal.kind === "owner"
                ? "owner"
                : stableJson(ctx.caller.principal)
              : addressText(bound);
          const memory = input.memory;
          const by: TurnAuthor = owner;

          return ctx.db.transaction((tx) => {
            // 1. Idempotency receipt lookup by (principal, memory, operation).
            const existingReceipt = tx
              .select()
              .from(memoryBatchReceiptsTable)
              .where(
                and(
                  eq(memoryBatchReceiptsTable.principal, principal),
                  eq(memoryBatchReceiptsTable.memory, memory),
                  eq(memoryBatchReceiptsTable.operation, input.operation),
                ),
              )
              .get();
            if (existingReceipt !== undefined) {
              if (existingReceipt.payloadHash === input.payloadHash) {
                return JSON.parse(existingReceipt.receiptJson) as BatchCommitReceipt;
              }
              throw new MemoryRefusal(
                "idempotency-conflict",
                `operation ${input.operation} was already committed with a different payloadHash`,
              );
            }

            // 2. Atomic CAS check across all expected note and page revisions.
            const staleIds: string[] = [];
            for (const exp of input.expected) {
              if (exp.kind === "note") {
                const row = tx
                  .select({ status: memoryNotesTable.status, revision: memoryNotesTable.revision })
                  .from(memoryNotesTable)
                  .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, exp.id)))
                  .get();
                if (exp.rev === null) {
                  if (row !== undefined) staleIds.push(exp.id);
                } else if (row === undefined || row.status !== "live" || row.revision !== exp.rev) {
                  staleIds.push(exp.id);
                }
              } else {
                const row = tx
                  .select({ revision: memoryPagesTable.revision })
                  .from(memoryPagesTable)
                  .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, exp.id)))
                  .get();
                if (exp.rev === null) {
                  if (row !== undefined) staleIds.push(exp.id);
                } else if (row === undefined || row.revision !== exp.rev) {
                  staleIds.push(exp.id);
                }
              }
            }
            if (staleIds.length > 0) {
              const uniqueStale = [...new Set(staleIds)];
              throw new MemoryRefusal(
                "stale-batch",
                `stale expected revisions: ${uniqueStale.join(", ")}`,
                { staleIds: uniqueStale },
              );
            }

            // 3. Apply all mutations atomically in order using memory's domain logic.
            const tempToNote = new Map<string, NoteId>();
            const created: Array<{ temp: string; note: NoteId }> = [];
            const versions = new Map<string, { kind: "note" | "page"; id: string; rev: number }>();

            for (let idx = 0; idx < input.mutations.length; idx++) {
              const mut = input.mutations[idx]!;
              if (mut.kind === "note.create") {
                if (tempToNote.has(mut.temp)) {
                  throw new MemoryRefusal("invalid-batch", `duplicate temp note id "${mut.temp}" in batch`);
                }
                const liveNotes = tx
                  .select({ note: memoryNotesTable.note, text: memoryNotesTable.text, project: memoryNotesTable.project })
                  .from(memoryNotesTable)
                  .where(
                    and(
                      eq(memoryNotesTable.memory, memory),
                      eq(memoryNotesTable.status, "live"),
                      eq(memoryNotesTable.about, mut.about),
                    ),
                  )
                  .all();
                const duplicate = liveNotes.find(
                  (one) => (one.project ?? undefined) === input.project && same(one.text, mut.text),
                );
                if (duplicate !== undefined) {
                  throw new MemoryRefusal(
                    "stale-batch",
                    `matching live note ${duplicate.note} already exists in ${memory}`,
                    { staleIds: [duplicate.note] },
                  );
                }
                let candidateNote = noteIdOf(`${input.operation}:batch:${mut.temp}`);
                let salt = 0;
                while (
                  tx
                    .select({ note: memoryNotesTable.note })
                    .from(memoryNotesTable)
                    .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, candidateNote)))
                    .get() !== undefined
                ) {
                  salt += 1;
                  candidateNote = noteIdOf(`${input.operation}:batch:${mut.temp}:${salt}`);
                }
                const source: NoteSource = { kind: "record", record: mut.sourceRecord };
                const stored = tx.emit(NoteWritten, {
                  memory,
                  note: candidateNote,
                  about: mut.about,
                  ...(input.project === undefined ? {} : { project: input.project }),
                  source,
                  by,
                });
                const atSeq = Number(stored.seq);
                const atMs = Number(stored.at);
                const row = {
                  memory,
                  note: candidateNote,
                  text: mut.text,
                  detail: null,
                  about: mut.about,
                  project: input.project ?? null,
                  sourceJson: JSON.stringify(source),
                  byJson: JSON.stringify(by),
                  status: "live",
                  confirmed: 0,
                  sources: 1,
                  top: 0,
                  pinned: 0,
                  revision: 1,
                  changed: atMs,
                  written: atSeq,
                  seq: atSeq,
                  mergedInto: null,
                };
                tx.insert(memoryNotesTable).values(row).run();
                tx.insert(memoryNoteSourcesTable)
                  .values({ memory, note: candidateNote, sourceKey: sourceKey(source, by) })
                  .onConflictDoNothing()
                  .run();
                snapshotNoteRevision(tx.client, row);
                upsertFts(tx.sqlite, memory, "note", candidateNote, input.project, mut.text);
                bumpChanges(tx.client, memory);
                tempToNote.set(mut.temp, candidateNote);
                created.push({ temp: mut.temp, note: candidateNote });
                versions.set(`note:${candidateNote}`, { kind: "note", id: candidateNote, rev: 1 });
              } else if (mut.kind === "note.correct") {
                const existing = tx
                  .select()
                  .from(memoryNotesTable)
                  .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, mut.note)))
                  .get();
                if (existing === undefined) {
                  throw new MemoryRefusal("no-note", `the memory of ${memory} has no note ${mut.note}`);
                }
                if (existing.status === "erased") {
                  throw new MemoryRefusal("erased", `the note ${mut.note} was erased`);
                }
                if (existing.status !== "live") {
                  throw new MemoryRefusal("stale-batch", `the note ${mut.note} is no longer live`, {
                    staleIds: [mut.note],
                  });
                }
                if (input.project !== undefined && existing.project !== null && existing.project !== input.project) {
                  throw new MemoryRefusal(
                    "invalid-batch",
                    `note ${mut.note} belongs to project ${existing.project}, not ${input.project}`,
                  );
                }
                const source: NoteSource = { kind: "record", record: mut.sourceRecord };
                const stored = tx.emit(NoteCorrected, {
                  memory,
                  note: mut.note,
                  by,
                });
                const revision = existing.revision + 1;
                const updated = {
                  ...existing,
                  text: mut.text,
                  // Preserve existing private detail across batch revisions.
                  detail: existing.detail,
                  sourceJson: JSON.stringify(source),
                  byJson: JSON.stringify(by),
                  sources: 1,
                  top: existing.pinned !== 0 && existing.top !== 0 ? 1 : 0,
                  revision,
                  confirmed: 0,
                  seq: Number(stored.seq),
                  changed: Number(stored.at),
                };
                tx.update(memoryNotesTable)
                  .set({
                    text: updated.text,
                    detail: updated.detail,
                    sourceJson: updated.sourceJson,
                    byJson: updated.byJson,
                    sources: updated.sources,
                    top: updated.top,
                    revision: updated.revision,
                    confirmed: updated.confirmed,
                    seq: updated.seq,
                    changed: updated.changed,
                  })
                  .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, mut.note)))
                  .run();
                tx.delete(memoryNoteSourcesTable)
                  .where(and(eq(memoryNoteSourcesTable.memory, memory), eq(memoryNoteSourcesTable.note, mut.note)))
                  .run();
                tx.insert(memoryNoteSourcesTable)
                  .values({ memory, note: mut.note, sourceKey: sourceKey(source, by) })
                  .run();
                snapshotNoteRevision(tx.client, updated);
                upsertFts(tx.sqlite, memory, "note", mut.note, updated.project, `${updated.text}\n${updated.detail ?? ""}`);
                reindexPagesReferencingNote(tx.client, tx.sqlite, memory, mut.note);
                bumpChanges(tx.client, memory);
                versions.set(`note:${mut.note}`, { kind: "note", id: mut.note, rev: revision });
              } else if (mut.kind === "note.retract") {
                const existing = tx
                  .select()
                  .from(memoryNotesTable)
                  .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, mut.note)))
                  .get();
                if (existing === undefined) {
                  throw new MemoryRefusal("no-note", `the memory of ${memory} has no note ${mut.note}`);
                }
                if (existing.status === "erased") {
                  throw new MemoryRefusal("erased", `the note ${mut.note} was erased`);
                }
                if (existing.status !== "live") {
                  throw new MemoryRefusal("stale-batch", `the note ${mut.note} is no longer live`, {
                    staleIds: [mut.note],
                  });
                }
                if (input.project !== undefined && existing.project !== null && existing.project !== input.project) {
                  throw new MemoryRefusal(
                    "invalid-batch",
                    `note ${mut.note} belongs to project ${existing.project}, not ${input.project}`,
                  );
                }
                const stored = tx.emit(NoteRetracted, {
                  memory,
                  note: mut.note,
                  reason: mut.reason,
                  by,
                });
                const updated = {
                  ...existing,
                  status: "retracted",
                  top: 0,
                  seq: Number(stored.seq),
                  changed: Number(stored.at),
                };
                tx.update(memoryNotesTable)
                  .set({ status: "retracted", top: 0, seq: updated.seq, changed: updated.changed })
                  .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, mut.note)))
                  .run();
                snapshotNoteRevision(tx.client, updated);
                deleteFts(tx.sqlite, memory, "note", mut.note);
                reindexPagesReferencingNote(tx.client, tx.sqlite, memory, mut.note);
                bumpChanges(tx.client, memory);
                versions.set(`note:${mut.note}`, { kind: "note", id: mut.note, rev: existing.revision });
              } else if (mut.kind === "page.create") {
                const existing = tx
                  .select({ page: memoryPagesTable.page })
                  .from(memoryPagesTable)
                  .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, mut.page)))
                  .get();
                if (existing !== undefined) {
                  throw new MemoryRefusal("stale-batch", `the page ${mut.page} already exists`, {
                    staleIds: [mut.page],
                  });
                }
                const stored = tx.emit(PageWritten, {
                  basedOn: 0,
                  memory,
                  page: mut.page,
                  title: mut.title,
                  ...(input.project === undefined ? {} : { project: input.project }),
                  revision: 1,
                  by,
                });
                const atSeq = Number(stored.seq);
                tx.insert(memoryPagesTable)
                  .values({
                    memory,
                    page: mut.page,
                    title: mut.title,
                    project: input.project ?? null,
                    revision: 1,
                    byJson: JSON.stringify(by),
                    seq: atSeq,
                  })
                  .run();
                snapshotPageRevision(tx.client, memory, mut.page, atSeq);
                reindexPageFts(tx.client, tx.sqlite, memory, mut.page);
                bumpChanges(tx.client, memory);
                versions.set(`page:${mut.page}`, { kind: "page", id: mut.page, rev: 1 });
              } else if (mut.kind === "item.put") {
                const currentPage = tx
                  .select()
                  .from(memoryPagesTable)
                  .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, mut.page)))
                  .get();
                if (currentPage === undefined) {
                  throw new MemoryRefusal("no-page", `the memory of ${memory} has no page ${mut.page}`);
                }
                if (
                  input.project !== undefined &&
                  currentPage.project !== null &&
                  currentPage.project !== input.project
                ) {
                  throw new MemoryRefusal(
                    "invalid-batch",
                    `page ${mut.page} belongs to project ${currentPage.project}, not ${input.project}`,
                  );
                }
                let resolvedNote: NoteId;
                const mapped = tempToNote.get(mut.noteOrTemp);
                if (mapped !== undefined) {
                  resolvedNote = mapped;
                } else {
                  const parsedNote = NoteIdSchema.safeParse(mut.noteOrTemp);
                  if (!parsedNote.success) {
                    throw new MemoryRefusal(
                      "invalid-batch",
                      `unknown temp id or invalid note id "${mut.noteOrTemp}" in item.put`,
                    );
                  }
                  resolvedNote = parsedNote.data;
                }
                const noteRow = tx
                  .select({ status: memoryNotesTable.status, project: memoryNotesTable.project })
                  .from(memoryNotesTable)
                  .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, resolvedNote)))
                  .get();
                if (noteRow === undefined) {
                  throw new MemoryRefusal("no-note", `the memory of ${memory} has no note ${resolvedNote}`);
                }
                if (noteRow.status === "erased") {
                  throw new MemoryRefusal("erased", `the note ${resolvedNote} was erased`);
                }
                if (noteRow.status !== "live") {
                  throw new MemoryRefusal("stale-batch", `the note ${resolvedNote} no longer holds`, {
                    staleIds: [resolvedNote],
                  });
                }
                if (input.project !== undefined && noteRow.project !== null && noteRow.project !== input.project) {
                  throw new MemoryRefusal(
                    "invalid-batch",
                    `note ${resolvedNote} belongs to project ${noteRow.project}, not ${input.project}`,
                  );
                }
                const basedOn = currentPage.revision;
                const revision = basedOn + 1;
                const stored = tx.emit(PageItemChanged, {
                  kind: "put",
                  memory,
                  page: mut.page,
                  item: mut.item,
                  note: resolvedNote,
                  position: mut.position,
                  ...(mut.context === undefined ? {} : { context: mut.context }),
                  basedOn,
                  revision,
                  by,
                });
                const atSeq = Number(stored.seq);
                tx.insert(memoryPageItemsTable)
                  .values({
                    memory,
                    page: mut.page,
                    item: mut.item,
                    note: resolvedNote,
                    position: mut.position,
                    context: mut.context ?? null,
                  })
                  .onConflictDoUpdate({
                    target: [memoryPageItemsTable.memory, memoryPageItemsTable.page, memoryPageItemsTable.item],
                    set: {
                      note: resolvedNote,
                      position: mut.position,
                      context: mut.context ?? null,
                    },
                  })
                  .run();
                tx.update(memoryPagesTable)
                  .set({ revision, byJson: JSON.stringify(by), seq: atSeq })
                  .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, mut.page)))
                  .run();
                snapshotPageRevision(tx.client, memory, mut.page, atSeq);
                reindexPageFts(tx.client, tx.sqlite, memory, mut.page);
                bumpChanges(tx.client, memory);
                versions.set(`page:${mut.page}`, { kind: "page", id: mut.page, rev: revision });
              } else {
                const currentPage = tx
                  .select()
                  .from(memoryPagesTable)
                  .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, mut.page)))
                  .get();
                if (currentPage === undefined) {
                  throw new MemoryRefusal("no-page", `the memory of ${memory} has no page ${mut.page}`);
                }
                if (
                  input.project !== undefined &&
                  currentPage.project !== null &&
                  currentPage.project !== input.project
                ) {
                  throw new MemoryRefusal(
                    "invalid-batch",
                    `page ${mut.page} belongs to project ${currentPage.project}, not ${input.project}`,
                  );
                }
                const itemRow = tx
                  .select({ item: memoryPageItemsTable.item })
                  .from(memoryPageItemsTable)
                  .where(
                    and(
                      eq(memoryPageItemsTable.memory, memory),
                      eq(memoryPageItemsTable.page, mut.page),
                      eq(memoryPageItemsTable.item, mut.item),
                    ),
                  )
                  .get();
                if (itemRow === undefined) {
                  throw new MemoryRefusal("no-page-item", `the page ${mut.page} has no item ${mut.item}`);
                }
                const basedOn = currentPage.revision;
                const revision = basedOn + 1;
                const stored = tx.emit(PageItemChanged, {
                  kind: "remove",
                  memory,
                  page: mut.page,
                  item: mut.item,
                  basedOn,
                  revision,
                  by,
                });
                const atSeq = Number(stored.seq);
                tx.delete(memoryPageItemsTable)
                  .where(
                    and(
                      eq(memoryPageItemsTable.memory, memory),
                      eq(memoryPageItemsTable.page, mut.page),
                      eq(memoryPageItemsTable.item, mut.item),
                    ),
                  )
                  .run();
                tx.update(memoryPagesTable)
                  .set({ revision, byJson: JSON.stringify(by), seq: atSeq })
                  .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, mut.page)))
                  .run();
                snapshotPageRevision(tx.client, memory, mut.page, atSeq);
                reindexPageFts(tx.client, tx.sqlite, memory, mut.page);
                bumpChanges(tx.client, memory);
                versions.set(`page:${mut.page}`, { kind: "page", id: mut.page, rev: revision });
              }
            }

            // 4. Emit commit marker and store durable idempotent receipt in the same transaction.
            const receiptId = `rcpt-${createHash("sha256")
              .update(`${principal}:${memory}:${input.operation}:${input.payloadHash}`)
              .digest("hex")
              .slice(0, 16)}`;
            const marker = tx.emit(BatchCommitted, {
              memory,
              operation: input.operation,
              payloadHash: input.payloadHash,
              receiptId,
              ...(input.project === undefined ? {} : { project: input.project }),
              createdCount: created.length,
              mutationCount: input.mutations.length,
              by,
            });
            const receipt: BatchCommitReceipt = {
              operation: input.operation,
              payloadHash: input.payloadHash,
              receiptId,
              seq: Number(marker.seq),
              created,
              versions: [...versions.values()],
            };
            tx.insert(memoryBatchReceiptsTable)
              .values({
                principal,
                memory,
                operation: input.operation,
                payloadHash: input.payloadHash,
                receiptJson: JSON.stringify(receipt),
                seq: receipt.seq,
                createdAt: Number(marker.at),
              })
              .run();
            return receipt;
          });
        },
      }),
    );

    api.action(
      action(memoryPageGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input, ctx) => {
          const { memory } = reach(ctx, input.memory);
          if (input.item !== undefined && input.cursor !== undefined) {
            throw new ValidationError("item and cursor cannot be combined");
          }
          const pageLimit = input.limit ?? 20;
          const filterHash = hashCursorFilter({ memory, page: input.page, at: input.at ?? null });
          let pinnedAt = input.at;
          let afterCursor: readonly [number, string] | undefined;
          if (input.cursor !== undefined) {
            const decoded = decodeCursor(input.cursor, {
              action: "memory.page.get",
              filterHash,
              keySchema: PAGE_GET_CURSOR_KEY,
            });
            afterCursor = decoded.key;
            if (typeof decoded.snapshot === "number") pinnedAt = decoded.snapshot;
          }
          const snapshotAt = pinnedAt ?? Number(journal().last());
          const found = readPage(api.db, memory, input.page, pinnedAt);
          if (found === undefined) throw new MemoryRefusal("no-page", `the memory of ${memory} has no page ${input.page}`);

          if (input.item !== undefined) {
            const matched = found.items.find((one) => one.item === input.item);
            if (matched === undefined) {
              throw new MemoryRefusal("no-page-item", `the page ${input.page} has no item ${input.item}`);
            }
            return { ...found, items: [matched] };
          }

          const remaining =
            afterCursor === undefined
              ? found.items
              : found.items.filter(
                  (one) =>
                    one.position > afterCursor[0] ||
                    (one.position === afterCursor[0] && one.item > afterCursor[1]),
                );
          const hasMore = remaining.length > pageLimit;
          const items = remaining.slice(0, pageLimit);
          const last = items.at(-1);
          return {
            ...found,
            items,
            ...(hasMore && last !== undefined
              ? {
                  nextCursor: encodeCursor({
                    a: "memory.page.get",
                    f: filterHash,
                    s: snapshotAt,
                    k: [last.position, last.item],
                  }),
                  hasMore: true as const,
                }
              : {}),
          };
        },
      }),
    );

    api.action(
      action(memoryPageList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input, ctx) => {
          const { memory } = reach(ctx, input.memory);
          const pageLimit = input.limit ?? 20;
          const filterHash = hashCursorFilter({ memory, project: input.project ?? null });
          const afterPage =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: "memory.page.list",
                  filterHash,
                  keySchema: PAGE_LIST_CURSOR_KEY,
                }).key;
          const rows = api.db.client
            .select()
            .from(memoryPagesTable)
            .where(eq(memoryPagesTable.memory, memory))
            .orderBy(asc(memoryPagesTable.page))
            .all();
          const matching: PageSummary[] = rows
            .filter((row) => holdsFor(row.project ?? undefined, input.project))
            .filter((row) => afterPage === undefined || row.page > afterPage)
            .map((row) => ({
              page: row.page as PageName,
              title: row.title,
              ...(row.project === null ? {} : { project: row.project }),
              revision: row.revision,
            }));
          const hasMore = matching.length > pageLimit;
          const pages = matching.slice(0, pageLimit);
          const last = pages.at(-1);
          return {
            memory,
            pages,
            ...(hasMore && last !== undefined
              ? {
                  nextCursor: encodeCursor({
                    a: "memory.page.list",
                    f: filterHash,
                    k: last.page,
                  }),
                  hasMore: true as const,
                }
              : {}),
          };
        },
      }),
    );

    const searchTieBreak = (a: SearchHit, b: SearchHit): number =>
      b.seq - a.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

    api.action(
      action(memorySearch, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input, ctx) => {
          const { memory } = reach(ctx, input.memory);
          const searchLimit = input.limit ?? 10;
          const filter = { kind: input.kind, about: input.about };
          if (input.at === undefined) {
            const candidateKinds: Array<"note" | "page" | "session"> | undefined =
              input.about !== undefined
                ? input.kind === undefined || input.kind === "note"
                  ? ["note"]
                  : []
                : input.kind !== undefined
                  ? [input.kind]
                  : undefined;
            if (candidateKinds !== undefined && candidateKinds.length === 0) {
              return { memory, hits: [] };
            }
            // Fast indexed candidate retrieval via SQLite FTS5 (`memory_search_fts`).
            const candidates = queryFtsCandidates(api.db.sqlite, memory, input.query, candidateKinds);
            if (candidates.length === 0) return { memory, hits: [] };

            const noteIds = new Set<string>();
            const pageNames = new Set<string>();
            const digestTurns = new Set<string>();
            for (const c of candidates) {
              if (c.kind === "note") noteIds.add(c.entityId);
              else if (c.kind === "page") pageNames.add(c.entityId);
              else digestTurns.add(c.entityId);
            }

            const matchedPages: PageView[] = [];
            for (const pageName of pageNames) {
              const view = readPage(api.db, memory, pageName as PageName);
              if (view !== undefined) {
                matchedPages.push(view);
                // Ensure notes referenced by matched pages are hydrated for exact project filtering.
                for (const item of view.items) noteIds.add(item.note);
              }
            }

            const matchedNotes: NoteView[] =
              noteIds.size === 0
                ? []
                : api.db.client
                    .select()
                    .from(memoryNotesTable)
                    .where(
                      and(
                        eq(memoryNotesTable.memory, memory),
                        eq(memoryNotesTable.status, "live"),
                        inArray(memoryNotesTable.note, [...noteIds]),
                      ),
                    )
                    .orderBy(asc(memoryNotesTable.written))
                    .all()
                    .map(decodeNoteRow);

            const matchedDigests: ReadDigest[] =
              digestTurns.size === 0
                ? []
                : readDigestsFromDb(api.db, memory, limits.sessions).filter((digest) => digestTurns.has(digest.turn));

            const found = rank(
              input.query,
              searchable(matchedNotes, matchedPages, matchedDigests, input.project, filter),
              searchLimit,
              searchTieBreak,
            );
            return { memory, hits: found.map(({ value, score }) => ({ ...value, score })) };
          }

          const notes = readNotes(api.db, memory, input.at);
          const pages = readPages(api.db, memory, input.at);
          const digests = readDigestsFromDb(api.db, memory, limits.sessions, input.at);
          const found = rank(
            input.query,
            searchable(notes, pages, digests, input.project, filter),
            searchLimit,
            searchTieBreak,
          );
          return { memory, hits: found.map(({ value, score }) => ({ ...value, score })) };
        },
      }),
    );

    /** Put a note in or out of the top layer by hand. */
    const place = (ctx: ActionContext, named: MemoryName | undefined, note: NoteId, top: boolean) => {
      const { memory, by } = reach(ctx, named);
      return ctx.db.transaction((tx) => {
        const existing = tx
          .select()
          .from(memoryNotesTable)
          .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, note)))
          .get();
        if (existing === undefined) throw new MemoryRefusal("no-note", `the memory of ${memory} has no note ${note}`);
        if (existing.status === "erased") throw new MemoryRefusal("erased", `the note ${note} was erased`);
        if (existing.status !== "live") throw new MemoryRefusal("no-note", `the note ${note} no longer holds`);
        const isTop = existing.top !== 0;
        const isPinned = existing.pinned !== 0;
        if (isTop !== top || !isPinned) {
          const stored = tx.emit(top ? NoteLifted : NoteDropped, { memory, note, by });
          const updated = { ...existing, top: top ? 1 : 0, pinned: 1, seq: Number(stored.seq), changed: Number(stored.at) };
          tx.update(memoryNotesTable)
            .set({ top: updated.top, pinned: 1, seq: updated.seq, changed: updated.changed })
            .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, note)))
            .run();
          snapshotNoteRevision(tx.client, updated);
          bumpChanges(tx.client, memory);
        }
        return { note, top };
      });
    };

    api.action(
      action(memoryLift, { recovery: "repeat", effect: "record", world: "niwa", idempotent: true, run: (input, ctx) => place(ctx, input.memory, input.note, true) }),
    );
    api.action(
      action(memoryDrop, { recovery: "repeat", effect: "record", world: "niwa", idempotent: true, run: (input, ctx) => place(ctx, input.memory, input.note, false) }),
    );

    api.action(
      action(memoryTop, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input, ctx) => {
          const { memory } = reach(ctx, input.memory);
          const layer = topLayer(readNotes(api.db, memory), input.project, limits.top);
          return {
            memory,
            text: layer.text,
            left: layer.left,
            ...(input.includeNotes === true ? { notes: layer.notes } : {}),
          };
        },
      }),
    );

    /** The directory the session attached to an agent last works in. */
    const attachedLast = (agent: string): string | undefined => {
      const latest = journal()
        .find({ type: recordTypeName(AgentAttached.name), field: "agent", equals: agent })
        .at(-1);
      const parsed = latest === undefined ? undefined : AgentAttached.schema.safeParse(latest.data);
      return directoryOf(parsed?.success === true ? parsed.data.cwd : undefined);
    };

    /**
     * The directory a session was attached to an agent in when the record at `before` was written: its latest
     * attachment up to there, none when it was attached to another agent since, or let go of.
     */
    const attachedAt = (agent: string, session: string, before: number): string | undefined => {
      let attached: { agent: string; cwd: string } | undefined;
      const events = [
        ...journal().find({ type: recordTypeName(AgentAttached.name), field: "session", equals: session }),
        ...journal().find({ type: recordTypeName(AgentDetached.name), field: "session", equals: session }),
      ].sort((a, b) => Number(a.seq) - Number(b.seq));
      for (const stored of events) {
        if (Number(stored.seq) >= before) break;
        const was = dataAs(stored, AgentAttached);
        if (was !== undefined && was.session === session) attached = { agent: was.agent, cwd: was.cwd };
        const gone = dataAs(stored, AgentDetached);
        if (gone !== undefined && gone.session === session && gone.agent === attached?.agent) attached = undefined;
      }
      return attached?.agent === agent ? directoryOf(attached.cwd) : undefined;
    };

    // The digests of attached sessions reach the memory of their agent: where the digest is, not a copy.
    api.on(SessionDigestTaken, { id: "digest-intake", from: "start", concurrency: { by: turn => turn.agent } }, async (turn, ctx, told) => {
      if (turn.source?.kind !== "session-digest") return;
      const project = attachedAt(turn.agent, turn.source.session, Number(told.seq));
      await ctx.call(
        memoryRecordRef,
        {
          kind: "digest",
          data: {
            memory: turn.agent,
            turn: turn.turn,
            record: String(told.id),
            session: turn.source.session,
            ...(turn.source.from === undefined ? {} : { from: turn.source.from }),
            upto: turn.source.upto,
            ...(project === undefined ? {} : { project }),
          },
        },
      );
      const changes =
        api.db.client
          .select({ changes: memoryMetaTable.changes })
          .from(memoryMetaTable)
          .where(eq(memoryMetaTable.memory, turn.agent))
          .get()?.changes ?? 0;
      if (changes >= limits.consolidateEvery) await ctx.call(memoryConsolidate, { memory: turn.agent });
    });

    // The same top layer, in the briefing and in the prompt a new session of the agent starts with.
    api.offer(AGENT_BRIEFING, { title: "What it remembers", action: memoryBrief.name });
    api.offer(AGENT_PROMPT_SECTION, { id: "top", action: memoryBrief.name });
    api.action(
      action(memoryBrief, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          const { memory } = reach(ctx, input.agent);
          const got = await ctx.step.outcome(agentGet, { agent: input.agent });
          const project = directoryOf(got.status === "completed" ? got.value.definition.project?.cwd : undefined) ?? attachedLast(input.agent);
          return { text: topLayer(readNotes(api.db, memory), project, limits.top).text };
        },
      }),
    );

    const planConsolidation = (client: DrizzleDb, memory: MemoryName) => {
      const notes = client
        .select()
        .from(memoryNotesTable)
        .where(eq(memoryNotesTable.memory, memory))
        .orderBy(asc(memoryNotesTable.written))
        .all()
        .map(decodeNoteRow);
      const sourceRows = client
        .select()
        .from(memoryNoteSourcesTable)
        .where(eq(memoryNoteSourcesTable.memory, memory))
        .all();
      const sourcesByNote = new Map<string, Set<string>>();
      for (const row of sourceRows) {
        const set = sourcesByNote.get(row.note) ?? new Set<string>();
        set.add(row.sourceKey);
        sourcesByNote.set(row.note, set);
      }
      return consolidate(notes, limits, clock(), (note, merged) => {
        const all = new Set(sourcesByNote.get(note.note));
        for (const one of merged) for (const key of sourcesByNote.get(one.note) ?? []) all.add(key);
        return Math.max(all.size, 1);
      });
    };

    type FullConsolidation = {
      memory: MemoryName;
      merged: Array<{ note: NoteId; into: NoteId }>;
      lifted: NoteId[];
      dropped: NoteId[];
      retired: NoteId[];
    };

    const formatConsolidationPage = (
      full: FullConsolidation,
      receiptId: string,
      opts: { section?: ConsolidateSection; offset?: number; overviewStart?: number; limit: number },
    ): z.output<typeof memoryConsolidate.output> => {
      const counts = {
        merged: full.merged.length,
        lifted: full.lifted.length,
        dropped: full.dropped.length,
        retired: full.retired.length,
      };
      const filterHash = hashCursorFilter({ memory: full.memory });
      if (opts.section !== undefined) {
        const offset = opts.offset ?? 0;
        const list = full[opts.section];
        const end = offset + opts.limit;
        let nextKey:
          | [ConsolidateSection, number]
          | [ConsolidateSection, number, number]
          | undefined;
        if (end < list.length) {
          nextKey = opts.overviewStart !== undefined ? [opts.section, end, opts.overviewStart] : [opts.section, end];
        } else if (opts.overviewStart !== undefined) {
          const nextSection = CONSOLIDATE_SECTIONS.slice(CONSOLIDATE_SECTIONS.indexOf(opts.section) + 1).find(
            (sec) => full[sec].length > opts.overviewStart!,
          );
          if (nextSection !== undefined) {
            nextKey = [nextSection, opts.overviewStart, opts.overviewStart];
          }
        }
        return {
          memory: full.memory,
          counts,
          merged: opts.section === "merged" ? full.merged.slice(offset, end) : [],
          lifted: opts.section === "lifted" ? full.lifted.slice(offset, end) : [],
          dropped: opts.section === "dropped" ? full.dropped.slice(offset, end) : [],
          retired: opts.section === "retired" ? full.retired.slice(offset, end) : [],
          ...(nextKey !== undefined
            ? {
                nextCursor: encodeCursor({
                  a: "memory.consolidate",
                  f: filterHash,
                  s: receiptId,
                  k: nextKey,
                }),
                hasMore: true as const,
              }
            : {}),
        };
      }
      const overflow = CONSOLIDATE_SECTIONS.find((sec) => full[sec].length > opts.limit);
      return {
        memory: full.memory,
        counts,
        merged: full.merged.slice(0, opts.limit),
        lifted: full.lifted.slice(0, opts.limit),
        dropped: full.dropped.slice(0, opts.limit),
        retired: full.retired.slice(0, opts.limit),
        ...(overflow !== undefined
          ? {
              nextCursor: encodeCursor({
                a: "memory.consolidate",
                f: filterHash,
                s: receiptId,
                k: [overflow, opts.limit, opts.limit],
              }),
              hasMore: true as const,
            }
          : {}),
      };
    };

    api.action(
      action(memoryConsolidate, {
        // A consolidation made again finds its work done: it is planned from the memory as it stands.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const { memory } = reach(ctx, input.memory);
          const pageLimit = input.limit ?? 10;

          if (input.cursor !== undefined) {
            const decoded = decodeCursor(input.cursor, {
              action: "memory.consolidate",
              filterHash: hashCursorFilter({ memory }),
              keySchema: CONSOLIDATE_CURSOR_KEY,
            });
            const [cursorSection, cursorOffset, overviewStart] = decoded.key;
            const receiptId = typeof decoded.snapshot === "string" ? decoded.snapshot : "";
            const stored = receiptId.length === 0 ? undefined : readOp<FullConsolidation>(api.db.client, receiptId, "consolidate");
            if (stored === undefined || stored.memory !== memory) {
              throw new ValidationError("consolidation cursor references an unknown or expired receipt");
            }
            if (input.section !== undefined && input.section !== cursorSection) {
              return formatConsolidationPage(stored, receiptId, {
                section: input.section,
                offset: 0,
                limit: pageLimit,
              });
            }
            return formatConsolidationPage(stored, receiptId, {
              section: cursorSection,
              offset: cursorOffset,
              ...(input.section === undefined && overviewStart !== undefined ? { overviewStart } : {}),
              limit: pageLimit,
            });
          }

          const prior = readOp<FullConsolidation>(api.db.client, String(ctx.operationId), "consolidate");
          if (prior !== undefined) {
            return formatConsolidationPage(prior, String(ctx.operationId), {
              section: input.section,
              limit: pageLimit,
            });
          }
          const recorded = wrote(ctx, Consolidated, 2);
          if (recorded !== undefined) {
            const full: FullConsolidation = {
              memory: recorded.data.memory,
              merged: recorded.data.merged,
              lifted: recorded.data.lifted,
              dropped: recorded.data.dropped,
              retired: recorded.data.retired,
            };
            return formatConsolidationPage(full, String(ctx.operationId), {
              section: input.section,
              limit: pageLimit,
            });
          }

          const reader = journal();
          const openingSeq = reader.openingSeq === undefined ? undefined : Number(reader.openingSeq);

          // Finish any consolidation interrupted before this host opened, under its original operation id.
          const recovered = api.db.transaction((tx) => {
            const meta = tx.select().from(memoryMetaTable).where(eq(memoryMetaTable.memory, memory)).get();
            if (
              meta?.activeConsolidationOp !== null &&
              meta?.activeConsolidationOp !== undefined &&
              meta.activeConsolidationSeq !== null &&
              meta.activeConsolidationRecordId !== null &&
              openingSeq !== undefined &&
              meta.activeConsolidationSeq <= openingSeq
            ) {
              const operation = meta.activeConsolidationOp;
              if (meta.activeConsolidationRecordId === `${operation}/emit/1`) {
                const done = planConsolidation(tx.client, memory);
                const resultRecord = tx.emit(
                  Consolidated,
                  { memory, operation, ...done },
                  { id: recordId(`${operation}/emit/2`), links: [recordId(meta.activeConsolidationRecordId)] },
                );
                applyConsolidationToDb(tx.client, tx.sqlite, memory, done, Number(resultRecord.seq), Number(resultRecord.at));
                tx.update(memoryMetaTable)
                  .set({
                    changes: 0,
                    activeConsolidationOp: null,
                    activeConsolidationSeq: null,
                    activeConsolidationRecordId: null,
                  })
                  .where(eq(memoryMetaTable.memory, memory))
                  .run();
                const full: FullConsolidation = {
                  memory,
                  merged: done.merged,
                  lifted: done.lifted,
                  dropped: done.dropped,
                  retired: done.retired,
                };
                saveOp(tx.client, operation, "consolidate", full);
                return { operation, result: full };
              }
            }
            return undefined;
          });
          if (recovered !== undefined && recovered.operation === ctx.operationId) {
            return formatConsolidationPage(recovered.result, String(ctx.operationId), {
              section: input.section,
              limit: pageLimit,
            });
          }

          // Acquire exclusive consolidation lock and emit claim atomically in SQLite.
          await ctx.db.transaction((tx) => {
            const meta = tx.select().from(memoryMetaTable).where(eq(memoryMetaTable.memory, memory)).get();
            if (meta?.activeConsolidationOp !== null && meta?.activeConsolidationOp !== undefined) {
              throw new Error("a consolidation is already in progress");
            }
            const claimed = tx.emit(ConsolidationStarted, { memory, operation: ctx.operationId });
            tx.insert(memoryMetaTable)
              .values({
                memory,
                changes: 0,
                activeConsolidationOp: String(ctx.operationId),
                activeConsolidationSeq: Number(claimed.seq),
                activeConsolidationRecordId: String(claimed.id),
              })
              .onConflictDoUpdate({
                target: memoryMetaTable.memory,
                set: {
                  activeConsolidationOp: String(ctx.operationId),
                  activeConsolidationSeq: Number(claimed.seq),
                  activeConsolidationRecordId: String(claimed.id),
                },
              })
              .run();
          });

          const full = ctx.db.transaction((tx) => {
            const meta = tx.select().from(memoryMetaTable).where(eq(memoryMetaTable.memory, memory)).get();
            if (meta?.activeConsolidationOp !== String(ctx.operationId)) {
              throw new Error("the consolidation claim changed");
            }
            const done = planConsolidation(tx.client, memory);
            const stored = tx.emit(Consolidated, { memory, operation: ctx.operationId, ...done });
            applyConsolidationToDb(tx.client, tx.sqlite, memory, done, Number(stored.seq), Number(stored.at));
            tx.update(memoryMetaTable)
              .set({
                changes: 0,
                activeConsolidationOp: null,
                activeConsolidationSeq: null,
                activeConsolidationRecordId: null,
              })
              .where(eq(memoryMetaTable.memory, memory))
              .run();
            const result: FullConsolidation = { memory, ...done };
            saveOp(tx.client, String(ctx.operationId), "consolidate", result);
            return result;
          });
          return formatConsolidationPage(full, String(ctx.operationId), {
            section: input.section,
            limit: pageLimit,
          });
        },
      }),
    );

    /** Whom a context request is for: the address the caller speaks as, or the one a handler names. */
    const addresseeOf = (ctx: ActionContext, named: Address | undefined): Address => {
      const bound = bind(ctx.caller);
      if (bound !== undefined) {
        if (named !== undefined && stableJson(named) !== stableJson(bound)) {
          throw new MemoryRefusal("not-yours", `${addressText(bound)} asks for itself: a caller bound to an address names no other addressee`);
        }
        return bound;
      }
      if (ctx.caller.kind === "client") throw new MemoryRefusal("unbound", "the caller is not bound to an address, so it is told nothing");
      if (named === undefined) throw new MemoryRefusal("no-addressee", "name the addressee: whom the context is for");
      return named;
    };

    api.action(
      action(memoryContext, {
        // It reads, and may write that a note about the owner is wanted: written once for each note and address.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const reader = addresseeOf(ctx, input.for);
          const home = reader.kind === "owner" || (reader.kind === "agent" && reader.id === input.memory);
          let project: string | undefined;
          if (!home && reader.kind === "agent") {
            const got = await ctx.step.outcome(agentGet, { agent: reader.id });
            project = directoryOf(got.status === "completed" ? got.value.definition.project?.cwd : undefined);
          }
          const filterHash = hashCursorFilter({
            memory: input.memory,
            query: input.query,
            purpose: input.purpose,
            for: stableJson(reader),
            project: input.project ?? null,
          });
          let pinnedAt = input.at;
          let withheldOffset = 0;
          if (input.cursor !== undefined) {
            const decoded = decodeCursor(input.cursor, {
              action: "memory.context",
              filterHash,
              keySchema: CONTEXT_CURSOR_KEY,
            });
            if (typeof decoded.snapshot !== "number") {
              throw new ValidationError("context cursor is missing pinned snapshot");
            }
            if (input.at !== undefined && input.at !== decoded.snapshot) {
              throw new ValidationError("context cursor snapshot does not match requested at");
            }
            withheldOffset = decoded.key;
            pinnedAt = decoded.snapshot;
          }
          const at = pinnedAt ?? Number(journal().last());
          const allNotes = pinnedAt === undefined ? readNotes(api.db, input.memory) : readNotes(api.db, input.memory, pinnedAt);
          const who: Reader = home ? { kind: "home" } : { kind: "other", ...(project === undefined ? {} : { project }) };
          const holding = allNotes.filter((note) => holds(note) && holdsFor(note.project, input.project));
          const stands = holding.map((note) => ({
            note,
            standing: standing(note, who, readShareState(api.db, input.memory, note.note, note.revision, reader, input.purpose, pinnedAt)),
          }));
          const pageLimit = input.limit ?? 5;
          const includeDetail = input.includeDetail === true;
          // What backs a note is searched only for its own readers: a match on it would tell of it.
          const readable = stands.filter((one) => one.standing === "told").map(({ note }) => ({ text: home ? `${note.text}\n${note.detail ?? ""}` : note.text, value: note }));
          const items =
            input.cursor === undefined
              ? rank(input.query, readable, pageLimit).map(({ value }) => conclusion(value, who, includeDetail))
              : [];
          // The notes about the owner that match are ranked apart: they do not use up the room of what may be told.
          const aboutOwner = stands.filter((one) => one.standing === "private").map(({ note }) => ({ text: note.text, value: note }));
          const allPrivateMatched = rank(input.query, aboutOwner, Math.max(aboutOwner.length, 1)).map(({ value }) => value);
          const withheldEnd = withheldOffset + pageLimit;
          const matched = allPrivateMatched.slice(withheldOffset, withheldEnd);
          const withheldCount = allPrivateMatched.length;
          const hasMore = withheldEnd < withheldCount;
          const withheld: Withheld[] = [];
          const asks: NoteView[] = [];
          // An answer read again at its position or via cursor asks nobody: it says only whether the owner had been asked.
          const asking = input.at === undefined && input.cursor === undefined;
          for (const note of matched) {
            const share = readShareState(api.db, input.memory, note.note, note.revision, reader, input.purpose, pinnedAt);
            const status = share === "refused" ? "refused" : share === "asked" || (share === undefined && asking) ? "asked" : "not-asked";
            withheld.push({ note: note.note, reason: "about-the-owner", status });
            if (share === undefined && asking) asks.push(note);
          }
          // Made again after a cut, it writes what it wrote before, in the same order, and then what is still to ask.
          const recordShareWanted = (wanted: z.output<typeof ShareWanted.schema>) => {
            ctx.db.transaction((tx) => {
              const stored = tx.emit(ShareWanted, wanted);
              tx.insert(memorySharesTable)
                .values({
                  memory: wanted.memory,
                  note: wanted.note,
                  revision: wanted.revision,
                  forJson: stableJson(wanted.for),
                  purposeKey: purposeKeyOf(wanted.purpose),
                  state: "asked",
                  seq: Number(stored.seq),
                  wantedRecordId: String(stored.id),
                })
                .onConflictDoNothing()
                .run();
            });
          };
          const before: Array<z.output<typeof ShareWanted.schema>> = [];
          for (let n = 1, again = wrote(ctx, ShareWanted, n); again !== undefined; again = wrote(ctx, ShareWanted, ++n)) before.push(again.data);
          for (const wanted of before) recordShareWanted(wanted);
          for (const note of asks) {
            if (before.some((wanted) => wanted.note === note.note && wanted.revision === note.revision)) continue;
            recordShareWanted({ memory: input.memory, note: note.note, revision: note.revision, for: reader, purpose: input.purpose });
          }
          // A note erased while the answer was being written is not told.
          return {
            memory: agentAddress(input.memory),
            for: reader,
            at,
            items: items.filter((item) => readNote(api.db, input.memory, item.note)?.status !== "erased"),
            withheld,
            ...(withheldCount > 0 ? { withheldCount } : {}),
            ...(hasMore
              ? {
                  nextCursor: encodeCursor({
                    a: "memory.context",
                    f: filterHash,
                    s: at,
                    k: withheldEnd,
                  }),
                  hasMore: true as const,
                }
              : {}),
          };
        },
      }),
    );

    api.action(
      action(memoryShare, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        idempotent: true,
        run: (input, ctx) => {
          if (bind(ctx.caller)?.kind !== "owner") throw new MemoryRefusal("not-owner", "only the owner says whether a note about him may leave");
          return ctx.db.transaction((tx) => {
            const existing = tx
              .select()
              .from(memoryNotesTable)
              .where(and(eq(memoryNotesTable.memory, input.memory), eq(memoryNotesTable.note, input.note)))
              .get();
            if (existing === undefined) throw new MemoryRefusal("no-note", `the memory of ${input.memory} has no note ${input.note}`);
            if (existing.status === "erased") throw new MemoryRefusal("erased", `the note ${input.note} was erased`);
            const stored = tx.emit(ShareAnswered, {
              memory: input.memory,
              note: input.note,
              revision: existing.revision,
              for: input.for,
              ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
              allowed: input.allowed,
            });
            tx.insert(memorySharesTable)
              .values({
                memory: input.memory,
                note: input.note,
                revision: existing.revision,
                forJson: stableJson(input.for),
                purposeKey: purposeKeyOf(input.purpose),
                state: input.allowed ? "allowed" : "refused",
                seq: Number(stored.seq),
                wantedRecordId: null,
              })
              .onConflictDoNothing()
              .run();
            return { note: input.note, allowed: input.allowed };
          });
        },
      }),
    );

    type ShareTerminalEvent =
      | { readonly type: typeof RequestAnswered.name; readonly data: z.output<typeof RequestAnswered.schema> }
      | { readonly type: typeof RequestCancelledRecord.name; readonly data: z.output<typeof RequestCancelledRecord.schema> }
      | { readonly type: typeof RequestExpiredRecord.name; readonly data: z.output<typeof RequestExpiredRecord.schema> };

    const terminalShareEvent = (requestId: string): ShareTerminalEvent | undefined => {
      const reader = api.journal?.();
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

    const settlingShares = new Set<string>();
    const settleShare = async (event: ShareTerminalEvent, ctx: HandlerContext): Promise<void> => {
      if (!api.db.open || settlingShares.has(event.data.id)) return;
      const pending = api.db.client
        .select()
        .from(memoryPendingSharesTable)
        .where(eq(memoryPendingSharesTable.requestId, event.data.id))
        .get();
      if (pending === undefined) return;
      settlingShares.add(event.data.id);
      try {
        const decided = {
          memory: pending.memory as MemoryName,
          note: pending.note as NoteId,
          revision: pending.revision,
          for: JSON.parse(pending.forJson) as Address,
          ...(pending.purpose === null ? {} : { purpose: pending.purpose }),
        };
        if (event.type === RequestAnswered.name) {
          const answered = event.data as z.output<typeof RequestAnswered.schema>;
          await ctx.call(memoryRecordRef, {
            kind: "share-answered",
            data: { ...decided, allowed: isYes(answered.answer), request: answered.id },
          });
        } else {
          await ctx.call(memoryRecordRef, {
            kind: "share-answered",
            data: { ...decided, allowed: false, reason: "unanswered" },
          });
        }
        api.db.client
          .delete(memoryPendingSharesTable)
          .where(eq(memoryPendingSharesTable.requestId, event.data.id))
          .run();
      } finally {
        settlingShares.delete(event.data.id);
      }
    };

    // A note about the owner that is wanted is asked of him non-blockingly; its resolution is recorded reactively.
    api.on(ShareWanted, { id: "share-ask", concurrency: Number.POSITIVE_INFINITY }, async (wanted, ctx) => {
      const note = readNote(api.db, wanted.memory, wanted.note);
      // Changed since it was wanted: the next request asks for it as it is then.
      if (note === undefined || note.status !== "live" || note.revision !== wanted.revision) return;
      const asked = await ctx.outcome(requestAsk, {
        to: owner,
        answerPolicy: "owner-only",
        question: SHARE_QUESTION_NAME,
        from: agentAddress(wanted.memory),
        input: {
          kind: "confirm",
          title: `May ${addressText(wanted.for)} be told what ${addressText(agentAddress(wanted.memory))} remembers about you?`,
          detail: shareDetail({ memory: wanted.memory, note: wanted.note, revision: wanted.revision }, wanted.purpose),
          options: confirmOptions(),
        },
      });
      const decided = { memory: wanted.memory, note: wanted.note, revision: wanted.revision, for: wanted.for, purpose: wanted.purpose };
      if (asked.status !== "completed") {
        await ctx.call(memoryRecordRef, { kind: "share-answered", data: { ...decided, allowed: false, reason: "unanswered" } });
        return;
      }
      api.db.transaction((tx) => {
        tx.insert(memoryPendingSharesTable)
          .values({
            requestId: asked.value.id,
            memory: wanted.memory,
            note: wanted.note,
            revision: wanted.revision,
            forJson: JSON.stringify(wanted.for),
            purpose: wanted.purpose ?? null,
          })
          .onConflictDoNothing()
          .run();
      });
      const already = terminalShareEvent(asked.value.id);
      if (already !== undefined) await settleShare(already, ctx);
    });

    api.on(
      [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord],
      { id: "share-ask-resolved", concurrency: Number.POSITIVE_INFINITY },
      async (event, ctx) => {
        await settleShare(event as ShareTerminalEvent, ctx);
      },
    );

    // A question about a note that no longer holds as it was asked is closed.
    const closeStale = () => async (changed: { memory: MemoryName; note: NoteId }, ctx: HandlerContext) => {
      const note = readNote(api.db, changed.memory, changed.note);
      const pendingRows = api.db.open
        ? api.db.client
            .select()
            .from(memoryPendingSharesTable)
            .where(
              and(
                eq(memoryPendingSharesTable.memory, changed.memory),
                eq(memoryPendingSharesTable.note, changed.note),
              ),
            )
            .all()
        : [];
      const cancelled = new Set<string>();
      for (const pending of pendingRows) {
        if (note !== undefined && note.status === "live" && note.revision === pending.revision) continue;
        const asked = await ctx.outcome(requestGet, { id: pending.requestId as never });
        if (asked.status !== "completed" || asked.value.status !== "open") continue;
        await ctx.outcome(requestCancel, { id: pending.requestId as never, by: agentAddress(changed.memory), reason: "the note changed since it was asked" });
        cancelled.add(pending.requestId);
      }
      const wantedRows = api.db.client
        .select()
        .from(memorySharesTable)
        .where(
          and(
            eq(memorySharesTable.memory, changed.memory),
            eq(memorySharesTable.note, changed.note),
            eq(memorySharesTable.state, "asked"),
          ),
        )
        .orderBy(asc(memorySharesTable.seq))
        .all();
      for (const wanted of wantedRows) {
        if (wanted.wantedRecordId === null) continue;
        if (note !== undefined && note.status === "live" && note.revision === wanted.revision) continue;
        const found = await ctx.outcome(requestFind, { cause: wanted.wantedRecordId, question: SHARE_QUESTION_NAME });
        if (found.status !== "completed" || found.value.id === undefined || cancelled.has(found.value.id)) continue;
        const asked = await ctx.outcome(requestGet, { id: found.value.id });
        if (asked.status !== "completed" || asked.value.status !== "open") continue;
        await ctx.outcome(requestCancel, { id: found.value.id, by: agentAddress(changed.memory), reason: "the note changed since it was asked" });
      }
    };
    api.on(NoteErased, { id: "share-close-erased" }, closeStale());
    api.on(NoteCorrected, { id: "share-close-corrected" }, closeStale());
    api.on(NoteRetracted, { id: "share-close-retracted" }, closeStale());

    api.summarize(() => ({ notes: countLiveNotes(api.db) }));
  }, { summary: "Agent long-term notes, pages, search, and context", skill: "niwa-memory" });
}
