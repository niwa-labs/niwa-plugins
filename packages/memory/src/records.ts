/**
 * The records entry of the memory module: what another plugin may import from it. The records the
 * module writes, the shapes of a note and its source, and the typed references of its actions; no
 * factory and nothing that runs.
 *
 * There is one memory module on a host, and every agent has a memory of its own in it, named by the
 * agent's name. A caller bound to an agent reaches that agent's memory; the owner reaches every one.
 */

import { z } from "zod";

import { Address, actionRef, record } from "@niwa-labs/niwa/core";
import { RequestId } from "@niwa-labs/niwa/requests/records";
import { BriefingSectionInput, BriefingSectionOutput, SessionRefText, TurnAuthor } from "@niwa-labs/niwa/agent/records";

import {
  BatchCommitInput,
  BatchCommitReceipt,
  BatchExpected,
  BatchMutation,
  ConsolidationCounts,
  ContextItem,
  Directory,
  MAX_NOTES,
  MemoryName,
  NOTE_DETAIL_MAX,
  NOTE_TEXT_MAX,
  NoteAbout,
  NoteDetail,
  NoteId,
  NoteSource,
  NoteStatus,
  NoteSummary,
  NoteText,
  NoteView,
  PageChangeResult,
  PageItemId,
  PageItemPlacement,
  PageItemView,
  PageName,
  PageRevision,
  PageSummary,
  PageTitle,
  PageView,
  Project,
  SearchHit,
  SourceRef,
  Withheld,
  canonicalDirectory,
  memoryBatchCommit,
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
} from "./actions.ts";
export {
  BatchCommitInput,
  BatchCommitReceipt,
  BatchExpected,
  BatchMutation,
  ConsolidationCounts,
  ContextItem,
  MAX_NOTES,
  MemoryName,
  NOTE_DETAIL_MAX,
  NOTE_TEXT_MAX,
  NoteAbout,
  NoteId,
  NoteSource,
  NoteStatus,
  NoteSummary,
  NoteView,
  PageItemId,
  PageItemView,
  PageName,
  PageSummary,
  PageView,
  Project,
  SearchHit,
  SourceRef,
  Withheld,
  canonicalDirectory,
  memoryBatchCommit,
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
};

/**
 * A note was written. Plaintext `text` and `detail` live only in `memory_notes` / `memory_note_revisions`
 * so `memory.erase` can physically remove them without leaving plaintext in the append-only journal.
 * `by` is who wrote it, which never makes it the owner's word: only a source of `owner` written by the owner is.
 */
export const NoteWritten = record(
  "memory.note.written",
  z.object({
    memory: MemoryName,
    note: NoteId,
    text: NoteText.optional(),
    detail: NoteDetail.optional(),
    about: NoteAbout,
    project: Project.optional(),
    source: NoteSource,
    by: TurnAuthor,
  }),
);

/**
 * A note was written again, in other words or from another source: the memory counts it as one more
 * source of the note it holds, instead of keeping a second copy.
 */
export const NoteCorroborated = record(
  "memory.note.corroborated",
  z.object({ memory: MemoryName, note: NoteId, source: NoteSource, by: TurnAuthor }),
);

/** The owner confirmed a note: it is his word from now on, until it is changed by someone else. */
export const NoteConfirmed = record("memory.note.confirmed", z.object({ memory: MemoryName, note: NoteId, by: Address }));

/**
 * A note was corrected. Plaintext `text` and `detail` are updated in `memory_notes` / `memory_note_revisions`
 * rather than duplicated into the append-only journal so `memory.erase` can wipe every revision cleanly.
 */
export const NoteCorrected = record(
  "memory.note.corrected",
  z.object({ memory: MemoryName, note: NoteId, text: NoteText.optional(), detail: NoteDetail.optional(), by: TurnAuthor }),
);

/** A note was taken back: its conclusion no longer holds. It stays in the history, never in an answer. */
export const NoteRetracted = record(
  "memory.note.retracted",
  z.object({ memory: MemoryName, note: NoteId, reason: z.string().min(1).optional(), by: TurnAuthor }),
);

/**
 * A note was erased: its text and detail are physically deleted from `memory_notes`,
 * `memory_note_revisions`, and `memory_search_fts` (with SQLite/FTS5 secure-delete and WAL truncation).
 */
export const NoteErased = record("memory.note.erased", z.object({ memory: MemoryName, note: NoteId, by: TurnAuthor }));

/**
 * A note was lifted into the top layer of its memory: what the agent is shown first, in its briefing and
 * its prompt. A note lifted or dropped by hand stays where it was put: consolidation leaves it alone.
 */
export const NoteLifted = record("memory.note.lifted", z.object({ memory: MemoryName, note: NoteId, by: TurnAuthor }));

