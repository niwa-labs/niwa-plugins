import { fileURLToPath } from "node:url";
import { SCRIPT_PACKAGE, plugin } from "@niwa-labs/plugin";
import type { PluginMigration } from "@niwa-labs/plugin";
import { SESSION_RETRY, SessionRetryScheduled, sessionRetryContinue } from "@niwa-labs/sessions/records";
import { SleepRequested, TimerSlept, sleepKey, timerSleepRequest } from "@niwa-labs/timer/records";

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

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
];

export function retryPlugin() {
  return plugin("retry", (api) => {
    api.db.migrate(RETRY_MIGRATIONS);
    api.offer(SCRIPT_PACKAGE, { name: "@niwa-labs/retry", root: fileURLToPath(new URL("..", import.meta.url)) });
    api.offer(SESSION_RETRY, {
      delay(failure, attempt) {
        if (failure.kind !== "rate-limit") return undefined;
        return failure.retryAfterMs ?? Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
      },
    });
    api.needs({ actions: [sessionRetryContinue, timerSleepRequest] });

    api.on(
      SessionRetryScheduled,
      { id: "session-retry", from: "start", concurrency: Infinity, requires: [SleepRequested] },
      async ({ session, operation, dueAt }, ctx) => {
        const key = sleepKey(`session-retry:${operation}`);
        api.db.sqlite
          .query("INSERT OR REPLACE INTO retry_pending (key, session, operation) VALUES (?, ?, ?)")
          .run(key, session, operation);
        await ctx.call(timerSleepRequest, { key, at: dueAt });
      },
    );

    api.on(
      TimerSlept,
      { id: "continue", from: "start", concurrency: Infinity, requires: [TimerSlept] },
      async (wake, ctx) => {
        if (!api.db.open) return;
        const row = api.db.sqlite
          .query<{ session: string; operation: string }, [string]>(
            "SELECT session, operation FROM retry_pending WHERE key = ?",
          )
          .get(wake.key);
        if (row === null) return;
        api.db.sqlite.query("DELETE FROM retry_pending WHERE key = ?").run(wake.key);
        await ctx.call(sessionRetryContinue, { session: row.session, operation: row.operation });
      },
    );
  });
}
