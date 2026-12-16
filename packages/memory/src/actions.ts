/**
 * Pure browser-safe Zod schemas and typed action references of the memory module.
 */

import { z } from "zod";

import { Address, FieldChunkSchema, actionRef } from "@niwa-labs/niwa/core";

const AgentName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "an agent's name is lowercase letters, digits, '.', '_' or '-', at most 64");

const SessionRefText = z.string().regex(/^\S+ \S+$/, "a session is named `<harness> <native>`");

const TurnAuthor = z.union([Address, z.object({ kind: z.literal("niwa"), by: z.string().min(1) }).strict()]);

/** Whose memory: the name of the agent it belongs to. */
export const MemoryName = AgentName;
export type MemoryName = z.output<typeof MemoryName>;

/** The id of a note, `note-<hex>`: the module issues it. */
export const NoteId = z.string().regex(/^note-[0-9a-f]{8,16}$/, "a note is named `note-<hex>`");
export type NoteId = z.output<typeof NoteId>;

/**
 * The directory a path names, written one way: absolute, with no `.`, `..`, doubled or trailing slash.
 * A relative path names no directory, so it has none.
 */
export function canonicalDirectory(path: string): string | undefined {
  if (!path.startsWith("/")) return undefined;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** A directory as it is read back: already in its canonical form. */
export const Directory = z.string().min(1).max(512);

/**
 * The project a note holds for: the directory the project lives in, the key attached sessions carry. However
 * it is spelled, it is the canonical form of the directory, so two spellings of one directory are one project.
 */
export const Project = Directory.refine((path) => path.startsWith("/"), "a project is an absolute directory").transform(
  (path) => canonicalDirectory(path) ?? path,
);

/** Whom a note is about: the owner himself, or the work. */
export const NoteAbout = z.enum(["owner", "work"]);
export type NoteAbout = z.output<typeof NoteAbout>;

/**
 * Where a note comes from. `owner`: the owner said it to the memory himself. `inferred`: the writer
 * concluded it. `session`: it was read in the transcript of a session, up to a locator. `record`: a
 * record of the journal shows it.
 */
export const NoteSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("owner") }).strict(),
  z.object({ kind: z.literal("inferred") }).strict(),
  z
    .object({ kind: z.literal("session"), session: SessionRefText, from: z.string().min(1).optional(), upto: z.string().min(1) })
    .strict(),
  z.object({ kind: z.literal("record"), record: z.string().min(1) }).strict(),
]);
export type NoteSource = z.output<typeof NoteSource>;

/** The longest text of a note: one conclusion, said in a few sentences. */
export const NOTE_TEXT_MAX = 1_000;
/** The longest detail of a note: what backs it, kept home. */
export const NOTE_DETAIL_MAX = 4_000;

export const NoteText = z.string().trim().min(1).max(NOTE_TEXT_MAX);
export const NoteDetail = z.string().trim().min(1).max(NOTE_DETAIL_MAX);

/** The name of a page: lowercase words joined by `-`, `_`, `.` or `/`. */
export const PageName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._/-]{0,127}$/, "a page is named with lowercase letters, digits, '.', '_', '-' or '/', at most 128");
export type PageName = z.output<typeof PageName>;

/** The caller's stable name for a placement of a note on one page. */
export const PageItemId = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/, "an item is named with letters, digits, '.', '_' or '-', at most 128");
export type PageItemId = z.output<typeof PageItemId>;

export const PageTitle = z.string().min(1).max(200);
export const PageRevision = z.number().int().nonnegative();
export const PageChangeResult = z.object({ page: PageName, revision: PageRevision.positive() });

export const PageItemPlacement = z.object({
  item: PageItemId,
  note: NoteId,
  position: z.number().int().nonnegative(),
  context: z.string().trim().min(1).max(NOTE_TEXT_MAX).optional(),
});

/** Where a note stands. */
export const NoteStatus = z.enum(["live", "retracted", "merged", "retired", "erased"]);
export type NoteStatus = z.output<typeof NoteStatus>;

