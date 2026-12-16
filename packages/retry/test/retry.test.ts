import { describe, expect, test } from "bun:test";
import { action } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import { SESSION_RETRY, SessionRetryScheduled, SessionTurnSettled, sessionRetryAdopt } from "@niwa-labs/niwa/sessions/records";
import type { SessionRetryProvider } from "@niwa-labs/niwa/sessions/records";
import { createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import { RETRY_MIGRATIONS, adoptLegacyRetryPending, retryPlugin } from "../src/index.ts";
import { retry } from "../src/flow.ts";

const START = 1_800_000_000_000;

describe("@niwa-labs/retry thin policy offer and v1 migration", () => {
  test("retry() script export remains compatible and frozen", () => {
    const eff = retry({ maxAttempts: 4 });
    expect(eff).toEqual({ name: "retry", maxAttempts: 4 });
    expect(Object.isFrozen(eff)).toBe(true);
    expect(() => retry({ maxAttempts: 0 })).toThrow();
    expect(() => retry({ maxAttempts: 11 })).toThrow();
  });

  test("retryPlugin offers pure SESSION_RETRY policy with zero timer handlers and omits summary", async () => {
    const home = await tempHome();
    let capturedProvider: SessionRetryProvider | undefined;
    const host = createNiwa({ home: home.path, clock: testClock(START) });

    host.use(retryPlugin({ baseMs: 2_000, maxMs: 30_000, maxAttempts: 4 }));
    host.use(
      plugin("sessions", (api) => {
        const offers = api.offers(SESSION_RETRY);
        capturedProvider = offers[0]?.value;
      }),
    );

    expect(retryPlugin().summary).toBeUndefined();
    await host.serve();
    try {
      expect(capturedProvider).toBeDefined();
      // 2-arg backward-compatible call
      expect(capturedProvider!.delay({ kind: "rate-limit" }, 1)).toEqual({ delayMs: 2_000 });
      expect(capturedProvider!.delay({ kind: "rate-limit", retryAfterMs: 12_000 }, 1)).toEqual({ delayMs: 12_000 });
      expect(capturedProvider!.delay({ kind: "auth" }, 1)).toBe("stop");
      expect(capturedProvider!.delay({ kind: "rate-limit" }, 5)).toBe("stop"); // exceeds maxAttempts=4

      // 3-arg extended SessionRetryContext call: refuses uncertain delivery & retryable:false
      expect(
        capturedProvider!.delay({ kind: "transient" }, 1, {
          failure: { kind: "transient" },
          attempt: 1,
          harness: "h1",
          pool: "p1",
          operation: "op-1",
          delivery: "unknown",
          elapsedMs: 100,
        }),
      ).toBe("stop");
      expect(
        capturedProvider!.delay({ kind: "transient", retryable: false }, 1, {
          failure: { kind: "transient", retryable: false },
          attempt: 1,
          harness: "h1",
          pool: "p1",
          operation: "op-2",
          delivery: "not-sent",
          elapsedMs: 100,
        }),
      ).toBe("stop");
      expect(
        capturedProvider!.delay({ kind: "overloaded" }, 2, {
          failure: { kind: "overloaded" },
          attempt: 2,
          harness: "h1",
          pool: "p1",
          operation: "op-3",
          delivery: "rejected",
          elapsedMs: 500,
        }),
      ).toEqual({ delayMs: 4_000 });
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("adoptLegacyRetryPending migrates v1 retry_pending + early-deleted scheduled rows once and leaves retry_pending read-only", async () => {
    const home = await tempHome();
    const adoptedBatches: Array<Array<{ key: string; session: string; operation: string; dueAt?: number }>> = [];
    let pluginApiRef: Parameters<Parameters<typeof plugin>[1]>[0] | undefined;

    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      plugin("sessions", (api) => {
        api.declare(SessionRetryScheduled, SessionTurnSettled);
        api.action(
          action(sessionRetryAdopt, {
            effect: "write",
            recovery: "repeat",
            run(input) {
              adoptedBatches.push(
                input.entries.map((e) => ({
                  key: e.key,
                  session: String(e.session),
                  operation: e.operation,
                  ...(e.dueAt === undefined ? {} : { dueAt: e.dueAt }),
                })),
              );
              return {
                adopted: input.entries.map((e) => e.key),
                skipped: [],
              };
            },
          }),
        );
      }),
    );
    host.use(
      plugin("retry-probe", (api) => {
        api.db.migrate(RETRY_MIGRATIONS);
        pluginApiRef = api;
      }),
    );

    await host.serve();
    try {
      // Seed v1 retry_pending with 2 legacy rows: one still pending, one already settled in journal
      host.db.sqlite
        .query("INSERT INTO retry_pending (key, session, operation) VALUES (?, ?, ?)")
        .run("sleep-1", "s-1", "op-pending");
      host.db.sqlite
        .query("INSERT INTO retry_pending (key, session, operation) VALUES (?, ?, ?)")
        .run("sleep-2", "s-2", "op-settled");

      // Record journal facts: dueAt for op-pending, terminal settlement for op-settled, plus an early-deleted scheduled op
      await host.emit(SessionRetryScheduled, {
        session: "s-1" as never,
        logicalTurn: 1,
        attempt: 2,
        previousTurn: 1,
        operation: "op-pending",
        dueAt: START + 5_000,
        failure: { kind: "rate-limit", retryAfterMs: 5_000 },
      });
      await host.emit(SessionRetryScheduled, {
        session: "s-3" as never,
        logicalTurn: 1,
        attempt: 2,
        previousTurn: 1,
        operation: "op-early-deleted",
        dueAt: START + 8_000,
        failure: { kind: "rate-limit", retryAfterMs: 8_000 },
      });
      await host.emit(SessionTurnSettled, {
        session: "s-2" as never,
        operation: "op-settled",
        result: { status: "completed", value: { ok: true } },
      });

      const res1 = await adoptLegacyRetryPending(pluginApiRef!, START + 100);
      expect(res1.adopted.sort()).toEqual(["legacy-scheduled:op-early-deleted", "sleep-1"]);
      expect(res1.skipped).toEqual([{ key: "sleep-2", reason: "already-settled" }]);
      expect(adoptedBatches).toHaveLength(1);
      expect(adoptedBatches[0]!.find((e) => e.operation === "op-pending")?.dueAt).toBe(START + 5_000);

      // v1 retry_pending table stays completely intact (read-only through rollback retention!)
      const remainingV1 = host.db.sqlite.query("SELECT * FROM retry_pending").all();
      expect(remainingV1).toHaveLength(2);

      // Re-running migration is 100% idempotent (zero duplicate adoptions!)
      const res2 = await adoptLegacyRetryPending(pluginApiRef!, START + 200);
      expect(res2.adopted).toEqual([]);
      expect(adoptedBatches).toHaveLength(1);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
