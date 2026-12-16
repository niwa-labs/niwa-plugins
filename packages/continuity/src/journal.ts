/**
 * Transactional outbox and metadata-only journal publisher for `@niwa-labs/niwa-continuity`
 * (Specification Section 8).
 *
 * Every emitted record passes through its strict Section 8 Zod schema so prompts, quotes,
 * titles, URLs, raw errors, or dream plaintext can never enter the append-only journal.
 */

import { randomBytes } from "node:crypto";
import { and, asc, eq, lte } from "drizzle-orm";
import type { z } from "zod";
import { recordId } from "@niwa-labs/niwa/core";
import type { EmitOptions, RecordType, StoredRecord } from "@niwa-labs/niwa/core";
import type { ActionDbTransaction, PluginDb, PluginDbTransaction } from "@niwa-labs/niwa/plugin";

import { sha256Hex } from "./contracts.ts";
import {
  ContinuityCapsuleCreated,
  ContinuityDistillChanged,
  ContinuityDistillConfigured,
  ContinuityDreamApplied,
  ContinuityDreamChanged,
  ContinuityDreamDecided,
  ContinuityEvidenceChanged,
  ContinuitySignalChanged,
  ContinuitySourceChanged,
  ContinuityTriggerChanged,
  ContinuityViewChanged,
  ContinuityWorkstreamChanged,
} from "./records.ts";
import { continuityOutboxTable } from "./schema.ts";

export type ContinuityTx = PluginDbTransaction | ActionDbTransaction;

export const CONTINUITY_RECORD_MAP = {
  "continuity.source.changed": ContinuitySourceChanged,
  "continuity.distill.configured": ContinuityDistillConfigured,
  "continuity.distill.changed": ContinuityDistillChanged,
  "continuity.capsule.created": ContinuityCapsuleCreated,
  "continuity.workstream.changed": ContinuityWorkstreamChanged,
  "continuity.trigger.changed": ContinuityTriggerChanged,
  "continuity.signal.changed": ContinuitySignalChanged,
  "continuity.dream.changed": ContinuityDreamChanged,
  "continuity.dream.decided": ContinuityDreamDecided,
  "continuity.dream.applied": ContinuityDreamApplied,
  "continuity.evidence.changed": ContinuityEvidenceChanged,
  "continuity.view.changed": ContinuityViewChanged,
} as const;

export type ContinuityRecordName = keyof typeof CONTINUITY_RECORD_MAP;
export type ContinuityRecordData<K extends ContinuityRecordName> = z.output<(typeof CONTINUITY_RECORD_MAP)[K]["schema"]>["data"];