/** A note as the memory holds it at a position of the journal. */
export const NoteView = z.object({
  memory: MemoryName,
  note: NoteId,
  /** Empty once the note is erased. */
  text: z.string(),
  detail: z.string().optional(),
  about: NoteAbout,
  project: Directory.optional(),
  source: NoteSource,
  by: TurnAuthor,
  status: NoteStatus,
  /** Whether the owner stands behind it: he wrote it as his word, confirmed it, or corrected it last. */
  confirmed: z.boolean(),
  /** How many sources it has: the same source, or the same writer's own conclusion, counts once. */
  sources: z.number().int().positive(),
  /** Whether it is in the top layer of its memory. */
  top: z.boolean(),
  /** Whether it was put in or out of the top layer by hand: consolidation leaves it where it is. */
  pinned: z.boolean(),
  /** How many times its text was written: 1, and one more for each correction. */
  revision: z.number().int().positive(),
  /** When the last record that changed it was written, in milliseconds since the epoch. */
  changed: z.number().int().nonnegative(),
  /** The position of the journal where it was written, and of the last record that changed it. */
  written: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
});
export type NoteView = z.output<typeof NoteView>;

/** Compact summary of a live note returned by `memory.list`. */
export const NoteSummary = z.object({
  note: NoteId,
  text: z.string(),
  truncated: z.literal(true).optional(),
  totalChars: z.number().int().positive().optional(),
  detail: z.string().optional(),
  hasDetail: z.literal(true).optional(),
  about: NoteAbout,
  project: Directory.optional(),
  top: z.literal(true).optional(),
  pinned: z.literal(true).optional(),
  confirmed: z.literal(true).optional(),
  revision: z.number().int().positive(),
});
export type NoteSummary = z.output<typeof NoteSummary>;

/** A note on a page, resolved at the position of the read. */
export const PageItemView = PageItemPlacement.extend({ text: NoteView.shape.text, source: NoteSource });
export type PageItemView = z.output<typeof PageItemView>;

/** Compact metadata and latest revision of a page returned by `memory.page.list`. */
export const PageSummary = PageChangeResult.extend({
  title: PageTitle,
  project: Directory.optional(),
});
export type PageSummary = z.output<typeof PageSummary>;

/** A page as the memory holds it, with its resolved live notes in page order. */
export const PageView = PageSummary.extend({
  memory: MemoryName,
  by: TurnAuthor,
  /** The position of the journal where this revision was written. */
  seq: z.number().int().nonnegative(),
  totalItems: z.number().int().nonnegative(),
  items: z.array(PageItemView),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});
export type PageView = z.output<typeof PageView>;

/** One thing a search found: a note, a page or the digest of a session, with where it stands in the journal. */
export const SearchHit = z.object({
  kind: z.enum(["note", "page", "session"]),
  /** The note's id, the page's name, or the turn that told the digest. */
  id: z.string(),
  /** The page's title, or the session a digest tells of. */
  title: z.string().optional(),
  text: z.string(),
  truncated: z.literal(true).optional(),
  totalChars: z.number().int().positive().optional(),
  about: NoteAbout.optional(),
  project: Directory.optional(),
  score: z.number(),
  seq: z.number().int().nonnegative(),
});
export type SearchHit = z.output<typeof SearchHit>;

export const MAX_NOTES = 100;

/** The memory a call names. A caller bound to an agent may leave it out, or name its own. */
const Named = { memory: MemoryName.optional().describe("Memory name (defaults to caller's memory)") };

/** A position of the journal: the memory as it was right after that record. */
const At = z.number().int().nonnegative();

const Cursor = z.string().min(1).max(2048);

