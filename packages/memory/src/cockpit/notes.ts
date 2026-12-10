/** What the memory page makes of notes and of the questions that wait: the top layer by part, sources, and share questions. */

import type { requestOpen } from "@niwa-labs/requests/records";
import type { z } from "zod";

import { SHARE_QUESTION, shareReferenceOf } from "../share-question.ts";
import type { ShareReference } from "../share-question.ts";
import type { NoteSource, NoteSummary, NoteView } from "../actions.ts";

export { SHARE_QUESTION };
export type Open = z.output<typeof requestOpen.output>["requests"][number];
type OpenRequest = Extract<Open, { question: string }>;

/** A note card shown in memory lists (either a compact summary or a hydrated full note view). */
export type Note = NoteSummary & Partial<Pick<NoteView, "written" | "sources" | "source">>;

/** The top layer by part, as the memory shows it to an agent. */
export type NoteStanding = { confirmed?: boolean; sources?: number };
export type TopPart = { heading: string; notes: Note[] };

function byRecency(notes: readonly Note[]): Note[] {
  const hasWritten = notes.some((one) => one.written !== undefined);
  return hasWritten ? [...notes].sort((a, b) => (b.written ?? 0) - (a.written ?? 0)) : [...notes];
}

/**
 * The top layer by part, as the memory shows it to an agent: the lifted notes about the owner, then those for one project
 * each, then the ones that hold in general; the newest first in each part. A part with no note is left out.
 */
export function topParts(notes: readonly Note[]): TopPart[] {
  const lifted = byRecency(notes.filter((note) => note.top === true));
  const projects = [
    ...new Set(lifted.filter((note) => note.about === "work" && note.project !== undefined).map((note) => note.project!)),
  ].sort();
  const parts: TopPart[] = [
    { heading: "О владельце", notes: lifted.filter((note) => note.about === "owner") },
    ...projects.map((project) => ({
      heading: `Проект ${project}`,
      notes: lifted.filter((note) => note.about === "work" && note.project === project),
    })),
    { heading: "Общее", notes: lifted.filter((note) => note.about === "work" && note.project === undefined) },
  ];
  return parts.filter((part) => part.notes.length > 0);
}

/** The notes in the order of the page: newest first. */
export function newestFirst(notes: readonly Note[]): Note[] {
  return byRecency(notes);
}

/** Where a note comes from, in a few words. */
export function sourceText(source: NoteSource): string {
  switch (source.kind) {
    case "owner":
      return "слова владельца";
    case "inferred":
      return "вывод автора";
    case "session":
      return `сессия ${source.session}`;
    case "record":
      return `запись ${source.record}`;
  }
}

/** How much a note stands on: подтверждено владельцем, or by how many sources. */
export function standingText(note: NoteStanding): string {
  if (note.confirmed) return "подтверждено владельцем";
  const count = note.sources ?? 1;
  return count === 1 ? "один источник" : `источников: ${String(count)}`;
}

/** The memory the page shows: the one asked for when it is one of the agents', else the first. */
export function memoryChoice(asked: string | undefined, names: readonly string[]): string | undefined {
  return asked !== undefined && names.includes(asked) ? asked : names[0];
}

/** A question waiting for the owner about what a memory may tell: the note it is about, when its detail names one. */
export type ShareQuestion = {
  id: string;
  title: string;
  detail: string | undefined;
  reference: ShareReference | undefined;
  purpose: string | undefined;
};

function isOpenRequest(open: Open): open is OpenRequest {
  return "question" in open;
}

/** The share questions that wait for one memory: those it asked, which name it as the asker. */
export function shareQuestions(open: readonly Open[], memory: string): ShareQuestion[] {
  return open.filter(isOpenRequest).flatMap((one) => {
    if (one.question !== SHARE_QUESTION || one.from?.kind !== "agent" || one.from.id !== memory) return [];
    const title = one.input?.title ?? one.title;
    const detail = one.input?.detail;
    const named = shareReferenceOf(detail);
    return [{ id: one.id, title, detail, reference: named?.reference, purpose: named?.purpose }];
  });
}

/** What a question's note shows now: the owner is shown its text only while the note still holds as the question named it. */
export function shownText(reference: ShareReference, note: Pick<NoteView, "text" | "revision"> & { status: string }): string | undefined {
  return note.status === "live" && note.revision === reference.revision ? note.text : undefined;
}
