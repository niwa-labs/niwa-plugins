/**
 * Indexed Drizzle ORM tables + SQLite FTS5 virtual table for `@niwa-labs/niwa-memory`.
 *
 * - `memory_notes`: live/latest state of every note.
 * - `memory_note_revisions`: snapshot of every note state transition by journal `seq` for `asOf` time-travel.
 * - `memory_note_sources`: deduplicated source keys per note.
 * - `memory_pages`, `memory_page_items`, `memory_page_revisions`: structured pages, placements, and `asOf` history.
 * - `memory_shares`: share questions and owner answers indexed for lookup, `asOf`, and stale-question closing.
 * - `memory_digests`: ingested session digest pointers and cached text.
 * - `memory_meta`: per-memory change counters and active consolidation claim lock.
 * - `memory_operations`: idempotent replay receipts keyed by operation id.
 * - `memory_search_fts`: SQLite FTS5 virtual table for fast `memory.search` and candidate retrieval.
 *
 * Physical `erase` wipes sensitive text/detail from `memory_notes`, physically deletes prior rows from
 * `memory_note_revisions`, removes the note from `memory_search_fts`, and re-indexes affected pages in
 * `memory_search_fts` so erased text and item context cannot be matched at any point.
 */

import type { Database } from "bun:sqlite";
import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { stableJson } from "@niwa-labs/niwa/core";
import type { Address } from "@niwa-labs/niwa/core";
import type { TurnAuthor } from "@niwa-labs/niwa/agent/records";
import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/niwa/plugin";

import type { ShareState, TakenDigest } from "./fold.ts";
import type {
  MemoryName,
  NoteAbout,
  NoteId,
  NoteSource,
  NoteStatus,
  NoteView,
  PageItemId,
  PageItemView,
  PageName,
  PageView,
} from "./records.ts";
import { words } from "./search.ts";

/** Current state of every note in every memory. */
export const memoryNotesTable = sqliteTable(
  "memory_notes",
  {
    memory: text("memory").notNull(),
    note: text("note").notNull(),
    text: text("text").notNull(),
    detail: text("detail"),
    about: text("about").notNull(),
    project: text("project"),
    sourceJson: text("source_json").notNull(),
    byJson: text("by_json").notNull(),
    status: text("status").notNull(),
    confirmed: integer("confirmed").notNull(),
    sources: integer("sources").notNull(),
    top: integer("top").notNull(),
    pinned: integer("pinned").notNull(),
    revision: integer("revision").notNull(),
    changed: integer("changed").notNull(),
    written: integer("written").notNull(),
    seq: integer("seq").notNull(),
    mergedInto: text("merged_into"),
  },
  (table) => [
    primaryKey({ columns: [table.memory, table.note] }),
    index("memory_notes_live_idx").on(table.memory, table.status, table.written),
    index("memory_notes_project_idx").on(table.memory, table.project, table.status),
    index("memory_notes_top_idx").on(table.memory, table.status, table.top),
  ],
);

/** Per-note historical state snapshots keyed by `(memory, note, seq)` for `asOf` time-travel. */
export const memoryNoteRevisionsTable = sqliteTable(
  "memory_note_revisions",
  {
    memory: text("memory").notNull(),
    note: text("note").notNull(),
    seq: integer("seq").notNull(),
    text: text("text").notNull(),
    detail: text("detail"),
    about: text("about").notNull(),
    project: text("project"),
    sourceJson: text("source_json").notNull(),
    byJson: text("by_json").notNull(),
    status: text("status").notNull(),
    confirmed: integer("confirmed").notNull(),
    sources: integer("sources").notNull(),
    top: integer("top").notNull(),
    pinned: integer("pinned").notNull(),
    revision: integer("revision").notNull(),
    changed: integer("changed").notNull(),
    written: integer("written").notNull(),
    mergedInto: text("merged_into"),
  },
  (table) => [
    primaryKey({ columns: [table.memory, table.note, table.seq] }),
    index("memory_note_revisions_asof_idx").on(table.memory, table.seq),
  ],
);

/** Distinct source keys counted toward each note. */
export const memoryNoteSourcesTable = sqliteTable(
  "memory_note_sources",
  {
    memory: text("memory").notNull(),
    note: text("note").notNull(),
    sourceKey: text("source_key").notNull(),
  },
  (table) => [primaryKey({ columns: [table.memory, table.note, table.sourceKey] })],
);

