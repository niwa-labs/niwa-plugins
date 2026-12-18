/**
 * Shared test harness for `@niwa-labs/niwa-continuity`.
 *
 * Provides:
 * - `FakeSourcePort` with strict spy counters (proving zero send/turn/resume/compact/handoff
 *   or transcript mutation on protected sessions), pagination, truncation, and revocation.
 * - `memoryStandIn()` implementing `@niwa-labs/niwa-memory/records` (`memory.batch.commit`,
 *   `memory.list`, `memory.page.list`, `memory.page.get`, `memory.context`, `memory.erase`)
 *   without violating plugin import boundaries.
 * - `createContinuityHost()` booting a real Niwa host with `testClock`, owner client,
 *   and non-owner caller helpers.
 */

import { createHash } from "node:crypto";
import { action, actionName, owner, stableJson } from "@niwa-labs/niwa/core";
import type { ActionName, Caller, Principal, StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import {
  MEMORY_TYPES,
  NoteErased,
  memoryBatchCommit,
  memoryContext,
  memoryErase,
  memoryGet,
  memoryList,
  memoryNote,
  memoryPageGet,
  memoryPageItemPut,
  memoryPageList,
  memoryPageWrite,
} from "@niwa-labs/niwa-memory/records";
import type { BatchCommitReceipt, MemoryName, NoteId, NoteView, PageName, PageView } from "@niwa-labs/niwa-memory/records";
import { baseStack, connectAsOwner, createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import type { Host, TestClock } from "@niwa-labs/niwa/testing";

import { continuityPlugin, sha256Hex } from "../../src/index.ts";
import type {
  ContinuityController,
  ContinuityOptions,
  IsolatedHandoffRequest,
  IsolatedHandoffResponse,
  ObservedSessionMetadata,
  ReadRangeResult,
  ReadRecordBytesResult,
  SourcePort,
  TranscriptEntry,
  WarmHandoffRequest,
  WarmHandoffResponse,
} from "../../src/index.ts";

export interface StoredSessionRecord {
  metadata: ObservedSessionMetadata;
  entries: TranscriptEntry[];
  revoked?: boolean;
  initialDigest: string;
}

export class FakeSourcePort implements SourcePort {
  readonly sessions = new Map<string, StoredSessionRecord>();
  readonly spies = {
    sendCalls: [] as string[],
    turnCalls: [] as string[],
    resumeCalls: [] as string[],
    compactCalls: [] as string[],
    handoffCalls: [] as IsolatedHandoffRequest[],
    warmHandoffCalls: [] as WarmHandoffRequest[],
    readRangeCalls: [] as Array<{ installation: string; nativeId: string; after: number; through?: number }>,
    readRecordBytesCalls: [] as Array<{ installation: string; nativeId: string; recordId: string }>,
    listMetadataCalls: 0,
  };
  enableWarmHandoff = false;
  enableHumanWarmHandoff = false;
  warmHandoffHandler?: (req: WarmHandoffRequest, rec: StoredSessionRecord | undefined) => Promise<WarmHandoffResponse>;

  private sortedCache: ObservedSessionMetadata[] | null = null;

  private invalidateCache(): void {
    this.sortedCache = null;
  }

  private keyOf(installation: string, nativeId: string, incarnation = "inc-1"): string {
    return `${installation}:${nativeId}:${incarnation}`;
  }

  putSession(meta: ObservedSessionMetadata, entries: readonly TranscriptEntry[]): void {
    this.invalidateCache();
    const incarnation = meta.incarnation ?? "inc-1";
    const key = this.keyOf(meta.installation, meta.nativeId, incarnation);
    const list = entries.map((e) => ({ ...e }));
    const digest = sha256Hex(JSON.stringify(list));
    const prev = this.sessions.get(key);
    this.sessions.set(key, {
      metadata: { ...meta, incarnation, head: Math.max(meta.head ?? 0, list.length) },
      entries: list,
      revoked: false,
      initialDigest: prev?.initialDigest ?? digest,
    });
  }

  appendEntries(installation: string, nativeId: string, incarnation: string, more: readonly TranscriptEntry[], patchMeta?: Partial<ObservedSessionMetadata>): void {
    this.invalidateCache();
    const key = this.keyOf(installation, nativeId, incarnation);
    const rec = this.sessions.get(key);
    if (!rec) throw new Error(`No session ${key}`);
    rec.entries.push(...more.map((e) => ({ ...e })));
    const lastAt = more.at(-1)?.at ?? rec.metadata.lastMeaningfulAt;
    rec.metadata = {
      ...rec.metadata,
      ...patchMeta,
      head: rec.entries.length,
      lastMeaningfulAt: Math.max(rec.metadata.lastMeaningfulAt, lastAt),
    };
  }

  truncateOrReplace(installation: string, nativeId: string, newIncarnation: string, newEntries: readonly TranscriptEntry[], patchMeta?: Partial<ObservedSessionMetadata>): void {
    // Mark old incarnation entries missing/changed and register new incarnation.
    for (const [k, rec] of this.sessions) {
      if (k.startsWith(`${installation}:${nativeId}:`)) {
        rec.entries = [];
      }
    }
    const base = [...this.sessions.values()].find((r) => r.metadata.installation === installation && r.metadata.nativeId === nativeId)?.metadata;
    const prefixHash = sha256Hex(newEntries.map((e) => `${e.stableId}:${sha256Hex(e.text)}`).join("|"));
    this.putSession(
      {
        ...(base ?? {
          installation,
          nativeId,
          harness: installation,
          lastMeaningfulAt: newEntries.at(-1)?.at ?? Date.now(),
          head: newEntries.length,
        }),
        ...patchMeta,
        incarnation: newIncarnation,
        head: newEntries.length,
        prefixHash,
      },
      newEntries,
    );
  }

  revoke(installation: string, nativeId: string, incarnation = "inc-1"): void {
    this.invalidateCache();
    const rec = this.sessions.get(this.keyOf(installation, nativeId, incarnation));
    if (rec) rec.revoked = true;
  }

  transcriptUnchanged(installation: string, nativeId: string, incarnation = "inc-1"): boolean {
    const rec = this.sessions.get(this.keyOf(installation, nativeId, incarnation));
    if (!rec) return false;
    return sha256Hex(JSON.stringify(rec.entries)) === rec.initialDigest;
  }

  async listMetadata(opts: {
    readonly since?: number;
    readonly limit?: number;
    readonly cursor?: string;
    readonly managedOnly?: boolean;
    readonly runningOnly?: boolean;
  }) {
    this.spies.listMetadataCalls += 1;
    if (this.sortedCache === null || this.sortedCache.length !== this.sessions.size) {
      this.sortedCache = [...this.sessions.values()]
        .filter((r) => !r.revoked)
        .map((r) => r.metadata)
        .sort((a, b) => {
          if (a.lastMeaningfulAt !== b.lastMeaningfulAt) return b.lastMeaningfulAt - a.lastMeaningfulAt;
          if (a.installation !== b.installation) return a.installation < b.installation ? -1 : 1;
          return a.nativeId < b.nativeId ? -1 : a.nativeId > b.nativeId ? 1 : 0;
        });
    }
    let items = this.sortedCache;

    if (opts.since !== undefined) {
      items = items.filter((m) => m.lastMeaningfulAt >= opts.since!);
    }
    if (opts.managedOnly) {
      items = items.filter((m) => m.managedId != null || m.classification?.origin === "managed");
    }
    if (opts.runningOnly) {
      items = items.filter((m) => m.running === true);
    }

    const offset = opts.cursor ? Number(opts.cursor) : 0;
    const limit = opts.limit ?? 200;
    const slice = items.slice(offset, offset + limit);
    const nextCursor = offset + limit < items.length ? String(offset + limit) : undefined;
    return { items: slice, nextCursor };
  }

  async readRange(opts: {
    readonly installation: string;
    readonly nativeId: string;
    readonly incarnation?: string;
    readonly after: number;
    readonly through?: number;
  }): Promise<ReadRangeResult> {
    this.spies.readRangeCalls.push({
      installation: opts.installation,
      nativeId: opts.nativeId,
      after: opts.after,
      through: opts.through,
    });
    const incarnation = opts.incarnation ?? "inc-1";
    const rec = this.sessions.get(this.keyOf(opts.installation, opts.nativeId, incarnation));
    if (!rec) {
      return { incarnation, through: opts.after, prefixHash: null, entries: [], accessRev: "v1", status: "missing" };
    }
    if (rec.revoked) {
      return { incarnation, through: opts.after, prefixHash: null, entries: [], accessRev: "revoked", status: "revoked" };
    }
    const through = opts.through === undefined ? rec.entries.length : Math.min(opts.through, rec.entries.length);
    const slice = rec.entries.filter((e) => e.ord >= opts.after && e.ord < through);
    return {
      incarnation,
      through,
      prefixHash: rec.metadata.prefixHash ?? null,
      entries: slice,
      accessRev: rec.metadata.accessRev ?? "v1",
      status: "available",
    };
  }

  async readRecordBytes(opts: {
    readonly installation: string;
    readonly nativeId: string;
    readonly incarnation: string;
    readonly recordId: string;
  }): Promise<ReadRecordBytesResult> {
    this.spies.readRecordBytesCalls.push({
      installation: opts.installation,
      nativeId: opts.nativeId,
      recordId: opts.recordId,
    });
    const rec = this.sessions.get(this.keyOf(opts.installation, opts.nativeId, opts.incarnation));
    if (!rec) return { status: "missing" };
    if (rec.revoked) return { status: "revoked" };
    const entry = rec.entries.find((e) => e.stableId === opts.recordId);
    if (!entry) return { status: "missing" };
    return { status: "available", bytes: Buffer.from(entry.text, "utf8") };
  }

  get isolatedHandoff(): ((req: IsolatedHandoffRequest) => Promise<IsolatedHandoffResponse>) | undefined {
    if (!this.enableWarmHandoff) return undefined;
    return async (req) => {
      this.spies.handoffCalls.push(req);
      const res = await this.readRange({
        installation: req.installation,
        nativeId: req.nativeId,
        incarnation: req.incarnation,
        after: req.lo,
        through: req.hi,
      });
      return {
        entries: res.entries,
        usage: { inputTokens: 120, outputTokens: 40, cachedReadTokens: 100 },
      };
    };
  }

  get warmHandoff(): ((req: WarmHandoffRequest) => Promise<WarmHandoffResponse>) | undefined {
    if (!this.enableHumanWarmHandoff) return undefined;
    return async (req) => {
      this.spies.warmHandoffCalls.push(req);
      this.spies.resumeCalls.push(req.openSession ?? `${req.installation}:${req.nativeId}`);
      const rec = this.sessions.get(this.keyOf(req.installation, req.nativeId, req.incarnation));
      if (this.warmHandoffHandler) {
        return this.warmHandoffHandler(req, rec);
      }
      const replyJson = JSON.stringify({
        title: "Тёплый хэндофф человеческой сессии",
        goal: "Собрать структурированный хэндофф до истечения кэша",
        delta: "Зафиксировали решения и текущий статус работы",
        handoff: {
          goal: "Собрать структурированный хэндофф до истечения кэша",
          state: "Зафиксировали решения и текущий статус работы",
          verified: ["Кэш сессии оставался тёплым"],
          limits: [],
          remaining: [],
          next: "Продолжить после возвращения владельца",
        },
        points: [
          {
            kind: "decision",
            text: "Собран тёплый хэндофф до протухания кэша",
            actor: "assistant",
            status: "current",
            evidenceIdx: 0,
          },
        ],
      });
      return {
        text: replyJson,
        usage: { inputTokens: 150, outputTokens: 80, cachedReadTokens: 120 },
      };
    };
  }
}

/**
 * Stand-in Memory plugin strictly implementing `@niwa-labs/niwa-memory/records` contracts
 * (including CAS `memory.batch.commit`, receipts, `memory.page.get`, `memory.context`, and `memory.erase`)
 * so Continuity tests stay 100% boundary-compliant.
 */
export function memoryStandIn(opts: {
  readonly failCommitWith?: () => Error | null;
  readonly isOwner?: (caller: Caller) => boolean;
} = {}): { readonly plugin: Plugin; readonly stats: { batchCommits: number; noteWrites: number } } {
  const stats = { batchCommits: 0, noteWrites: 0 };
  const notes = new Map<string, NoteView>();
  const pages = new Map<string, PageView>();
  const receipts = new Map<string, { payloadHash: string; receipt: BatchCommitReceipt }>();
  let seqCounter = 10;

  const noteKey = (mem: string, id: string) => `${mem}:${id}`;
  const pageKey = (mem: string, page: string) => `${mem}:${page}`;
  const checkOwner = (caller: Caller) =>
    opts.isOwner ? opts.isOwner(caller) : caller.kind === "client" && caller.principal?.kind === "owner";

  const mod = plugin("memory", (api) => {
    api.declare(...MEMORY_TYPES);

    api.action(
      action(memoryNote, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input) => {
          stats.noteWrites += 1;
          const mem = (input.memory ?? "rin") as MemoryName;
          const id = `note-${createHash("sha256").update(`${mem}:${input.text}:${++seqCounter}`).digest("hex").slice(0, 12)}` as NoteId;
          const view: NoteView = {
            memory: mem,
            note: id,
            text: input.text,
            ...(input.detail ? { detail: input.detail } : {}),
            about: input.about,
            ...(input.project ? { project: input.project } : {}),
            source: input.source,
            by: owner,
            status: "live",
            confirmed: input.source.kind === "owner",
            sources: 1,
            top: false,
            pinned: false,
            revision: 1,
            changed: Date.now(),
            written: seqCounter,
            seq: seqCounter,
          };
          notes.set(noteKey(mem, id), view);
          return { memory: mem, note: id, corroborated: false };
        },
      }),
    );

    api.action(
      action(memoryGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const mem = (input.memory ?? "rin") as MemoryName;
          const found = notes.get(noteKey(mem, input.note));
          if (!found) throw new Error(`no note ${input.note}`);
          return found;
        },
      }),
    );

    api.action(
      action(memoryList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const mem = (input.memory ?? "rin") as MemoryName;
          const matching = [...notes.values()]
            .filter((n) => n.memory === mem && n.status === "live")
            .filter((n) => input.project === undefined || n.project === undefined || n.project === input.project)
            .map((n) => ({
              note: n.note,
              text: n.text,
              about: n.about,
              ...(n.project ? { project: n.project } : {}),
              revision: n.revision,
            }));
          return { memory: mem, notes: matching, total: matching.length };
        },
      }),
    );

    api.action(
      action(memoryPageWrite, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input) => {
          const mem = (input.memory ?? "rin") as MemoryName;
          const prev = pages.get(pageKey(mem, input.page));
          const rev = (prev?.revision ?? 0) + 1;
          seqCounter += 1;
          pages.set(pageKey(mem, input.page), {
            memory: mem,
            page: input.page,
            title: input.title,
            ...(input.project ? { project: input.project } : {}),
            revision: rev,
            by: owner,
            seq: seqCounter,
            totalItems: prev?.items.length ?? 0,
            items: prev?.items ?? [],
          });
          return { page: input.page, revision: rev };
        },
      }),
    );

    api.action(
      action(memoryPageItemPut, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input) => {
          const mem = (input.memory ?? "rin") as MemoryName;
          const page = pages.get(pageKey(mem, input.page));
          if (!page) throw new Error(`no page ${input.page}`);
          const note = notes.get(noteKey(mem, input.note));
          if (!note || note.status !== "live") throw new Error(`no live note ${input.note}`);
          const rest = page.items.filter((i) => i.item !== input.item);
          const nextItems = [
            ...rest,
            {
              item: input.item,
              note: note.note,
              position: input.position,
              ...(input.context ? { context: input.context } : {}),
              text: note.text,
              source: note.source,
            },
          ].sort((a, b) => a.position - b.position || (a.item < b.item ? -1 : 1));
          const rev = page.revision + 1;
          seqCounter += 1;
          pages.set(pageKey(mem, input.page), { ...page, revision: rev, seq: seqCounter, totalItems: nextItems.length, items: nextItems });
          return { page: input.page, revision: rev };
        },
      }),
    );

    api.action(
      action(memoryPageList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const mem = (input.memory ?? "rin") as MemoryName;
          const matching = [...pages.values()]
            .filter((p) => p.memory === mem)
            .filter((p) => input.project === undefined || p.project === undefined || p.project === input.project)
            .map((p) => ({
              page: p.page,
              title: p.title,
              ...(p.project ? { project: p.project } : {}),
              revision: p.revision,
            }));
          return { memory: mem, pages: matching };
        },
      }),
    );

    api.action(
      action(memoryPageGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const mem = (input.memory ?? "rin") as MemoryName;
          const page = pages.get(pageKey(mem, input.page));
          if (!page) throw new Error(`no page ${input.page}`);
          // Refresh live note texts.
          const liveItems = page.items
            .map((i) => {
              const n = notes.get(noteKey(mem, i.note));
              if (!n || n.status !== "live") return null;
              return { ...i, text: n.text, source: n.source };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null);
          return { ...page, totalItems: liveItems.length, items: liveItems };
        },
      }),
    );

    api.action(
      action(memoryContext, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const mem = input.memory;
          const q = input.query.toLowerCase().split(/\s+/).filter(Boolean);
          const matching = [...notes.values()]
            .filter((n) => n.memory === mem && n.status === "live")
            .filter((n) => input.project === undefined || n.project === undefined || n.project === input.project)
            .filter((n) => q.some((w) => n.text.toLowerCase().includes(w)))
            .map((n) => ({
              note: n.note,
              text: n.text,
              about: n.about,
              ...(n.project ? { project: n.project } : {}),
              confirmed: n.confirmed,
              source: { owner: { kind: "agent" as const, id: mem }, note: n.note, seq: n.seq },
            }));
          return {
            memory: { kind: "agent" as const, id: mem },
            for: input.for ?? owner,
            at: seqCounter,
            items: matching,
            withheld: [],
          };
        },
      }),
    );

    api.action(
      action(memoryErase, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          const mem = (input.memory ?? "rin") as MemoryName;
          const n = notes.get(noteKey(mem, input.note));
          if (n) {
            notes.set(noteKey(mem, input.note), { ...n, status: "erased", text: "", detail: undefined });
          }
          ctx.db.transaction((tx) => {
            tx.emit(NoteErased, { memory: mem, note: input.note, by: owner });
          });
          return { note: input.note };
        },
      }),
    );

    api.action(
      action(memoryBatchCommit, {
        recovery: "repeat-with-key",
        effect: "record",
        world: "niwa",
        run: (input, ctx) => {
          if (!checkOwner(ctx.caller)) {
            const err = new Error("only the owner may commit a memory batch") as Error & { code: string };
            err.code = "not-owner";
            throw err;
          }
          const injectedErr = opts.failCommitWith?.();
          if (injectedErr) throw injectedErr;

          const rKey = `owner:${input.memory}:${input.operation}`;
          const prev = receipts.get(rKey);
          if (prev !== undefined) {
            if (prev.payloadHash === input.payloadHash) return prev.receipt;
            const err = new Error("idempotency conflict") as Error & { code: string };
            err.code = "idempotency-conflict";
            throw err;
          }

          // CAS check.
          const staleIds: string[] = [];
          for (const exp of input.expected) {
            if (exp.kind === "note") {
              const cur = notes.get(noteKey(input.memory, exp.id));
              if (exp.rev === null ? cur !== undefined : !cur || cur.status !== "live" || cur.revision !== exp.rev) {
                staleIds.push(exp.id);
              }
            } else {
              const cur = pages.get(pageKey(input.memory, exp.id));
              if (exp.rev === null ? cur !== undefined : !cur || cur.revision !== exp.rev) {
                staleIds.push(exp.id);
              }
            }
          }
          if (staleIds.length > 0) {
            const err = new Error(`stale expected revisions: ${staleIds.join(", ")}`) as Error & {
              code: string;
              staleIds: string[];
            };
            err.code = "stale-batch";
            err.staleIds = staleIds;
            throw err;
          }

          stats.batchCommits += 1;
          const tempToNote = new Map<string, NoteId>();
          const created: Array<{ temp: string; note: NoteId }> = [];
          const versions = new Map<string, { kind: "note" | "page"; id: string; rev: number }>();

          for (const mut of input.mutations) {
            seqCounter += 1;
            if (mut.kind === "note.create") {
              const id = `note-${createHash("sha256").update(`${input.operation}:${mut.temp}`).digest("hex").slice(0, 12)}` as NoteId;
              notes.set(noteKey(input.memory, id), {
                memory: input.memory,
                note: id,
                text: mut.text,
                about: mut.about,
                ...(input.project ? { project: input.project } : {}),
                source: { kind: "record", record: mut.sourceRecord },
                by: owner,
                status: "live",
                confirmed: false,
                sources: 1,
                top: false,
                pinned: false,
                revision: 1,
                changed: Date.now(),
                written: seqCounter,
                seq: seqCounter,
              });
              tempToNote.set(mut.temp, id);
              created.push({ temp: mut.temp, note: id });
              versions.set(`note:${id}`, { kind: "note", id, rev: 1 });
            } else if (mut.kind === "note.correct") {
              const cur = notes.get(noteKey(input.memory, mut.note))!;
              const rev = cur.revision + 1;
              notes.set(noteKey(input.memory, mut.note), {
                ...cur,
                text: mut.text,
                revision: rev,
                confirmed: false,
                source: { kind: "record", record: mut.sourceRecord },
                seq: seqCounter,
              });
              versions.set(`note:${mut.note}`, { kind: "note", id: mut.note, rev });
            } else if (mut.kind === "note.retract") {
              const cur = notes.get(noteKey(input.memory, mut.note))!;
              notes.set(noteKey(input.memory, mut.note), { ...cur, status: "retracted", seq: seqCounter });
              versions.set(`note:${mut.note}`, { kind: "note", id: mut.note, rev: cur.revision });
            } else if (mut.kind === "page.create") {
              pages.set(pageKey(input.memory, mut.page), {
                memory: input.memory,
                page: mut.page,
                title: mut.title,
                ...(input.project ? { project: input.project } : {}),
                revision: 1,
                by: owner,
                seq: seqCounter,
                totalItems: 0,
                items: [],
              });
              versions.set(`page:${mut.page}`, { kind: "page", id: mut.page, rev: 1 });
            } else if (mut.kind === "item.put") {
              const page = pages.get(pageKey(input.memory, mut.page))!;
              const noteId = tempToNote.get(mut.noteOrTemp) ?? (mut.noteOrTemp as NoteId);
              const note = notes.get(noteKey(input.memory, noteId))!;
              const rest = page.items.filter((i) => i.item !== mut.item);
              const items = [
                ...rest,
                {
                  item: mut.item,
                  note: noteId,
                  position: mut.position,
                  ...(mut.context ? { context: mut.context } : {}),
                  text: note.text,
                  source: note.source,
                },
              ].sort((a, b) => a.position - b.position || (a.item < b.item ? -1 : 1));
              const rev = page.revision + 1;
              pages.set(pageKey(input.memory, mut.page), { ...page, revision: rev, seq: seqCounter, totalItems: items.length, items });
              versions.set(`page:${mut.page}`, { kind: "page", id: mut.page, rev });
            } else if (mut.kind === "item.remove") {
              const page = pages.get(pageKey(input.memory, mut.page))!;
              const items = page.items.filter((i) => i.item !== mut.item);
              const rev = page.revision + 1;
              pages.set(pageKey(input.memory, mut.page), { ...page, revision: rev, seq: seqCounter, totalItems: items.length, items });
              versions.set(`page:${mut.page}`, { kind: "page", id: mut.page, rev });
            }
          }

          seqCounter += 1;
          const receipt: BatchCommitReceipt = {
            operation: input.operation,
            payloadHash: input.payloadHash,
            receiptId: `rcpt-${sha256Hex(`${rKey}:${input.payloadHash}`).slice(0, 16)}`,
            seq: seqCounter,
            created,
            versions: [...versions.values()],
          };
          receipts.set(rKey, { payloadHash: input.payloadHash, receipt });
          return receipt;
        },
      }),
    );
  });

  return { plugin: mod, stats };
}

