import { fileURLToPath } from "node:url";
import { SCRIPT_PACKAGE, plugin } from "@niwa-labs/plugin";
import { SESSION_RETRY, SessionRetryScheduled, sessionRetryContinue } from "@niwa-labs/sessions/records";
import { SleepRequested, TimerSlept, sleepKey, timerSleepRequest } from "@niwa-labs/timer/records";

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

export function retryPlugin() {
  return plugin("retry", (api) => {
    api.offer(SCRIPT_PACKAGE, { name: "@niwa-labs/retry", root: fileURLToPath(new URL("..", import.meta.url)) });
    api.offer(SESSION_RETRY, {
      delay(failure, attempt) {
        if (failure.kind !== "rate-limit") return undefined;
        return failure.retryAfterMs ?? Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
      },
    });
    api.needs({ actions: [sessionRetryContinue, timerSleepRequest] });
    api.on(SessionRetryScheduled, {
      id: "continue",
      from: "start",
      concurrency: Infinity,
      requires: [SleepRequested, TimerSlept],
    }, async ({ session, operation, dueAt, logicalTurn, attempt }, step, scheduled) => {
      const key = sleepKey(operation);
      // Open the wait before arming the timer, including for already due retries.
      const wake = step.wait(TimerSlept, { key: "retry-wake", from: scheduled.seq, filter: { key } })
        .then(() => ({ awake: true as const }), (error: unknown) => ({ awake: false as const, error }));
      await step(timerSleepRequest, { key, at: dueAt }, { key: `session-retry-turn-${logicalTurn}-attempt-${attempt}` });
      const result = await wake;
      if (!result.awake) throw result.error;
      await step(sessionRetryContinue, { session, operation }, { key: "continue" });
    });
  });
}