/** Current page metadata keyed by `(memory, page)`. */
export const memoryPagesTable = sqliteTable(
  "memory_pages",
  {
    memory: text("memory").notNull(),
    page: text("page").notNull(),
    title: text("title").notNull(),
    project: text("project"),
    revision: integer("revision").notNull(),
    byJson: text("by_json").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [primaryKey({ columns: [table.memory, table.page] })],
);

/** Current note placements on a page keyed by `(memory, page, item)`. */
export const memoryPageItemsTable = sqliteTable(
  "memory_page_items",
  {
    memory: text("memory").notNull(),
    page: text("page").notNull(),
    item: text("item").notNull(),
    note: text("note").notNull(),
    position: integer("position").notNull(),
    context: text("context"),
  },
  (table) => [
    primaryKey({ columns: [table.memory, table.page, table.item] }),
    index("memory_page_items_note_idx").on(table.memory, table.note),
  ],
);

/** Historical page snapshots keyed by `(memory, page, seq)` for `asOf` time-travel. */
export const memoryPageRevisionsTable = sqliteTable(
  "memory_page_revisions",
  {
    memory: text("memory").notNull(),
    page: text("page").notNull(),
    seq: integer("seq").notNull(),
    revision: integer("revision").notNull(),
    title: text("title").notNull(),
    project: text("project"),
    byJson: text("by_json").notNull(),
    itemsJson: text("items_json").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.memory, table.page, table.seq] }),
    index("memory_page_revisions_asof_idx").on(table.memory, table.seq),
  ],
);

/** Share requests and owner answers keyed by `(memory, note, revision, for_json, purpose_key, seq)`. */
export const memorySharesTable = sqliteTable(
  "memory_shares",
  {
    memory: text("memory").notNull(),
    note: text("note").notNull(),
    revision: integer("revision").notNull(),
    forJson: text("for_json").notNull(),
    purposeKey: text("purpose_key").notNull(),
    state: text("state").notNull(), // "asked" | "allowed" | "refused"
    seq: integer("seq").notNull(),
    wantedRecordId: text("wanted_record_id"),
  },
  (table) => [
    primaryKey({ columns: [table.memory, table.note, table.revision, table.forJson, table.purposeKey, table.seq] }),
    index("memory_shares_lookup_idx").on(table.memory, table.note, table.revision, table.forJson),
    index("memory_shares_note_idx").on(table.memory, table.note),
  ],
);

/** Ingested session digest pointers per memory. */
export const memoryDigestsTable = sqliteTable(
  "memory_digests",
  {
    memory: text("memory").notNull(),
    seq: integer("seq").notNull(),
    turn: text("turn").notNull(),
    recordId: text("record_id").notNull(),
    session: text("session").notNull(),
    project: text("project"),
    text: text("text").notNull(),
  },
  (table) => [primaryKey({ columns: [table.memory, table.seq] })],
);

/** Per-memory change count and active consolidation claim lock. */
export const memoryMetaTable = sqliteTable("memory_meta", {
  memory: text("memory").primaryKey(),
  changes: integer("changes").notNull(),
  activeConsolidationOp: text("active_consolidation_op"),
  activeConsolidationSeq: integer("active_consolidation_seq"),
  activeConsolidationRecordId: text("active_consolidation_record_id"),
});

/** Idempotent operation receipts for cut-off retry recovery. */
export const memoryOperationsTable = sqliteTable("memory_operations", {
  operationId: text("operation_id").primaryKey(),
  kind: text("kind").notNull(),
  resultJson: text("result_json").notNull(),
});

/** Open owner-confirmation requests for sharing notes about the owner. */
export const memoryPendingSharesTable = sqliteTable("memory_pending_shares", {
  requestId: text("request_id").primaryKey(),
  memory: text("memory").notNull(),
  note: text("note").notNull(),
  revision: integer("revision").notNull(),
  forJson: text("for_json").notNull(),
  purpose: text("purpose"),
});

/** Idempotent receipts for atomic `memory.batch.commit` transactions keyed by `(principal, memory, operation)`. */
export const memoryBatchReceiptsTable = sqliteTable(
  "memory_batch_receipts",
  {
    principal: text("principal").notNull(),
    memory: text("memory").notNull(),
    operation: text("operation").notNull(),
    payloadHash: text("payload_hash").notNull(),
    receiptJson: text("receipt_json").notNull(),
    seq: integer("seq").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.principal, table.memory, table.operation] })],
);

