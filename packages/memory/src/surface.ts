/**
 * Surface source, glance slice (`memory.review`), and UI module manifest for `@niwa-labs/niwa-memory`.
 *
 * Pure server module (zero React or browser UI imports).
 */

import { fileURLToPath } from "node:url";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Caller } from "@niwa-labs/niwa/core";
import type { CallerBinding, PluginDb } from "@niwa-labs/niwa/plugin";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Change,
  type Commit,
  type Item,
  type Measure,
  type ReadContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import { memoryNotesTable, memoryPendingSharesTable } from "./db.ts";
import {
  Consolidated,
  NoteConfirmed,
  NoteCorroborated,
  NoteCorrected,
  NoteDropped,
  NoteErased,
  NoteLifted,
  NoteRetracted,
  NoteWritten,
  ShareAnswered,
  ShareWanted,
} from "./records.ts";

export type MemoryReviewRow =
  | {
      readonly kind: "share";
      readonly key: string;
      readonly requestId: string;
      readonly memory: string;
      readonly note: string;
      readonly revision: number;
      readonly purpose: string | null;
    }
  | {
      readonly kind: "note";
      readonly key: string;
      readonly memory: string;
      readonly note: string;
      readonly text: string;
      readonly about: "owner" | "work";
      readonly project: string | null;
      readonly confirmed: boolean;
      readonly top: boolean;
      readonly sources: number;
      readonly revision: number;
      readonly written: number;
      readonly changed: number;
    };

export interface MemorySurfaceDeps {
  readonly db: Pick<PluginDb, "open" | "client">;
  readonly bind: CallerBinding;
  readonly clock: () => number;
}

export interface MemorySurfaces {
  readonly source: Source<string, MemoryReviewRow, MemoryReviewRow>;
  readonly slice: SliceSpec<MemoryReviewRow>;
  readonly uiModule: UiModule;
}

const NOTE_EVENTS = new Set<string>([
  NoteWritten.name,
  NoteCorrected.name,
  NoteCorroborated.name,
  NoteConfirmed.name,
  NoteLifted.name,
  NoteDropped.name,
  NoteRetracted.name,
  NoteErased.name,
]);

function noteKey(memory: string, note: string): string {
  return `note:${memory}:${note}`;
}

function shareKey(requestId: string): string {
  return `share:${requestId}`;
}

function canReadMemory(auth: ReadContext, bind: CallerBinding, memoryName: string): boolean {
  if (auth.isOwner) return true;
  if (!auth.canCall("memory.list")) return false;
  const addr = bind(auth.caller as Caller);
  if (addr === undefined) return false;
  if (addr.kind === "owner") return true;
  return addr.kind === "agent" && addr.id === memoryName;
}

function toNoteRow(row: typeof memoryNotesTable.$inferSelect): MemoryReviewRow {
  return {
    kind: "note",
    key: noteKey(row.memory, row.note),
    memory: row.memory,
    note: row.note,
    text: row.text,
    about: row.about === "owner" ? "owner" : "work",
    project: row.project,
    confirmed: row.confirmed !== 0,
    top: row.top !== 0,
    sources: row.sources,
    revision: row.revision,
    written: row.written,
    changed: row.changed,
  };
}

function toShareRow(row: typeof memoryPendingSharesTable.$inferSelect): MemoryReviewRow {
  return {
    kind: "share",
    key: shareKey(row.requestId),
    requestId: row.requestId,
    memory: row.memory,
    note: row.note,
    revision: row.revision,
    purpose: row.purpose,
  };
}

function lookupRows(db: Pick<PluginDb, "open" | "client">, keys: readonly string[]): MemoryReviewRow[] {
  if (!db.open || keys.length === 0) return [];
  const out: MemoryReviewRow[] = [];
  const shareIds: string[] = [];
  const notePairs: Array<{ memory: string; note: string }> = [];

  for (const key of keys) {
    if (key.startsWith("share:")) {
      shareIds.push(key.slice("share:".length));
    } else if (key.startsWith("note:")) {
      const rest = key.slice("note:".length);
      const sep = rest.indexOf(":");
      if (sep > 0) {
        notePairs.push({ memory: rest.slice(0, sep), note: rest.slice(sep + 1) });
      }
    }
  }

  if (shareIds.length > 0) {
    const rows = db.client
      .select()
      .from(memoryPendingSharesTable)
      .where(inArray(memoryPendingSharesTable.requestId, shareIds))
      .all();
    for (const row of rows) out.push(toShareRow(row));
  }

  for (const pair of notePairs) {
    const row = db.client
      .select()
      .from(memoryNotesTable)
      .where(
        and(
          eq(memoryNotesTable.memory, pair.memory),
          eq(memoryNotesTable.note, pair.note),
          eq(memoryNotesTable.status, "live"),
        ),
      )
      .get();
    if (row !== undefined && row.confirmed === 0) {
      out.push(toNoteRow(row));
    }
  }

  return out;
}

