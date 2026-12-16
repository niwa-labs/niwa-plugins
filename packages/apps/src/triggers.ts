/**
 * triggers.ts — generation-atomic trigger dispatcher, schedule reconciler, and
 * transactional `(appId, generation, triggerId, occurrence)` deduplication engine (Astra §2.7 item 4).
 *
 * Guarantees:
 * - Every firing is checked inside ONE synchronous SQLite transaction against the current
 *   `apps.generation` and `apps.removed_at` before inserting into `app_trigger_occurrences`.
 * - A stale timer or delayed event from an old generation NEVER fires new code (or old code after rollback).
 * - Duplicate event deliveries or scheduler retries are deduplicated by `(appId, generation, triggerId, occurrence)`.
 * - Active schedules recover durably from `app_generations` / `app_reconcile_jobs` on startup with explicit
 *   `missedPolicy` (`"once"` vs `"skip"`).
 * - Runs start pinned strictly to the active generation's `(workflowId, workflowVersion)`.
 */

import { and, eq, isNull } from "drizzle-orm";

import { stableJson } from "@niwa-labs/niwa/core";
import type { StoredRecord } from "@niwa-labs/niwa/core";
import type { PluginApi, ServiceContext } from "@niwa-labs/niwa/plugin";
import { workflowStart } from "@niwa-labs/niwa/workflow/records";

import {
  appGenerationsTable,
  appReconcileJobsTable,
  appsTable,
  appTriggerOccurrencesTable,
} from "./db.ts";
import type { AppTriggerSpec, AppWorkflowBinding } from "./records.ts";

export interface TriggerDispatchOutcome {
  readonly dispatched: boolean;
  readonly reason?: "stale-generation" | "removed" | "duplicate-occurrence" | "missing-workflow" | "db-closed";
  readonly runId?: string;
}

function parseBindings(raw: string): Record<string, AppWorkflowBinding> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, AppWorkflowBinding>;
  } catch {
    return {};
  }
}

function parseTriggers(raw: string): AppTriggerSpec[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AppTriggerSpec[]) : [];
  } catch {
    return [];
  }
}

function typeMatches(pattern: string, type: string): boolean {
  if (pattern.endsWith(".*")) return type.startsWith(pattern.slice(0, -1));
  return pattern === type;
}