export const MEMORY_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_memory_tables_and_fts5",
    sql: `
CREATE TABLE IF NOT EXISTS memory_notes (
  memory      TEXT    NOT NULL,
  note        TEXT    NOT NULL,
  text        TEXT    NOT NULL,
  detail      TEXT,
  about       TEXT    NOT NULL,
  project     TEXT,
  source_json TEXT    NOT NULL,
  by_json     TEXT    NOT NULL,
  status      TEXT    NOT NULL,
  confirmed   INTEGER NOT NULL,
  sources     INTEGER NOT NULL,
  top         INTEGER NOT NULL,
  pinned      INTEGER NOT NULL,
  revision    INTEGER NOT NULL,
  changed     INTEGER NOT NULL,
  written     INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  merged_into TEXT,
  PRIMARY KEY (memory, note)
);
CREATE INDEX IF NOT EXISTS memory_notes_live_idx ON memory_notes (memory, status, written);
CREATE INDEX IF NOT EXISTS memory_notes_project_idx ON memory_notes (memory, project, status);
CREATE INDEX IF NOT EXISTS memory_notes_top_idx ON memory_notes (memory, status, top);

CREATE TABLE IF NOT EXISTS memory_note_revisions (
  memory      TEXT    NOT NULL,
  note        TEXT    NOT NULL,
  seq         INTEGER NOT NULL,
  text        TEXT    NOT NULL,
  detail      TEXT,
  about       TEXT    NOT NULL,
  project     TEXT,
  source_json TEXT    NOT NULL,
  by_json     TEXT    NOT NULL,
  status      TEXT    NOT NULL,
  confirmed   INTEGER NOT NULL,
  sources     INTEGER NOT NULL,
  top         INTEGER NOT NULL,
  pinned      INTEGER NOT NULL,
  revision    INTEGER NOT NULL,
  changed     INTEGER NOT NULL,
  written     INTEGER NOT NULL,
  merged_into TEXT,
  PRIMARY KEY (memory, note, seq)
);
CREATE INDEX IF NOT EXISTS memory_note_revisions_asof_idx ON memory_note_revisions (memory, seq);

CREATE TABLE IF NOT EXISTS memory_note_sources (
  memory     TEXT NOT NULL,
  note       TEXT NOT NULL,
  source_key TEXT NOT NULL,
  PRIMARY KEY (memory, note, source_key)
);

CREATE TABLE IF NOT EXISTS memory_pages (
  memory   TEXT    NOT NULL,
  page     TEXT    NOT NULL,
  title    TEXT    NOT NULL,
  project  TEXT,
  revision INTEGER NOT NULL,
  by_json  TEXT    NOT NULL,
  seq      INTEGER NOT NULL,
  PRIMARY KEY (memory, page)
);

CREATE TABLE IF NOT EXISTS memory_page_items (
  memory   TEXT    NOT NULL,
  page     TEXT    NOT NULL,
  item     TEXT    NOT NULL,
  note     TEXT    NOT NULL,
  position INTEGER NOT NULL,
  context  TEXT,
  PRIMARY KEY (memory, page, item)
);
CREATE INDEX IF NOT EXISTS memory_page_items_note_idx ON memory_page_items (memory, note);

CREATE TABLE IF NOT EXISTS memory_page_revisions (
  memory     TEXT    NOT NULL,
  page       TEXT    NOT NULL,
  seq        INTEGER NOT NULL,
  revision   INTEGER NOT NULL,
  title      TEXT    NOT NULL,
  project    TEXT,
  by_json    TEXT    NOT NULL,
  items_json TEXT    NOT NULL,
  PRIMARY KEY (memory, page, seq)
);
CREATE INDEX IF NOT EXISTS memory_page_revisions_asof_idx ON memory_page_revisions (memory, seq);

CREATE TABLE IF NOT EXISTS memory_shares (
  memory           TEXT    NOT NULL,
  note             TEXT    NOT NULL,
  revision         INTEGER NOT NULL,
  for_json         TEXT    NOT NULL,
  purpose_key      TEXT    NOT NULL,
  state            TEXT    NOT NULL,
  seq              INTEGER NOT NULL,
  wanted_record_id TEXT,
  PRIMARY KEY (memory, note, revision, for_json, purpose_key, seq)
);
CREATE INDEX IF NOT EXISTS memory_shares_lookup_idx ON memory_shares (memory, note, revision, for_json);
CREATE INDEX IF NOT EXISTS memory_shares_note_idx ON memory_shares (memory, note);

CREATE TABLE IF NOT EXISTS memory_digests (
  memory    TEXT    NOT NULL,
  seq       INTEGER NOT NULL,
  turn      TEXT    NOT NULL,
  record_id TEXT    NOT NULL,
  session   TEXT    NOT NULL,
  project   TEXT,
  text      TEXT    NOT NULL,
  PRIMARY KEY (memory, seq)
);

CREATE TABLE IF NOT EXISTS memory_meta (
  memory                         TEXT    PRIMARY KEY,
  changes                        INTEGER NOT NULL DEFAULT 0,
  active_consolidation_op        TEXT,
  active_consolidation_seq       INTEGER,
  active_consolidation_record_id TEXT
);

CREATE TABLE IF NOT EXISTS memory_operations (
  operation_id TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  result_json  TEXT NOT NULL
);
`,
    up: ({ sqlite }) => {
      sqlite.exec(`
CREATE VIRTUAL TABLE IF NOT EXISTS memory_search_fts USING fts5(
  memory UNINDEXED,
  kind UNINDEXED,
  entity_id UNINDEXED,
  project UNINDEXED,
  content,
  tokenize = 'unicode61'
);
INSERT INTO memory_search_fts(memory_search_fts, rank) VALUES('secure-delete', 1);
`);
    },
  },
  {
    version: 2,
    name: "create_memory_pending_shares",
    sql: `
CREATE TABLE IF NOT EXISTS memory_pending_shares (
  request_id TEXT    PRIMARY KEY,
  memory     TEXT    NOT NULL,
  note       TEXT    NOT NULL,
  revision   INTEGER NOT NULL,
  for_json   TEXT    NOT NULL,
  purpose    TEXT
);
CREATE INDEX IF NOT EXISTS memory_pending_shares_note_idx
  ON memory_pending_shares (memory, note);
`,
  },
  {
    version: 3,
    name: "create_memory_batch_receipts",
    sql: `
CREATE TABLE IF NOT EXISTS memory_batch_receipts (
  principal    TEXT    NOT NULL,
  memory       TEXT    NOT NULL,
  operation    TEXT    NOT NULL,
  payload_hash TEXT    NOT NULL,
  receipt_json TEXT    NOT NULL,
  seq          INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (principal, memory, operation)
);
`,
  },
];