export const memoryNote = actionRef("memory.note", {
  description:
    "Write or corroborate a conclusion note in agent memory with optional backing detail, scope (owner/work), project, and source.",
  input: z.object({
    memory: MemoryName.optional().describe("Target memory name (defaults to calling agent's memory)"),
    text: NoteText.describe("Conclusion statement (max 1000 chars)"),
    detail: NoteDetail.optional().describe("Private backing evidence kept home (max 4000 chars)"),
    about: NoteAbout.default("work").describe('Subject scope ("work" default or "owner")'),
    project: Project.optional().describe("Project path or slug (omit for general scope)"),
    source: NoteSource.default({ kind: "inferred" }).describe('Provenance ({kind:"inferred"|"owner"|"session"|"record"})'),
  }),
  output: z.object({ memory: MemoryName, note: NoteId, corroborated: z.boolean() }),
});

export const memoryGet = actionRef("memory.get", {
  description:
    "Read one memory note in full (including backing detail and provenance), optionally as of journal position at.",
  input: z.object({
    ...Named,
    note: NoteId.describe("Note id (note-...) from memory.list or memory.search"),
    at: At.optional().describe("Read note state as of this journal sequence"),
    field: z.enum(["detail", "text"]).optional().describe('Field ("detail" or "text") for chunked read'),
    offsetBytes: z.number().int().nonnegative().optional().describe("UTF-8 byte offset for chunked field read"),
    maxBytes: z.number().int().min(1024).max(65536).optional().describe("Max UTF-8 bytes per chunk (1024-65536)"),
  }),
  output: NoteView.extend({ chunk: FieldChunkSchema.optional() }),
});