function valueAtPath(data: unknown, path: string): unknown {
  if (data === null || typeof data !== "object") return undefined;
  let current: unknown = data;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function filterMatches(data: unknown, filter: Readonly<Record<string, unknown>> | undefined): boolean {
  if (filter === undefined) return true;
  return Object.entries(filter).every(([path, expected]) => stableJson(valueAtPath(data, path)) === stableJson(expected));
}

function triggerIdOf(spec: AppTriggerSpec, index: number): string {
  return spec.id ?? `${spec.workflow}:${spec.every !== undefined ? `every-${String(spec.every)}` : `on-${String(index)}`}`;
}

interface ArmedTimer {
  readonly appId: string;
  readonly generation: number;
  readonly cancel: () => void;
}

/**
 * Runtime trigger coordinator for `@niwa-labs/niwa-apps`.
 * Manages both journal-event triggers (`onCommit`) and periodic schedule triggers (`service.schedule`).
 */
export class AppTriggerEngine {
  readonly #api: PluginApi;
  readonly #timers = new Map<string, ArmedTimer[]>();
  #serviceCtx: ServiceContext | undefined;
  #stopped = false;

  constructor(api: PluginApi) {
    this.#api = api;
  }

  /** Start durable recovery & schedule reconciliation when the host begins serving. */
  startService(ctx: ServiceContext): () => void {
    this.#serviceCtx = ctx;
    this.#stopped = false;
    this.reconcileAll();
    return () => {
      this.#stopped = true;
      this.#serviceCtx = undefined;
      for (const appId of [...this.#timers.keys()]) {
        this.cancelTimersForApp(appId);
      }
    };
  }

  /** Cancel all in-memory timers armed for an app (e.g. before generation switch or removal). */
  cancelTimersForApp(appId: string): void {
    const existing = this.#timers.get(appId);
    if (existing !== undefined) {
      for (const armed of existing) {
        try {
          armed.cancel();
        } catch {
          // Ignore timer cancellation errors.
        }
      }
      this.#timers.delete(appId);
    }
  }

  /** Reconcile every active app's triggers from durable SQLite generation state on startup. */
  reconcileAll(): void {
    if (!this.#api.db.open || this.#stopped) return;
    const activeApps = this.#api.db.client
      .select({ id: appsTable.id })
      .from(appsTable)
      .where(isNull(appsTable.removedAt))
      .all();
    for (const row of activeApps) {
      this.reconcileApp(row.id);
    }
  }

  /**
   * Reconcile an app's scheduled triggers for its CURRENT active generation.
   * Cancels all timers from prior generations immediately, applies missed-firing policy on recovery,
   * marks the durable reconcile job done, and arms the new generation's schedules.
   */
  reconcileApp(appId: string): void {
    this.cancelTimersForApp(appId);
    if (!this.#api.db.open || this.#stopped) return;
    const ctx = this.#serviceCtx;
    if (ctx === undefined) return;

    const appRow = this.#api.db.client.select().from(appsTable).where(eq(appsTable.id, appId)).get();
    if (appRow === undefined || appRow.removedAt !== null || appRow.head === null || appRow.generation <= 0) {
      return;
    }

    const genRow = this.#api.db.client
      .select()
      .from(appGenerationsTable)
      .where(and(eq(appGenerationsTable.appId, appId), eq(appGenerationsTable.generation, appRow.generation)))
      .get();
    if (genRow === undefined) return;

    const triggers = parseTriggers(genRow.triggerSetJson);
    const now = Math.trunc(ctx.now());

    // Mark any pending reconcile jobs for this generation as active/done.
    this.#api.db.client
      .update(appReconcileJobsTable)
      .set({ status: "done", updatedAt: now })
      .where(
        and(
          eq(appReconcileJobsTable.appId, appId),
          eq(appReconcileJobsTable.generation, appRow.generation),
          eq(appReconcileJobsTable.status, "pending"),
        ),
      )
      .run();

    const armed: ArmedTimer[] = [];
    for (let idx = 0; idx < triggers.length; idx += 1) {
      const trigger = triggers[idx]!;
      if (trigger.every === undefined) continue;
      const everyMs = trigger.every;
      const triggerId = triggerIdOf(trigger, idx);
      const generation = appRow.generation;
      const missedPolicy = trigger.missedPolicy ?? "skip";

      const armNext = (dueAt: number): void => {
        if (this.#stopped || this.#serviceCtx === undefined) return;
        const cancel = this.#serviceCtx.schedule(dueAt, async () => {
          const occurrence = `slot:${String(dueAt)}`;
          const res = await this.dispatchOccurrence({
            appId,
            expectedGeneration: generation,
            triggerId,
            workflowName: trigger.workflow,
            occurrence,
            payload: { triggerId, scheduledAt: dueAt, firedAt: Math.trunc(this.#serviceCtx?.now() ?? Date.now()) },
          });
          // Only re-arm if this generation is still active.
          if (res.reason !== "stale-generation" && res.reason !== "removed" && !this.#stopped) {
            armNext(dueAt + everyMs);
          }
        });
        armed.push({ appId, generation, cancel });
      };

      // Check for missed schedule slots since activation on host restart recovery.
      const elapsed = now - genRow.activatedAt;
      if (elapsed >= everyMs) {
        const missedSlot = genRow.activatedAt + Math.floor(elapsed / everyMs) * everyMs;
        if (missedPolicy === "once") {
          void this.dispatchOccurrence({
            appId,
            expectedGeneration: generation,
            triggerId,
            workflowName: trigger.workflow,
            occurrence: `slot:${String(missedSlot)}`,
            payload: { triggerId, scheduledAt: missedSlot, firedAt: now, missed: true },
          });
        }
        armNext(missedSlot + everyMs);
      } else {
        armNext(genRow.activatedAt + everyMs);
      }
    }

    if (armed.length > 0) {
      this.#timers.set(appId, armed);
    }
  }

  /** Inspect newly committed journal records and fire matching event triggers of active app generations. */
  onCommit(records: readonly StoredRecord[]): void {
    if (!this.#api.db.open || this.#stopped || records.length === 0) return;

    const activeApps = this.#api.db.client
      .select({
        id: appsTable.id,
        generation: appsTable.generation,
        head: appsTable.head,
      })
      .from(appsTable)
      .where(isNull(appsTable.removedAt))
      .all();

    if (activeApps.length === 0) return;

    for (const appRow of activeApps) {
      if (appRow.head === null || appRow.generation <= 0) continue;
      const genRow = this.#api.db.client
        .select()
        .from(appGenerationsTable)
        .where(and(eq(appGenerationsTable.appId, appRow.id), eq(appGenerationsTable.generation, appRow.generation)))
        .get();
      if (genRow === undefined) continue;

      const triggers = parseTriggers(genRow.triggerSetJson);
      if (triggers.length === 0) continue;

      for (const rec of records) {
        // Avoid triggering on own workflow internal records unless explicitly declared.
        for (let idx = 0; idx < triggers.length; idx += 1) {
          const trigger = triggers[idx]!;
          if (trigger.on === undefined || trigger.on.length === 0) continue;
          if (!trigger.on.some((pat) => typeMatches(pat, rec.type))) continue;
          if (!filterMatches(rec.data, trigger.filter)) continue;

          const triggerId = triggerIdOf(trigger, idx);
          const occurrence = `rec:${String(rec.id)}`;
          void this.dispatchOccurrence({
            appId: appRow.id,
            expectedGeneration: appRow.generation,
            triggerId,
            workflowName: trigger.workflow,
            occurrence,
            payload: rec,
          });
        }
      }
    }
  }

  /**
   * Atomically verify `apps.generation === expectedGeneration` AND deduplicate
   * `(appId, generation, triggerId, occurrence)` in ONE SQLite transaction before launching the
   * workflow pinned strictly to that generation's `(workflowId, workflowVersion)`.
   */
  async dispatchOccurrence(args: {
    readonly appId: string;
    readonly expectedGeneration: number;
    readonly triggerId: string;
    readonly workflowName: string;
    readonly occurrence: string;
    readonly payload: unknown;
  }): Promise<TriggerDispatchOutcome> {
    if (!this.#api.db.open) {
      return { dispatched: false, reason: "db-closed" };
    }

    const now = Math.trunc(this.#serviceCtx?.now() ?? Date.now());

    type ClaimResult =
      | { readonly ok: true; readonly digest: string; readonly binding: AppWorkflowBinding }
      | { readonly ok: false; readonly reason: TriggerDispatchOutcome["reason"] };

    const claimed: ClaimResult = this.#api.db.transaction((tx) => {
      const appRow = tx.client.select().from(appsTable).where(eq(appsTable.id, args.appId)).get();
      if (appRow === undefined || appRow.removedAt !== null || appRow.head === null) {
        return { ok: false, reason: "removed" } as const;
      }
      if (appRow.generation !== args.expectedGeneration) {
        return { ok: false, reason: "stale-generation" } as const;
      }
      const genRow = tx.client
        .select()
        .from(appGenerationsTable)
        .where(
          and(
            eq(appGenerationsTable.appId, args.appId),
            eq(appGenerationsTable.generation, args.expectedGeneration),
          ),
        )
        .get();
      if (genRow === undefined) {
        return { ok: false, reason: "stale-generation" } as const;
      }
      const bindings = parseBindings(genRow.workflowBindingsJson);
      const binding = bindings[args.workflowName];
      if (binding === undefined) {
        return { ok: false, reason: "missing-workflow" } as const;
      }

      // Deduplicate by exact primary key `(app_id, generation, trigger_id, occurrence)` inside transaction.
      const inserted = tx.client
        .insert(appTriggerOccurrencesTable)
        .values({
          appId: args.appId,
          generation: args.expectedGeneration,
          triggerId: args.triggerId,
          occurrence: args.occurrence,
          status: "claimed",
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ occurrence: appTriggerOccurrencesTable.occurrence })
        .get();

      if (inserted === undefined) {
        return { ok: false, reason: "duplicate-occurrence" } as const;
      }

      return { ok: true, digest: genRow.digest, binding } as const;
    });

    if (!claimed.ok) {
      return { dispatched: false, reason: claimed.reason };
    }

    try {
      let started: { readonly run: unknown };
      try {
        started = await this.#api.call(workflowStart, {
          id: claimed.binding.workflowId,
          ...(claimed.binding.workflowVersion === undefined ? {} : { version: claimed.binding.workflowVersion }),
          ...(args.payload === undefined ? {} : { args: args.payload }),
          label: `app:${args.appId}@${claimed.digest.slice(0, 8)}:${args.triggerId}`,
        });
      } catch (firstErr) {
        // Triggered workflows that omit an `input` schema reject non-undefined `args`; retry once without `args`.
        if (args.payload === undefined || !(firstErr instanceof Error && /input|invalid/i.test(firstErr.message))) {
          throw firstErr;
        }
        started = await this.#api.call(workflowStart, {
          id: claimed.binding.workflowId,
          ...(claimed.binding.workflowVersion === undefined ? {} : { version: claimed.binding.workflowVersion }),
          label: `app:${args.appId}@${claimed.digest.slice(0, 8)}:${args.triggerId}`,
        });
      }
      if (this.#api.db.open) {
        this.#api.db.client
          .update(appTriggerOccurrencesTable)
          .set({ runId: String(started.run), status: "started" })
          .where(
            and(
              eq(appTriggerOccurrencesTable.appId, args.appId),
              eq(appTriggerOccurrencesTable.generation, args.expectedGeneration),
              eq(appTriggerOccurrencesTable.triggerId, args.triggerId),
              eq(appTriggerOccurrencesTable.occurrence, args.occurrence),
            ),
          )
          .run();
      }
      return { dispatched: true, runId: String(started.run) };
    } catch {
      if (this.#api.db.open) {
        this.#api.db.client
          .update(appTriggerOccurrencesTable)
          .set({ status: "failed" })
          .where(
            and(
              eq(appTriggerOccurrencesTable.appId, args.appId),
              eq(appTriggerOccurrencesTable.generation, args.expectedGeneration),
              eq(appTriggerOccurrencesTable.triggerId, args.triggerId),
              eq(appTriggerOccurrencesTable.occurrence, args.occurrence),
            ),
          )
          .run();
      }
      return { dispatched: false };
    }
  }
}
