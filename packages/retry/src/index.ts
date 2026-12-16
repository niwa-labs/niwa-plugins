import { fileURLToPath } from "node:url";
import { SCRIPT_PACKAGE, plugin } from "@niwa-labs/niwa/plugin";
import type { PluginApi, PluginMigration } from "@niwa-labs/niwa/plugin";
import {
  SESSION_RETRY,
  SessionRetryCancelled,
  SessionRetryScheduled,
  SessionRetryStopped,
  SessionTurnSettled,
  sessionRetryAdopt,
} from "@niwa-labs/niwa/sessions/records";
import type { SessionRetryContext, SessionRetryDecision, SessionRetryProvider } from "@niwa-labs/niwa/sessions/records";

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

/**
 * Schema migrations for `@niwa-labs/niwa-retry`.
 *
 * v1 `retry_pending` is retained read-only through rollback retention so legacy rows
 * can be reconciled and handed off once to the host sessions resilience engine via
 * `session.retry.adopt` (Section 2.4 & 7.2). v2 tracks acknowledged adoptions without
 * mutating or deleting v1 rows.
 */
export const RETRY_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_retry_pending",
    sql: `
CREATE TABLE IF NOT EXISTS retry_pending (
  key       TEXT PRIMARY KEY,
  session   TEXT NOT NULL,
  operation TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    name: "create_retry_pending_adopted",
    sql: `