export const memoryList = actionRef("memory.list", {
  description:
    "List live notes in a memory, newest changed first. Omits backing detail by default (limit 10); pass includeDetail or use memory.get.",
  input: z.object({
    ...Named,
    project: Project.optional().describe("Include notes for this project plus general notes"),
    about: NoteAbout.optional().describe('Filter by scope ("owner" or "work")'),
    topOnly: z.boolean().optional().describe("Only notes currently in the top briefing layer"),
    confirmed: z.boolean().optional().describe("Filter by owner-confirmed status"),
    includeDetail: z.boolean().optional().describe("Include backing detail text (for authorized home reader)"),
    at: At.optional().describe("Read memory snapshot as of this journal sequence"),
    limit: z.number().int().min(1).max(MAX_NOTES).optional().describe("Max notes per page (default 10, max 100)"),
    cursor: Cursor.optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    memory: MemoryName,
    notes: z.array(NoteSummary),
    total: z.number().int().nonnegative().optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const memoryConfirm = actionRef("memory.confirm", {
  description: "Confirm a memory note as authoritative owner word (owner only).",
  input: z.object({
    memory: MemoryName.describe("Memory name"),
    note: NoteId.describe("Note id (note-...) to confirm"),
  }),
  output: z.object({ note: NoteId, confirmed: z.boolean() }),
});

export const memoryCorrect = actionRef("memory.correct", {
  description: "Replace a memory note's conclusion text and optional detail as a fresh revision.",
  input: z.object({
    ...Named,
    note: NoteId.describe("Note id (note-...) to update"),
    text: NoteText.describe("Corrected conclusion statement"),
    detail: NoteDetail.optional().describe("Replacement backing detail"),
  }),
  output: z.object({ note: NoteId, revision: z.number().int().positive() }),
});

export const memoryRetract = actionRef("memory.retract", {
  description: "Retract a memory note so it no longer applies while preserving journal history.",
  input: z.object({
    ...Named,
    note: NoteId.describe("Note id (note-...) to retract"),
    reason: z.string().min(1).optional().describe("Optional retraction reason"),
  }),
  output: z.object({ note: NoteId }),
});

export const memoryErase = actionRef("memory.erase", {
  description: "Erase and permanently redact a memory note so its text is never shown, searched, or shared again.",
  input: z.object({
    ...Named,
    note: NoteId.describe("Note id (note-...) to erase"),
  }),
  output: z.object({ note: NoteId }),
});

export const memoryPageWrite = actionRef("memory.page.write", {
  description: "Create a memory page or update its title and project with optional optimistic revision check.",
  input: z
    .object({
      ...Named,
      page: PageName.describe("Page slug identifier"),
      title: PageTitle.describe("Human-readable page title"),
      project: Project.optional().describe("Optional project binding"),
      revision: PageRevision.optional().describe("Expected current page revision for optimistic concurrency"),
    })
    .strict(),
  output: PageChangeResult,
});

export const memoryPageItemPut = actionRef("memory.page.item.put", {
  description:
    "Place or update a live note at an ordered position on a memory page with optional context and revision check.",
  input: z
    .object({
      ...Named,
      page: PageName.describe("Target page slug"),
      item: PageItemId.describe("Item placement id on the page"),
      note: NoteId.describe("Live note id (note-...) from this memory"),
      position: z.number().int().nonnegative().describe("Non-negative sort position on the page"),
      context: z.string().trim().min(1).max(NOTE_TEXT_MAX).optional().describe("Optional placement annotation"),
      revision: PageRevision.optional().describe("Expected current page revision for optimistic concurrency"),
    })
    .strict(),
  output: PageChangeResult,
});

export const memoryPageItemRemove = actionRef("memory.page.item.remove", {
  description: "Remove a note placement from a memory page by item id with optional optimistic revision check.",
  input: z
    .object({
      ...Named,
      page: PageName.describe("Target page slug"),
      item: PageItemId.describe("Item placement id to remove"),
      revision: PageRevision.optional().describe("Expected current page revision for optimistic concurrency"),
    })
    .strict(),
  output: PageChangeResult,
});

export const memoryPageGet = actionRef("memory.page.get", {
  description:
    "Read a memory page and its ordered live notes, optionally as of journal position at (default 20 items; pass cursor for more).",
  input: z.object({
    ...Named,
    page: PageName.describe("Page slug identifier"),
    item: PageItemId.optional().describe("Read one specific item placement id"),
    at: At.optional().describe("Read page state as of this journal sequence"),
    limit: z.number().int().min(1).max(100).optional().describe("Max page items returned (default 20, max 100)"),
    cursor: Cursor.optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: PageView,
});

export const memoryPageList = actionRef("memory.page.list", {
  description: "List memory pages with title, project, and revision (default limit 20; filter by project).",
  input: z.object({
    ...Named,
    project: Project.optional().describe("Include pages for this project plus general pages"),
    limit: z.number().int().min(1).max(100).optional().describe("Max pages per page (default 20, max 100)"),
    cursor: Cursor.optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    memory: MemoryName,
    pages: z.array(PageSummary),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const memorySearch = actionRef("memory.search", {
  description:
    "Search live memory notes, pages, and attached session digests by word/prefix relevance (default limit 10, max 50).",
  input: z.object({
    ...Named,
    query: z.string().min(1).max(500).describe("Search keywords or prefixes"),
    project: Project.optional().describe("Restrict to project plus general items"),
    kind: z.enum(["note", "page", "session"]).optional().describe('Filter hits by kind ("note", "page", or "session")'),
    about: NoteAbout.optional().describe('Filter note hits by scope ("owner" or "work")'),
    limit: z.number().int().min(1).max(50).optional().describe("Max hits returned (default 10, max 50)"),
    at: At.optional().describe("Search memory snapshot as of this journal sequence"),
  }),
  output: z.object({ memory: MemoryName, hits: z.array(SearchHit) }),
});

export const memoryLift = actionRef("memory.lift", {
  description: "Pin a memory note into the top briefing layer so consolidation never drops it.",
  input: z.object({
    ...Named,
    note: NoteId.describe("Note id (note-...) to pin"),
  }),
  output: z.object({ note: NoteId, top: z.boolean() }),
});

export const memoryDrop = actionRef("memory.drop", {
  description: "Remove a memory note from the top briefing layer while keeping it searchable.",
  input: z.object({
    ...Named,
    note: NoteId.describe("Note id (note-...) to unpin from top layer"),
  }),
  output: z.object({ note: NoteId, top: z.boolean() }),
});

export const memoryTop = actionRef("memory.top", {
  description:
    "Read the top-layer memory briefing text for a project (bounded to 4000 chars; pass includeNotes for note ids).",
  input: z.object({
    ...Named,
    project: Project.optional().describe("Project scope for top-layer selection"),
    includeNotes: z.boolean().optional().describe("Include array of note ids shown in text"),
  }),
  output: z.object({
    memory: MemoryName,
    text: z.string(),
    notes: z.array(NoteId).optional(),
    left: z.number().int().nonnegative(),
  }),
});

/**
 * Where a conclusion told by a memory comes from: whose memory it is (the data owner's address), the note,
 * and the position of the journal it stood at, so a later look at an answer reads the memory as it was.
 */
export const SourceRef = z.object({
  owner: z.object({ kind: z.literal("agent"), id: MemoryName }),
  note: NoteId,
  seq: z.number().int().nonnegative(),
});
export type SourceRef = z.output<typeof SourceRef>;

/** One conclusion a context answer tells: its text, whom it is about and where it holds, and its source. */
export const ContextItem = z.object({
  note: NoteId,
  text: z.string(),
  about: NoteAbout,
  project: Directory.optional(),
  /** What backs it: told only to the memory's own agent and to the owner when requested with includeDetail. */
  detail: z.string().optional(),
  hasDetail: z.literal(true).optional(),
  confirmed: z.boolean(),
  source: SourceRef,
});
export type ContextItem = z.output<typeof ContextItem>;

/**
 * A note about the owner that matched and did not leave, and why. A note of another project is not named at all:
 * a reader learns nothing of what it may not read.
 */
export const Withheld = z.object({
  note: NoteId,
  reason: z.enum(["about-the-owner"]),
  /**
   * The owner was asked and has not answered (`asked`), he said no (`refused`), or nobody asked him (`not-asked`):
   * a read at a position asks nobody, and a note he was never asked of is not one he was asked of.
   */
  status: z.enum(["asked", "refused", "not-asked"]).optional(),
});
export type Withheld = z.output<typeof Withheld>;

export const memoryContext = actionRef("memory.context", {
  description:
    "Query a memory for shareable conclusions matching query and purpose, enforcing project isolation and owner-consent rules (default limit 5).",
  input: z.object({
    memory: MemoryName.describe("Target memory name to ask"),
    query: z.string().min(1).max(500).describe("Topic or question keywords"),
    purpose: z.string().min(1).max(500).describe("Reason for requesting context (shown in consent checks)"),
    for: Address.optional().describe("Addressee receiving context (defaults to caller)"),
    project: Project.optional().describe("Project context filter"),
    includeDetail: z.boolean().optional().describe("Include backing detail when caller owns the memory"),
    limit: z.number().int().min(1).max(20).optional().describe("Max allowed conclusions returned (default 5, max 20)"),
    at: At.optional().describe("Read non-interactively at journal sequence without asking owner"),
    cursor: Cursor.optional().describe("Pagination cursor for remaining withheld private notes at pinned journal sequence"),
  }),
  output: z.object({
    memory: z.object({ kind: z.literal("agent"), id: MemoryName }),
    for: Address,
    /** The position of the journal the answer was read at. */
    at: z.number().int().nonnegative(),
    items: z.array(ContextItem),
    withheld: z.array(Withheld),
    withheldCount: z.number().int().nonnegative().optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const memoryShare = actionRef("memory.share", {
  description:
    "Grant or revoke standing permission to share an owner-scoped note with an addressee and optional purpose (owner only).",
  input: z.object({
    memory: MemoryName.describe("Memory name holding the note"),
    note: NoteId.describe("Owner-scoped note id (note-...)"),
    for: Address.describe("Recipient address covered by rule"),
    purpose: z.string().min(1).max(500).optional().describe("Specific purpose string (omit to cover all purposes)"),
    allowed: z.boolean().describe("True to allow sharing without prompt, false to revoke"),
  }),
  output: z.object({ note: NoteId, allowed: z.boolean() }),
});

export const ConsolidationCounts = z.object({
  merged: z.number().int().nonnegative(),
  lifted: z.number().int().nonnegative(),
  dropped: z.number().int().nonnegative(),
  retired: z.number().int().nonnegative(),
});
export type ConsolidationCounts = z.output<typeof ConsolidationCounts>;

export const memoryConsolidate = actionRef("memory.consolidate", {
  description:
    "Merge duplicate notes, promote confirmed or corroborated notes to top layer, and retire stale unconfirmed notes.",
  input: z.object({
    ...Named,
    section: z.enum(["merged", "lifted", "dropped", "retired"]).optional().describe('Paginate "merged", "lifted", "dropped", or "retired" ids'),
    limit: z.number().int().min(1).max(100).optional().describe("Max ids per section page (default 10, max 100)"),
    cursor: Cursor.optional().describe("Pagination cursor for stored consolidation receipt"),
  }),
  output: z.object({
    memory: MemoryName,
    counts: ConsolidationCounts.optional(),
    merged: z.array(z.object({ note: NoteId, into: NoteId })),
    lifted: z.array(NoteId),
    dropped: z.array(NoteId),
    retired: z.array(NoteId),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

/** Precondition on a note or page revision checked atomically inside `memory.batch.commit`. */
export const BatchExpected = z
  .object({
    kind: z.enum(["note", "page"]),
    id: z.string().min(1).max(256),
    rev: z.number().int().positive().nullable(),
  })
  .strict();
export type BatchExpected = z.output<typeof BatchExpected>;

/** One atomic mutation applied inside `memory.batch.commit`. */
export const BatchMutation = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("note.create"),
      temp: z.string().min(1).max(128),
      text: NoteText,
      about: NoteAbout,
      sourceRecord: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      kind: z.literal("note.correct"),
      note: NoteId,
      text: NoteText,
      sourceRecord: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      kind: z.literal("note.retract"),
      note: NoteId,
      reason: z.string().trim().min(1).max(500),
    })
    .strict(),
  z
    .object({
      kind: z.literal("page.create"),
      page: PageName,
      title: PageTitle,
    })
    .strict(),
  z
    .object({
      kind: z.literal("item.put"),
      page: PageName,
      item: PageItemId,
      noteOrTemp: z.string().min(1).max(128),
      position: z.number().int().nonnegative(),
      context: z.string().trim().min(1).max(NOTE_TEXT_MAX).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("item.remove"),
      page: PageName,
      item: PageItemId,
    })
    .strict(),
]);
export type BatchMutation = z.output<typeof BatchMutation>;

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

export const BatchCommitInput = z
  .object({
    memory: MemoryName,
    project: Project.optional(),
    operation: z.string().uuid(),
    payloadHash: Sha256Hex,
    expected: z.array(BatchExpected).max(128),
    mutations: z.array(BatchMutation).min(1).max(256),
  })
  .strict();
export type BatchCommitInput = z.output<typeof BatchCommitInput>;

export const BatchCommitReceipt = z
  .object({
    operation: z.string().uuid(),
    payloadHash: Sha256Hex,
    receiptId: z.string().min(1),
    seq: z.number().int().nonnegative(),
    created: z.array(z.object({ temp: z.string().min(1), note: NoteId }).strict()),
    versions: z.array(
      z.object({ kind: z.enum(["note", "page"]), id: z.string().min(1), rev: z.number().int().positive() }).strict(),
    ),
  })
  .strict();
export type BatchCommitReceipt = z.output<typeof BatchCommitReceipt>;

export const memoryBatchCommit = actionRef("memory.batch.commit", {
  description:
    "Atomically commit a batch of note and page mutations with revision CAS checks and idempotent receipt (owner only).",
  input: BatchCommitInput,
  output: BatchCommitReceipt,
});