export type NoteRow = typeof memoryNotesTable.$inferSelect;
export type StoredPageItem = Omit<PageItemView, "text" | "source">;

export function purposeKeyOf(purpose: string | undefined): string {
  return purpose === undefined ? "" : purpose.trim().replace(/\s+/g, " ");
}

export function decodeNoteRow(row: NoteRow): NoteView {
  return {
    memory: row.memory as MemoryName,
    note: row.note as NoteId,
    text: row.text,
    ...(row.detail === null ? {} : { detail: row.detail }),
    about: row.about as NoteAbout,
    ...(row.project === null ? {} : { project: row.project }),
    source: JSON.parse(row.sourceJson) as NoteSource,
    by: JSON.parse(row.byJson) as TurnAuthor,
    status: row.status as NoteStatus,
    confirmed: row.confirmed !== 0,
    sources: row.sources,
    top: row.top !== 0,
    pinned: row.pinned !== 0,
    revision: row.revision,
    changed: row.changed,
    written: row.written,
    seq: row.seq,
  };
}

/** Upsert a document into `memory_search_fts` (delete old + insert fresh). */
export function upsertFts(
  sqlite: Database,
  memory: string,
  kind: "note" | "page" | "session",
  entityId: string,
  project: string | null | undefined,
  content: string,
): void {
  sqlite
    .query("DELETE FROM memory_search_fts WHERE memory = ? AND kind = ? AND entity_id = ?")
    .run(memory, kind, entityId);
  if (content.trim().length === 0) return;
  sqlite
    .query("INSERT INTO memory_search_fts (memory, kind, entity_id, project, content) VALUES (?, ?, ?, ?, ?)")
    .run(memory, kind, entityId, project ?? "", content);
}

/** Delete a document from `memory_search_fts`. */
export function deleteFts(sqlite: Database, memory: string, kind: "note" | "page" | "session", entityId: string): void {
  sqlite
    .query("DELETE FROM memory_search_fts WHERE memory = ? AND kind = ? AND entity_id = ?")
    .run(memory, kind, entityId);
}

/** Build an FTS5 MATCH query matching our exact word + 4-char prefix semantics. */
export function ftsQueryOf(query: string): string | undefined {
  const tokens = [...new Set(words(query))];
  if (tokens.length === 0) return undefined;
  return tokens.map((token) => (token.length >= 4 ? `${token}*` : `"${token}"`)).join(" OR ");
}

/** Query FTS5 candidate `(kind, entity_id)` pairs for a memory (and optional project). */
export function queryFtsCandidates(
  sqlite: Database,
  memory: string,
  query: string,
  kinds?: readonly ("note" | "page" | "session")[],
): Array<{ kind: "note" | "page" | "session"; entityId: string }> {
  const match = ftsQueryOf(query);
  if (match === undefined) return [];
  const kindFilter =
    kinds !== undefined && kinds.length > 0
      ? ` AND kind IN (${kinds.map((k) => `'${k}'`).join(", ")})`
      : "";
  const rows = sqlite
    .query(
      `SELECT kind, entity_id FROM memory_search_fts WHERE memory_search_fts MATCH ? AND memory = ?${kindFilter}`,
    )
    .all(match, memory) as Array<{ kind: "note" | "page" | "session"; entity_id: string }>;
  return rows.map((row) => ({ kind: row.kind, entityId: row.entity_id }));
}