type Home = Awaited<ReturnType<typeof tempHome>>;

export interface ContinuityTestHost {
  readonly host: Host;
  readonly clock: TestClock;
  /** Advance fake clock monotonically to target epoch ms. */
  setClock(targetMs: number): void;
  readonly home: string;
  readonly port: FakeSourcePort;
  readonly controller: ContinuityController;
  readonly memoryStats?: { batchCommits: number; noteWrites: number };
  /** Call action as authenticated owner client (real owner principal token!). */
  ownerCall<O = unknown>(name: string, input: unknown): Promise<O>;
  /** Call action directly as host (useful for custom caller tests or non-owner checks). */
  callAs<O = unknown>(principal: Principal | null, name: string, input: unknown): Promise<O>;
  records(): Promise<StoredRecord[]>;
  leave(): Promise<Home>;
  close(): Promise<void>;
}

const openHosts: ContinuityTestHost[] = [];

export async function closeAllContinuityHosts(): Promise<void> {
  for (const h of openHosts.splice(0)) await h.close();
}

export async function createContinuityHost(opts: {
  readonly startMs?: number;
  readonly home?: Home;
  readonly withMemory?: boolean;
  readonly port?: FakeSourcePort;
  readonly memoryFailCommitWith?: () => Error | null;
  readonly continuity?: Omit<ContinuityOptions, "sourcePort" | "onReady">;
} = {}): Promise<ContinuityTestHost> {
  const home = opts.home ?? (await tempHome());
  const clock = testClock(opts.startMs ?? Date.UTC(2026, 11, 1, 10, 0, 0));
  const port = opts.port ?? new FakeSourcePort();
  const niwa = createNiwa({ home: home.path, clock });

  let controller!: ContinuityController;
  let speakingPrincipal: Principal | null | undefined = undefined;

  const isOwner = (caller: Caller): boolean => {
    if (caller.kind === "client" && caller.principal?.kind === "owner") return true;
    if (caller.kind === "host" && speakingPrincipal?.kind === "owner") return true;
    return false;
  };

  const mem = opts.withMemory === false ? undefined : memoryStandIn({ failCommitWith: opts.memoryFailCommitWith, isOwner });

  const cont = continuityPlugin({
    reconcileIntervalMs: 0,
    ...opts.continuity,
    sourcePort: port,
    authorizeOwner: opts.continuity?.authorizeOwner ?? isOwner,
    onReady: (c) => {
      controller = c;
    },
  });

  niwa.use(...baseStack().plugins, ...(mem ? [mem.plugin] : []), cont);
  await niwa.serve();

  const ownerClient = await connectAsOwner(home.path);
  let closed = false;

  const made: ContinuityTestHost = {
    host: niwa,
    clock,
    setClock(targetMs: number) {
      const delta = targetMs - clock.now();
      if (delta > 0) clock.advance(delta);
    },
    home: home.path,
    port,
    controller,
    memoryStats: mem?.stats,
    async ownerCall<O>(name: string, input: unknown): Promise<O> {
      return (await ownerClient.call(actionName(name) as ActionName, input as never)) as O;
    },
    async callAs<O>(principal: Principal | null, name: string, input: unknown): Promise<O> {
      speakingPrincipal = principal;
      try {
        return (await niwa.call(actionName(name) as ActionName, input as never)) as O;
      } finally {
        speakingPrincipal = undefined;
      }
    },
    records: () => niwa.records.read(),
    async leave() {
      if (closed) return home;
      closed = true;
      await ownerClient.close();
      await niwa.close();
      return home;
    },
    async close() {
      if (closed) return;
      closed = true;
      await ownerClient.close();
      await niwa.close();
      await home.cleanup();
    },
  };

  openHosts.push(made);
  return made;
}