export function createMemorySurfaces(deps: MemorySurfaceDeps): MemorySurfaces {
  const source = defineSource<string, MemoryReviewRow, MemoryReviewRow>({
    id: "memory.review",
    key: (row) => row.key,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      let reset = false;
      for (const rec of commit.records) {
        if (rec.type === Consolidated.name || rec.type === ShareWanted.name || rec.type === ShareAnswered.name) {
          reset = true;
          break;
        }
        if (
          rec.type === "request.created" ||
          rec.type === "request.answered" ||
          rec.type === "request.cancelled" ||
          rec.type === "request.expired"
        ) {
          const id = (rec.data as { id?: unknown } | null)?.id;
          if (typeof id === "string" && id.length > 0) {
            keys.add(shareKey(id));
          } else {
            reset = true;
            break;
          }
          continue;
        }
        if (NOTE_EVENTS.has(rec.type)) {
          const data = rec.data as { memory?: unknown; note?: unknown } | null;
          if (typeof data?.memory === "string" && typeof data?.note === "string") {
            keys.add(noteKey(data.memory, data.note));
          } else {
            reset = true;
            break;
          }
        }
      }
      if (reset) return [{ kind: "reset" }];
      if (keys.size > 0) return [{ kind: "keys", keys: [...keys] }];
      return [];
    },
    snapshot(_partition, at) {
      if (!deps.db.open) return { rows: [], rev: `seq:${String(at.seq)}`, observedAt: at.at };
      const shares = deps.db.client.select().from(memoryPendingSharesTable).all().map(toShareRow);
      const notes = deps.db.client
        .select()
        .from(memoryNotesTable)
        .where(and(eq(memoryNotesTable.status, "live"), eq(memoryNotesTable.confirmed, 0)))
        .all()
        .map(toNoteRow);
      return {
        rows: [...shares, ...notes],
        rev: `seq:${String(at.seq)}`,
        observedAt: at.at,
      };
    },
    lookup(keys, at) {
      return {
        rows: lookupRows(deps.db, keys),
        rev: `seq:${String(at.seq)}`,
        observedAt: at.at,
      };
    },
    visible(auth, row) {
      if (row.kind === "share") {
        // Share questions are owner-only decisions.
        if (!auth.isOwner) return null;
        if (auth.audience === "publicLine" || auth.audience === "model") {
          return { ...row, purpose: null };
        }
        return row;
      }
      if (!canReadMemory(auth, deps.bind, row.memory)) return null;
      if (auth.audience === "publicLine" || (auth.audience === "model" && row.about === "owner")) {
        return {
          ...row,
          text: row.about === "owner" ? `Personal memory note (${row.memory})` : `Unconfirmed note (${row.memory})`,
        };
      }
      return row;
    },
  });

  const slice = defineSlice<MemoryReviewRow>({
    id: "memory.review",
    source,
    title: "Memory Review",
    more: target.screen("memory.review"),
    project(row): Item {
      if (row.kind === "share") {
        return {
          id: `memory.share/${row.requestId}`,
          subject: { kind: "request", id: row.requestId },
          decisionKey: `request:${row.requestId}`,
          severity: "act",
          short: `Share memory (${row.memory})`,
          title: `Confirm sharing note from ${row.memory}`,
          ...(row.purpose ? { subtitle: row.purpose } : {}),
          origin: "agent",
          measures: [{ kind: "count", value: row.revision, label: "rev" }],
          open: target.screen("memory.review", { memory: row.memory, note: row.note }),
          commands: ["memory.confirm"],
          related: [{ kind: "memory-note", id: row.note }],
        };
      }
      const measures: Measure[] = [{ kind: "count", value: row.sources, label: "sources" }];
      return {
        id: `memory.note/${row.memory}/${row.note}`,
        subject: { kind: "memory-note", id: row.note },
        severity: row.about === "owner" || row.top ? "notice" : "info",
        short: row.about === "owner" ? `Owner note (${row.memory})` : row.text.slice(0, 64),
        title: row.text,
        subtitle: `${row.memory}${row.project ? ` · ${row.project}` : ""}`,
        origin: "agent",
        measures,
        open: target.screen("memory.review", { memory: row.memory, note: row.note }),
        commands: ["memory.confirm", "memory.correct", "memory.retract", "memory.erase"],
        sortAt: row.changed,
      };
    },
  });

  const uiModule = defineUiModule({
    id: "memory",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "memory.review",
        title: "Memory",
        params: z.object({
          memory: z.string().optional(),
          page: z.string().optional(),
          note: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: [
          "memory.confirm",
          "memory.correct",
          "memory.retract",
          "memory.erase",
          "memory.consolidate",
          "memory.page.item.put",
          "memory.page.item.remove",
        ],
        description: "Agent memories, top-layer notes, structured pages, and pending share questions.",
      },
    ],
  });

  return { source, slice, uiModule };
}