/** Save a snapshot row into `memory_note_revisions` matching the note's current row. */
export function snapshotNoteRevision(client: DrizzleDb, row: NoteRow): void {
  client
    .insert(memoryNoteRevisionsTable)
    .values({
      memory: row.memory,
      note: row.note,
      seq: row.seq,
      text: row.text,
      detail: row.detail,
      about: row.about,
      project: row.project,
      sourceJson: row.sourceJson,
      byJson: row.byJson,
      status: row.status,
      confirmed: row.confirmed,
      sources: row.sources,
      top: row.top,
      pinned: row.pinned,
      revision: row.revision,
      changed: row.changed,
      written: row.written,
      mergedInto: row.mergedInto,
    })
    .onConflictDoUpdate({
      target: [memoryNoteRevisionsTable.memory, memoryNoteRevisionsTable.note, memoryNoteRevisionsTable.seq],
      set: {
        text: row.text,
        detail: row.detail,
        about: row.about,
        project: row.project,
        sourceJson: row.sourceJson,
        byJson: row.byJson,
        status: row.status,
        confirmed: row.confirmed,
        sources: row.sources,
        top: row.top,
        pinned: row.pinned,
        revision: row.revision,
        changed: row.changed,
        written: row.written,
        mergedInto: row.mergedInto,
      },
    })
    .run();
}

/** Save a snapshot of a page and its current items into `memory_page_revisions`. */
export function snapshotPageRevision(client: DrizzleDb, memory: MemoryName, page: PageName, atSeq: number): void {
  const pageRow = client
    .select()
    .from(memoryPagesTable)
    .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, page)))
    .get();
  if (pageRow === undefined) return;
  const itemRows = client
    .select()
    .from(memoryPageItemsTable)
    .where(and(eq(memoryPageItemsTable.memory, memory), eq(memoryPageItemsTable.page, page)))
    .all();
  const items: StoredPageItem[] = itemRows.map((row) => ({
    item: row.item as PageItemId,
    note: row.note as NoteId,
    position: row.position,
    ...(row.context === null ? {} : { context: row.context }),
  }));
  client
    .insert(memoryPageRevisionsTable)
    .values({
      memory,
      page,
      seq: atSeq,
      revision: pageRow.revision,
      title: pageRow.title,
      project: pageRow.project,
      byJson: pageRow.byJson,
      itemsJson: JSON.stringify(items),
    })
    .onConflictDoUpdate({
      target: [memoryPageRevisionsTable.memory, memoryPageRevisionsTable.page, memoryPageRevisionsTable.seq],
      set: {
        revision: pageRow.revision,
        title: pageRow.title,
        project: pageRow.project,
        byJson: pageRow.byJson,
        itemsJson: JSON.stringify(items),
      },
    })
    .run();
}

/** Resolve a note id through any `mergedInto` chain in a given note map, returning it only if live. */
function resolveLiveNoteInMap(
  notes: ReadonlyMap<string, NoteRow>,
  id: string,
): NoteRow | undefined {
  let note = notes.get(id);
  if (note?.status !== "merged") return note?.status === "live" ? note : undefined;
  const seen = new Set<string>();
  while (note?.status === "merged") {
    const into = note.mergedInto;
    if (into === null || seen.has(into)) return undefined;
    seen.add(into);
    note = notes.get(into);
  }
  return note?.status === "live" ? note : undefined;
}

/** Resolve a note id through `mergedInto` directly against `memory_notes`. */
export function resolveLiveNoteCurrent(client: DrizzleDb, memory: MemoryName, id: string): NoteRow | undefined {
  let note = client
    .select()
    .from(memoryNotesTable)
    .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, id)))
    .get();
  if (note?.status !== "merged") return note?.status === "live" ? note : undefined;
  const seen = new Set<string>();
  while (note?.status === "merged") {
    const into: string | null = note.mergedInto;
    if (into === null || seen.has(into)) return undefined;
    seen.add(into);
    note = client
      .select()
      .from(memoryNotesTable)
      .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, into)))
      .get();
  }
  return note?.status === "live" ? note : undefined;
}

/** Re-index one page in `memory_search_fts` from its current metadata and live items. */
export function reindexPageFts(client: DrizzleDb, sqlite: Database, memory: MemoryName, page: PageName): void {
  const pageRow = client
    .select()
    .from(memoryPagesTable)
    .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, page)))
    .get();
  if (pageRow === undefined) {
    deleteFts(sqlite, memory, "page", page);
    return;
  }
  const items = client
    .select()
    .from(memoryPageItemsTable)
    .where(and(eq(memoryPageItemsTable.memory, memory), eq(memoryPageItemsTable.page, page)))
    .all();
  const bodyParts: string[] = [pageRow.title];
  for (const item of items) {
    const live = resolveLiveNoteCurrent(client, memory, item.note);
    if (live === undefined) continue;
    bodyParts.push(live.text);
    if (item.context !== null) bodyParts.push(item.context);
  }
  upsertFts(sqlite, memory, "page", page, pageRow.project, bodyParts.join("\n"));
}