CREATE TABLE IF NOT EXISTS retry_pending_adopted (
  key        TEXT PRIMARY KEY,
  adopted_at INTEGER NOT NULL,
  outcome    TEXT NOT NULL
);
`,
  },
];

export interface RetryPluginOptions {
  /**
   * Optional custom pure policy override narrowing or delaying retries.
   * May return `"stop"` or `{ delayMs }` (it can never waive admission, lower a provider floor,
   * or resubmit an ambiguous operation — enforced by the host sessions engine).
   */
  readonly decide?: (context: SessionRetryContext) => "stop" | { readonly delayMs: number };
  /** Base exponential backoff in ms for rate-limit policy floor (default 1000 ms). */
  readonly baseMs?: number;
  /** Maximum exponential backoff cap in ms for rate-limit policy floor (default 60000 ms). */
  readonly maxMs?: number;
  /** Optional ceiling on additional attempts allowed by this policy offer. */
  readonly maxAttempts?: number;
}

export interface LegacyAdoptionSummary {
  readonly adopted: string[];
  readonly skipped: Array<{ key: string; reason: string }>;
}

/**
 * Reconcile legacy v1 `retry_pending` rows and any `SessionRetryScheduled` journal entries missing
 * rows (where the v1 handler deleted early before dispatch) and hand off provably pending retries
 * once to the host sessions scheduler via `session.retry.adopt` (Section 7.2).
 *
 * Keeps `retry_pending` strictly read-only and records every acknowledged handoff in
 * `retry_pending_adopted`.
 */
export async function adoptLegacyRetryPending(api: PluginApi, now = Date.now()): Promise<LegacyAdoptionSummary> {
  if (!api.db.open) return { adopted: [], skipped: [] };

  const alreadyAdopted = new Set(
    api.db.sqlite
      .query<{ key: string }, []>("SELECT key FROM retry_pending_adopted")
      .all()
      .map((r) => r.key),
  );

  const pendingRows = api.db.sqlite
    .query<{ key: string; session: string; operation: string }, []>(
      "SELECT key, session, operation FROM retry_pending",
    )
    .all();

  const knownV1Ops = new Set<string>();
  const candidates = new Map<
    string,
    { key: string; session: string; operation: string; dueAt?: number }
  >();
  for (const row of pendingRows) {
    knownV1Ops.add(row.operation);
    if (alreadyAdopted.has(row.key) || alreadyAdopted.has(`op:${row.operation}`)) continue;
    candidates.set(row.operation, {
      key: row.key,
      session: row.session,
      operation: row.operation,
    });
  }

  // Correlate with journal records: recover dueAt, discover early-deleted scheduled retries,
  // and filter out operations that already settled, cancelled, or stopped.
  const terminalOps = new Set<string>();
  const reader = api.journal?.();
  if (reader !== undefined) {
    try {
      const records = reader.since(
        0 as never,
        [SessionRetryScheduled.name, SessionRetryCancelled.name, SessionRetryStopped.name, SessionTurnSettled.name],
        1000,
      );
      for (const rec of records) {
        if (rec.type === SessionTurnSettled.name) {
          const d = rec.data as { operation?: string };
          if (typeof d.operation === "string") terminalOps.add(d.operation);
        } else if (rec.type === SessionRetryStopped.name) {
          const d = rec.data as { operation?: string };
          if (typeof d.operation === "string") terminalOps.add(d.operation);
        } else if (rec.type === SessionRetryScheduled.name) {
          const d = rec.data as { session?: string; operation?: string; dueAt?: number };
          if (typeof d.operation === "string" && typeof d.session === "string") {
            const existing = candidates.get(d.operation);
            if (existing !== undefined) {
              existing.dueAt = typeof d.dueAt === "number" ? d.dueAt : existing.dueAt;
            } else if (!knownV1Ops.has(d.operation) && !alreadyAdopted.has(`op:${d.operation}`)) {
              const syntheticKey = `legacy-scheduled:${d.operation}`;
              if (!alreadyAdopted.has(syntheticKey)) {
                candidates.set(d.operation, {
                  key: syntheticKey,
                  session: d.session,
                  operation: d.operation,
                  ...(typeof d.dueAt === "number" ? { dueAt: d.dueAt } : {}),
                });
              }
            }
          }
        }
      }
    } catch {
      // Journal read unavailable during shutdown; retry on next startup
    }
  }

  const skipped: Array<{ key: string; reason: string }> = [];
  const toAdopt: Array<{ key: string; session: string; operation: string; dueAt?: number }> = [];

  for (const [op, entry] of candidates) {
    if (terminalOps.has(op)) {
      skipped.push({ key: entry.key, reason: "already-settled" });
      api.db.sqlite
        .query("INSERT OR IGNORE INTO retry_pending_adopted (key, adopted_at, outcome) VALUES (?, ?, ?)")
        .run(entry.key, now, "already-settled");
      api.db.sqlite
        .query("INSERT OR IGNORE INTO retry_pending_adopted (key, adopted_at, outcome) VALUES (?, ?, ?)")
        .run(`op:${op}`, now, "already-settled");
      continue;
    }
    toAdopt.push(entry);
  }

  if (toAdopt.length === 0) {
    return { adopted: [], skipped };
  }

  if (api.actionMeta(sessionRetryAdopt.name) === undefined) {
    return { adopted: [], skipped };
  }

  const opByKey = new Map(toAdopt.map((t) => [t.key, t.operation]));
  const adopted: string[] = [];
  for (let i = 0; i < toAdopt.length; i += 256) {
    const chunk = toAdopt.slice(i, i + 256);
    const res = await api.call(sessionRetryAdopt, {
      entries: chunk.map((c) => ({
        key: c.key,
        session: c.session as never,
        operation: c.operation,
        ...(c.dueAt === undefined ? {} : { dueAt: c.dueAt }),
      })),
    });
    for (const key of res.adopted) {
      adopted.push(key);
      api.db.sqlite
        .query("INSERT OR IGNORE INTO retry_pending_adopted (key, adopted_at, outcome) VALUES (?, ?, ?)")
        .run(key, now, "adopted");
      const op = opByKey.get(key);
      if (op !== undefined) {
        api.db.sqlite
          .query("INSERT OR IGNORE INTO retry_pending_adopted (key, adopted_at, outcome) VALUES (?, ?, ?)")
          .run(`op:${op}`, now, "adopted");
      }
    }
    for (const s of res.skipped) {
      skipped.push(s);
      api.db.sqlite
        .query("INSERT OR IGNORE INTO retry_pending_adopted (key, adopted_at, outcome) VALUES (?, ?, ?)")
        .run(s.key, now, `skipped:${s.reason}`);
      const op = opByKey.get(s.key);
      if (op !== undefined) {
        api.db.sqlite
          .query("INSERT OR IGNORE INTO retry_pending_adopted (key, adopted_at, outcome) VALUES (?, ?, ?)")
          .run(`op:${op}`, now, `skipped:${s.reason}`);
      }
    }
  }

  return { adopted, skipped };
}

/**
 * Pure optional `SESSION_RETRY` policy offer plugin (Section 2.4).
 *
 * Host `@niwa-labs/niwa/sessions` owns the single retry ledger, admission FIFO, cooldown gates,
 * and scheduler clock. This plugin registers ZERO timer handlers and ZERO duplicate retry queues.
 */
export function retryPlugin(options: RetryPluginOptions = {}) {
  const baseMs = options.baseMs ?? BACKOFF_BASE_MS;
  const maxMs = options.maxMs ?? BACKOFF_MAX_MS;

  const provider: SessionRetryProvider = {
    delay(failure, attempt, context): SessionRetryDecision {
      if (context !== undefined && options.decide !== undefined) {
        return options.decide(context);
      }
      if (options.maxAttempts !== undefined && attempt > options.maxAttempts) {
        return "stop";
      }
      if (context !== undefined) {
        // Never attempt to resubmit an uncertain or non-retryable delivery
        if (context.delivery === "unknown" || context.delivery === "interrupted") {
          return "stop";
        }
        if (failure.retryable === false) {
          return "stop";
        }
      }
      if (failure.kind === "rate-limit") {
        const computed = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
        return { delayMs: Math.max(computed, failure.retryAfterMs ?? 0) };
      }
      if (failure.kind === "transient" || failure.kind === "overloaded" || failure.kind === "quota") {
        const computed = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
        return { delayMs: Math.max(computed, failure.retryAfterMs ?? 0) };
      }
      return "stop";
    },
    ...(options.decide === undefined
      ? {}
      : {
          decide(context: SessionRetryContext) {
            return options.decide!(context);
          },
        }),
  };

  return plugin("retry", (api) => {
    api.db.migrate(RETRY_MIGRATIONS);
    api.offer(SCRIPT_PACKAGE, { name: "@niwa-labs/niwa-retry", root: fileURLToPath(new URL("..", import.meta.url)) });
    api.offer(SESSION_RETRY, provider);

    // Boot-time one-shot migration handoff for any legacy v1 retry_pending rows (zero timer handlers!)
    api.service((ctx) => {
      void adoptLegacyRetryPending(api, ctx.now()).catch(() => {});
      return () => {};
    });
  });
}