export function makeId(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

/** Opaque scope identifier safe for Section 8 journal records (never embeds filesystem paths). */
export function opaqueScopeId(scope: string): string {
  if (scope === "@host") return "host";
  if (!scope.includes("/") && !scope.includes("\\") && scope.length <= 64) return scope;
  return `scp-${sha256Hex(scope).slice(0, 16)}`;
}

export interface PublishEventInput<K extends ContinuityRecordName> {
  readonly type: K;
  readonly scope: string;
  readonly entityId: string;
  readonly rev: number;
  readonly at: number;
  readonly correlationId?: string;
  readonly causationId?: string | null;
  readonly eventId?: string;
  readonly data: ContinuityRecordData<K>;
}

/**
 * Atomically record an outbox entry and emit the metadata-only journal record inside the
 * active SQLite+journal transaction. Returns the committed journal `seq` and `eventId`.
 */
export function publishEvent<K extends ContinuityRecordName>(
  tx: ContinuityTx,
  input: PublishEventInput<K>,
): { readonly eventId: string; readonly seq: number } {
  const recType = CONTINUITY_RECORD_MAP[input.type] as RecordType<unknown>;
  const eventId = input.eventId ?? makeId("evt");
  const payload = recType.schema.parse({
    v: 1,
    eventId,
    scopeId: opaqueScopeId(input.scope),
    entityId: input.entityId,
    rev: input.rev,
    at: input.at,
    correlationId: input.correlationId ?? eventId,
    causationId: input.causationId ?? null,
    origin: "continuity",
    data: input.data,
  });

  const stored = tx.emit(recType, payload, { id: recordId(eventId) });
  const seq = Number(stored.seq);

  tx.insert(continuityOutboxTable)
    .values({
      id: eventId,
      scope: input.scope,
      kind: input.type,
      ref: input.entityId,
      payloadJson: JSON.stringify(payload),
      state: "published",
      availableAt: input.at,
      leaseUntil: null,
      fence: 1,
      attempts: 1,
    })
    .onConflictDoNothing()
    .run();

  return { eventId, seq };
}

/**
 * Enqueue a metadata-only journal record into `continuity_outbox` for deferred publishing
 * (used when writing outside a native emit transaction or testing crash recovery).
 */
export function enqueueOutbox<K extends ContinuityRecordName>(
  tx: ContinuityTx,
  input: PublishEventInput<K>,
): { readonly eventId: string } {
  const recType = CONTINUITY_RECORD_MAP[input.type] as RecordType<unknown>;
  const eventId = input.eventId ?? makeId("evt");
  const payload = recType.schema.parse({
    v: 1,
    eventId,
    scopeId: opaqueScopeId(input.scope),
    entityId: input.entityId,
    rev: input.rev,
    at: input.at,
    correlationId: input.correlationId ?? eventId,
    causationId: input.causationId ?? null,
    origin: "continuity",
    data: input.data,
  });

  tx.insert(continuityOutboxTable)
    .values({
      id: eventId,
      scope: input.scope,
      kind: input.type,
      ref: input.entityId,
      payloadJson: JSON.stringify(payload),
      state: "pending",
      availableAt: input.at,
      leaseUntil: null,
      fence: 0,
      attempts: 0,
    })
    .onConflictDoNothing()
    .run();

  return { eventId };
}

/** Flush any pending outbox records idempotently using fencing leases. */
export async function flushOutbox(
  db: PluginDb,
  emit: <T>(type: RecordType<T>, data: T, opts?: EmitOptions) => Promise<StoredRecord>,
  now: number,
  limit = 50,
): Promise<number> {
  if (!db.open) return 0;
  const leased: Array<{ id: string; kind: ContinuityRecordName; payload: unknown; fence: number }> = [];

  db.transaction((tx) => {
    const due = tx
      .select()
      .from(continuityOutboxTable)
      .where(and(eq(continuityOutboxTable.state, "pending"), lte(continuityOutboxTable.availableAt, now)))
      .orderBy(asc(continuityOutboxTable.availableAt), asc(continuityOutboxTable.id))
      .limit(limit)
      .all();

    for (const row of due) {
      if (!(row.kind in CONTINUITY_RECORD_MAP)) continue;
      const nextFence = row.fence + 1;
      tx.update(continuityOutboxTable)
        .set({ state: "leased", leaseUntil: now + 30_000, fence: nextFence, attempts: row.attempts + 1 })
        .where(and(eq(continuityOutboxTable.id, row.id), eq(continuityOutboxTable.fence, row.fence)))
        .run();
      leased.push({
        id: row.id,
        kind: row.kind as ContinuityRecordName,
        payload: JSON.parse(row.payloadJson),
        fence: nextFence,
      });
    }
  });

  let published = 0;
  for (const item of leased) {
    const recType = CONTINUITY_RECORD_MAP[item.kind] as RecordType<unknown>;
    try {
      const validated = recType.schema.parse(item.payload);
      await emit(recType, validated, { id: recordId(item.id) });
      db.transaction((tx) => {
        tx.update(continuityOutboxTable)
          .set({ state: "published", leaseUntil: null })
          .where(and(eq(continuityOutboxTable.id, item.id), eq(continuityOutboxTable.fence, item.fence)))
          .run();
      });
      published += 1;
    } catch {
      db.transaction((tx) => {
        tx.update(continuityOutboxTable)
          .set({ state: "pending", leaseUntil: null, availableAt: now + 5_000 })
          .where(and(eq(continuityOutboxTable.id, item.id), eq(continuityOutboxTable.fence, item.fence)))
          .run();
      });
    }
  }
  return published;
}