/** Re-index every page in `memory` whose items reference `note` (or a note merged into it). */
export function reindexPagesReferencingNote(client: DrizzleDb, sqlite: Database, memory: MemoryName, note: NoteId): void {
  // Find notes that merged into `note` (transitively) plus `note` itself.
  const targetNotes = new Set<string>([note]);
  const mergedRows = client
    .select({ note: memoryNotesTable.note, mergedInto: memoryNotesTable.mergedInto })
    .from(memoryNotesTable)
    .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.status, "merged")))
    .all();
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of mergedRows) {
      if (row.mergedInto !== null && targetNotes.has(row.mergedInto) && !targetNotes.has(row.note)) {
        targetNotes.add(row.note);
        grew = true;
      }
    }
  }
  const itemRows = client
    .select({ page: memoryPageItemsTable.page })
    .from(memoryPageItemsTable)
    .where(and(eq(memoryPageItemsTable.memory, memory), inArray(memoryPageItemsTable.note, [...targetNotes])))
    .all();
  const pages = new Set(itemRows.map((row) => row.page as PageName));
  for (const page of pages) reindexPageFts(client, sqlite, memory, page);
}

/** Increment the change counter for `memory` in `memory_meta`. */
export function bumpChanges(client: DrizzleDb, memory: MemoryName, delta = 1): void {
  const row = client.select({ changes: memoryMetaTable.changes }).from(memoryMetaTable).where(eq(memoryMetaTable.memory, memory)).get();
  if (row === undefined) {
    client.insert(memoryMetaTable).values({ memory, changes: delta }).run();
  } else {
    client.update(memoryMetaTable).set({ changes: row.changes + delta }).where(eq(memoryMetaTable.memory, memory)).run();
  }
}

/**
 * True physical erase:
 * 1. Wipe `text` to `""` and `detail` to `NULL` on `memory_notes` (and mark `status = 'erased', top = 0`).
 * 2. Physically DELETE all prior revision rows from `memory_note_revisions` for `(memory, note)`,
 *    keeping only an empty erased tombstone row at `written` so `asOf` never resurrects sensitive text.
 * 3. Physically DELETE the note from `memory_search_fts` and re-index any page referencing it (wiping
 *    sensitive text and item context from FTS5 immediately).
 */
export function physicallyEraseNote(
  client: DrizzleDb,
  sqlite: Database,
  memory: MemoryName,
  note: NoteId,
  atSeq: number,
  whenMs: number,
): void {
  const existing = client
    .select()
    .from(memoryNotesTable)
    .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, note)))
    .get();
  if (existing === undefined) return;
  if (existing.status !== "erased") {
    client
      .update(memoryNotesTable)
      .set({
        text: "",
        detail: null,
        status: "erased",
        top: 0,
        seq: atSeq,
        changed: whenMs,
      })
      .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, note)))
      .run();
  }
  // Physically delete every historical revision carrying sensitive text/detail.
  client
    .delete(memoryNoteRevisionsTable)
    .where(and(eq(memoryNoteRevisionsTable.memory, memory), eq(memoryNoteRevisionsTable.note, note)))
    .run();
  // Insert a single text-free erased tombstone at `written` so `memory.get({ at })` for `at >= written`
  // reports `{ status: "erased", text: "" }` while `at < written` reports `no note`.
  client
    .insert(memoryNoteRevisionsTable)
    .values({
      memory,
      note,
      seq: existing.written,
      text: "",
      detail: null,
      about: existing.about,
      project: existing.project,
      sourceJson: existing.sourceJson,
      byJson: existing.byJson,
      status: "erased",
      confirmed: existing.confirmed,
      sources: existing.sources,
      top: 0,
      pinned: existing.pinned,
      revision: existing.revision,
      changed: whenMs,
      written: existing.written,
      mergedInto: null,
    })
    .run();
  deleteFts(sqlite, memory, "note", note);
  reindexPagesReferencingNote(client, sqlite, memory, note);
}

/**
 * Truncate the WAL after an erase commits so earlier frames containing erased plaintext do not linger on disk.
 * Skips cleanly on `:memory:` or non-WAL connections.
 */
export function checkpointAfterErase(sqlite: Database): void {
  try {
    sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // Non-WAL or in-memory databases do not have a WAL file to truncate.
  }
}

/** Read one note as of `at` (or latest when `at` is undefined). */
export function readNote(db: PluginDb, memory: MemoryName, note: NoteId, at?: number): NoteView | undefined {
  if (!db.open) return undefined;
  if (at === undefined) {
    const row = db.client
      .select()
      .from(memoryNotesTable)
      .where(and(eq(memoryNotesTable.memory, memory), eq(memoryNotesTable.note, note)))
      .get();
    return row === undefined ? undefined : decodeNoteRow(row);
  }
  const rev = db.client
    .select()
    .from(memoryNoteRevisionsTable)
    .where(
      and(
        eq(memoryNoteRevisionsTable.memory, memory),
        eq(memoryNoteRevisionsTable.note, note),
        lte(memoryNoteRevisionsTable.seq, at),
      ),
    )
    .orderBy(desc(memoryNoteRevisionsTable.seq))
    .limit(1)
    .get();
  return rev === undefined ? undefined : decodeNoteRow(rev);
}