/** A note was dropped from the top layer: it is no longer shown first, and still holds and is found. */
export const NoteDropped = record("memory.note.dropped", z.object({ memory: MemoryName, note: NoteId, by: TurnAuthor }));

const PageChange = PageChangeResult.extend({ memory: MemoryName, basedOn: PageRevision, by: TurnAuthor });

/** A page was created or its title and project were set. Its note placements stay in place. */
export const PageWritten = record(
  "memory.page.metadata.written",
  PageChange.extend({ title: PageTitle, project: Project.optional() }).strict(),
);

/** A placement was set or removed. The page stores the note's id and resolves its text when read. */
export const PageItemChanged = record(
  "memory.page.item.changed",
  z.discriminatedUnion("kind", [
    PageChange.extend({ kind: z.literal("put"), ...PageItemPlacement.shape }).strict(),
    PageChange.extend({ kind: z.literal("remove"), item: PageItemId }).strict(),
  ]),
);

/** The id of a turn of an agent's inbox, as the agents module names it. */
const TurnId = z.string().regex(/^(msg|fact)-[0-9a-f]{6,16}$/);

/**
 * The digest of a session attached to an agent was taken into its memory. The digest stays where it is,
 * in the agent's inbox; the memory keeps where it is (`record`, `turn`), which session it tells of and from
 * where up to where, and the project the session works in.
 */
export const DigestTaken = record(
  "memory.digest.taken",
  z.object({
    memory: MemoryName,
    turn: TurnId,
    record: z.string().min(1),
    session: SessionRefText,
    from: z.string().min(1).optional(),
    upto: z.string().min(1),
    project: Project.optional(),
  }),
);

/**
 * A note about the owner was wanted by another address, for a purpose: it leaves the memory only on the
 * owner's own answer, which is asked for once for each revision of the note, each address and each purpose.
 */
export const ShareWanted = record(
  "memory.share.wanted",
  z.object({ memory: MemoryName, note: NoteId, revision: z.number().int().positive(), for: Address, purpose: z.string().min(1) }),
);

/**
 * Whether a note about the owner may leave the memory for an address: the owner's answer to the question
 * (`request`), or his word given directly. An answer that is not the owner's own, such as one a resolver
 * found, lets nothing leave: `reason` says so.
 */
export const ShareAnswered = record(
  "memory.share.answered",
  z.object({
    memory: MemoryName,
    note: NoteId,
    revision: z.number().int().positive(),
    for: Address,
    /** What the answer holds for: the purpose he was told. Without one it holds for every purpose, which only he says himself. */
    purpose: z.string().min(1).optional(),
    allowed: z.boolean(),
    request: RequestId.optional(),
    reason: z.enum(["not-the-owner", "unanswered"]).optional(),
  }),
);

export const ConsolidationStarted = record("memory.consolidation.started", z.object({
  memory: MemoryName,
  operation: z.string().min(1),
}));

/**
 * A memory was consolidated: notes that say the same were merged into one, the notes that earned it were
 * lifted into the top layer and the weakest dropped out of a part grown too long, and notes that went
 * stale or did not fit were retired. A note put in or out of the top layer by hand is left where it is.
 */
export const Consolidated = record(
  "memory.consolidated",
  z.object({
    memory: MemoryName,
    operation: z.string().min(1),
    merged: z.array(z.object({ note: NoteId, into: NoteId })),
    lifted: z.array(NoteId),
    dropped: z.array(NoteId),
    retired: z.array(NoteId),
  }),
);

/** Commit marker for an atomic `memory.batch.commit` transaction. */
export const BatchCommitted = record(
  "memory.batch.committed",
  z
    .object({
      memory: MemoryName,
      operation: z.string().uuid(),
      payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
      receiptId: z.string().min(1),
      project: Project.optional(),
      createdCount: z.number().int().nonnegative(),
      mutationCount: z.number().int().positive(),
      by: TurnAuthor,
    })
    .strict(),
);

/** The record types the module declares. */
export const MEMORY_TYPES = [NoteWritten, NoteCorroborated, NoteConfirmed, NoteCorrected, NoteRetracted, NoteErased, NoteLifted, NoteDropped, PageWritten, PageItemChanged, DigestTaken, ShareWanted, ShareAnswered, ConsolidationStarted, Consolidated, BatchCommitted] as const;

/** The section of an agent's briefing the module writes: the top layer of its memory, for its project. */
export const memoryBrief = actionRef("memory.brief", {
  description: "Build an agent's top-layer memory briefing section for its active project.",
  input: BriefingSectionInput.extend({ agent: BriefingSectionInput.shape.agent.describe("Agent name") }),
  output: BriefingSectionOutput,
});