/** Read all notes of `memory` as of `at` (or latest when `at` is undefined), in `written` order. */
export function readNotesMap(db: PluginDb, memory: MemoryName, at?: number): Map<string, NoteRow> {
  const result = new Map<string, NoteRow>();
  if (!db.open) return result;
  if (at === undefined) {
    const rows = db.client
      .select()
      .from(memoryNotesTable)
      .where(eq(memoryNotesTable.memory, memory))
      .orderBy(asc(memoryNotesTable.written))
      .all();
    for (const row of rows) result.set(row.note, row);
    return result;
  }
  // Latest revision per note with `seq <= at`.
  const rows = db.client
    .select()
    .from(memoryNoteRevisionsTable)
    .where(and(eq(memoryNoteRevisionsTable.memory, memory), lte(memoryNoteRevisionsTable.seq, at)))
    .orderBy(asc(memoryNoteRevisionsTable.seq))
    .all();
  for (const row of rows) result.set(row.note, row);
  // Sort by `written` ascending to match original insertion order.
  const ordered = [...result.values()].sort((a, b) => a.written - b.written);
  return new Map(ordered.map((row) => [row.note, row]));
}

export function readNotes(db: PluginDb, memory: MemoryName, at?: number): NoteView[] {
  return [...readNotesMap(db, memory, at).values()].map(decodeNoteRow);
}

type PageHeader = Omit<PageView, "items" | "totalItems" | "nextCursor" | "hasMore">;

function buildPageView(
  summary: PageHeader,
  items: readonly StoredPageItem[],
  notes: ReadonlyMap<string, NoteRow>,
): PageView {
  const visible: PageItemView[] = [];
  for (const placement of items) {
    const live = resolveLiveNoteInMap(notes, placement.note);
    if (live !== undefined) {
      visible.push({
        ...placement,
        note: live.note as NoteId,
        text: live.text,
        source: JSON.parse(live.sourceJson) as NoteSource,
      });
    }
  }
  visible.sort((a, b) => a.position - b.position || (a.item < b.item ? -1 : a.item > b.item ? 1 : 0));
  return { ...summary, totalItems: visible.length, items: visible };
}

/** Read one page with its resolved live items, at `at` or latest. */
export function readPage(db: PluginDb, memory: MemoryName, page: PageName, at?: number): PageView | undefined {
  if (!db.open) return undefined;
  if (at === undefined) {
    const row = db.client
      .select()
      .from(memoryPagesTable)
      .where(and(eq(memoryPagesTable.memory, memory), eq(memoryPagesTable.page, page)))
      .get();
    if (row === undefined) return undefined;
    const itemRows = db.client
      .select()
      .from(memoryPageItemsTable)
      .where(and(eq(memoryPageItemsTable.memory, memory), eq(memoryPageItemsTable.page, page)))
      .all();
    const visible: PageItemView[] = [];
    for (const placement of itemRows) {
      const live = resolveLiveNoteCurrent(db.client, memory, placement.note);
      if (live !== undefined) {
        visible.push({
          item: placement.item as PageItemId,
          note: live.note as NoteId,
          position: placement.position,
          ...(placement.context === null ? {} : { context: placement.context }),
          text: live.text,
          source: JSON.parse(live.sourceJson) as NoteSource,
        });
      }
    }
    visible.sort((a, b) => a.position - b.position || (a.item < b.item ? -1 : a.item > b.item ? 1 : 0));
    return {
      memory: row.memory as MemoryName,
      page: row.page as PageName,
      title: row.title,
      ...(row.project === null ? {} : { project: row.project }),
      revision: row.revision,
      by: JSON.parse(row.byJson) as TurnAuthor,
      seq: row.seq,
      totalItems: visible.length,
      items: visible,
    };
  }

  const rev = db.client
    .select()
    .from(memoryPageRevisionsTable)
    .where(
      and(
        eq(memoryPageRevisionsTable.memory, memory),
        eq(memoryPageRevisionsTable.page, page),
        lte(memoryPageRevisionsTable.seq, at),
      ),
    )
    .orderBy(desc(memoryPageRevisionsTable.seq))
    .limit(1)
    .get();
  if (rev === undefined) return undefined;
  const notes = readNotesMap(db, memory, at);
  const summary: PageHeader = {
    memory: rev.memory as MemoryName,
    page: rev.page as PageName,
    title: rev.title,
    ...(rev.project === null ? {} : { project: rev.project }),
    revision: rev.revision,
    by: JSON.parse(rev.byJson) as TurnAuthor,
    seq: rev.seq,
  };
  return buildPageView(summary, JSON.parse(rev.itemsJson) as StoredPageItem[], notes);
}

/** Read all pages of `memory` with resolved live items at `at`. */
export function readPages(db: PluginDb, memory: MemoryName, at?: number): PageView[] {
  if (!db.open) return [];
  if (at === undefined) {
    const rows = db.client.select().from(memoryPagesTable).where(eq(memoryPagesTable.memory, memory)).all();
    return rows.flatMap((row) => {
      const view = readPage(db, memory, row.page as PageName);
      return view === undefined ? [] : [view];
    });
  }
  const revs = db.client
    .select()
    .from(memoryPageRevisionsTable)
    .where(and(eq(memoryPageRevisionsTable.memory, memory), lte(memoryPageRevisionsTable.seq, at)))
    .orderBy(asc(memoryPageRevisionsTable.seq))
    .all();
  const latestByPage = new Map<string, typeof memoryPageRevisionsTable.$inferSelect>();
  for (const rev of revs) latestByPage.set(rev.page, rev);
  if (latestByPage.size === 0) return [];
  const notes = readNotesMap(db, memory, at);
  const pages: PageView[] = [];
  for (const rev of latestByPage.values()) {
    const summary: PageHeader = {
      memory: rev.memory as MemoryName,
      page: rev.page as PageName,
      title: rev.title,
      ...(rev.project === null ? {} : { project: rev.project }),
      revision: rev.revision,
      by: JSON.parse(rev.byJson) as TurnAuthor,
      seq: rev.seq,
    };
    pages.push(buildPageView(summary, JSON.parse(rev.itemsJson) as StoredPageItem[], notes));
  }
  return pages;
}

/** Read the owner's share state for `(memory, note, revision, to, purpose)` at `at` or latest. */
export function readShareState(
  db: PluginDb,
  memory: MemoryName,
  note: NoteId,
  revision: number,
  to: Address,
  purpose: string,
  at?: number,
): ShareState | undefined {
  if (!db.open) return undefined;
  const forJson = stableJson(to);
  const namedKey = purposeKeyOf(purpose);
  const cond =
    at === undefined
      ? and(
          eq(memorySharesTable.memory, memory),
          eq(memorySharesTable.note, note),
          eq(memorySharesTable.revision, revision),
          eq(memorySharesTable.forJson, forJson),
          inArray(memorySharesTable.purposeKey, [namedKey, ""]),
        )
      : and(
          eq(memorySharesTable.memory, memory),
          eq(memorySharesTable.note, note),
          eq(memorySharesTable.revision, revision),
          eq(memorySharesTable.forJson, forJson),
          inArray(memorySharesTable.purposeKey, [namedKey, ""]),
          lte(memorySharesTable.seq, at),
        );
  const rows = db.client
    .select()
    .from(memorySharesTable)
    .where(cond)
    .orderBy(asc(memorySharesTable.seq))
    .all();

  let named: { state: ShareState; at: number } | undefined;
  let every: { state: ShareState; at: number } | undefined;
  for (const row of rows) {
    const state = row.state as ShareState;
    const target = row.purposeKey === "" ? every : named;
    if (state === "asked") {
      if (target === undefined) {
        if (row.purposeKey === "") every = { state, at: row.seq };
        else named = { state, at: row.seq };
      }
    } else {
      if (row.purposeKey === "") every = { state, at: row.seq };
      else named = { state, at: row.seq };
    }
  }
  const answered = [named, every]
    .filter((one): one is { state: ShareState; at: number } => one !== undefined && one.state !== "asked")
    .sort((a, b) => b.at - a.at);
  return answered[0]?.state ?? named?.state ?? every?.state;
}

/** Read digests of `memory` up to `at`, keeping the latest `limit` entries. */
export function readDigestsFromDb(
  db: PluginDb,
  memory: MemoryName,
  limit: number,
  at?: number,
): Array<TakenDigest & { readonly text: string }> {
  if (!db.open) return [];
  const cond =
    at === undefined
      ? eq(memoryDigestsTable.memory, memory)
      : and(eq(memoryDigestsTable.memory, memory), lte(memoryDigestsTable.seq, at));
  const rows = db.client
    .select()
    .from(memoryDigestsTable)
    .where(cond)
    .orderBy(desc(memoryDigestsTable.seq))
    .limit(limit)
    .all();
  return rows.reverse().map((row) => ({
    turn: row.turn,
    record: row.recordId,
    session: row.session,
    ...(row.project === null ? {} : { project: row.project }),
    seq: row.seq,
    text: row.text,
  }));
}

/** Read live note count across all memories. */
export function countLiveNotes(db: PluginDb): number {
  if (!db.open) return 0;
  const row = db.client
    .select({ total: sql<number>`count(*)` })
    .from(memoryNotesTable)
    .where(eq(memoryNotesTable.status, "live"))
    .get();
  return row?.total ?? 0;
}
