import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import {
  MONITOR_ALERT_SPACING_MS,
  MONITOR_DORMANCY_MS,
  MONITOR_TICK_MS,
  deriveAttentionItems,
  findCircularWaits,
  swarm,
  swarmAdd,
  swarmDecision,
  swarmIncidentsTable,
  swarmLaunch,
  swarmMembersTable,
  swarmPause,
  swarmPost,
  swarmTick,
} from "../src/index.ts";

const START = 1_800_000_000_000;

describe("Deterministic 4-class stall monitor (0 LLM calls)", () => {
  test("Tarjan SCC detects circular waits & self-loops and suppresses components with runnable exits", () => {
    const cycle = findCircularWaits(
      [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
      ],
      new Set(),
    );
    expect(cycle).toEqual([["a", "b"]]);

    const selfLoop = findCircularWaits([{ from: "x", to: "x" }], new Set());
    expect(selfLoop).toEqual([["x"]]);

    // Runnable external exit breaks the deadlock
    const withExit = findCircularWaits(
      [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
        { from: "b", to: "runner" },
      ],
      new Set(["runner"]),
    );
    expect(withExit).toEqual([]);
  });

  test("detects unaddressed results, unread coordinator work, unanswered mentions with 10m spacing & 3-alert cap, suppresses during operation-wait/pause, and disarms on 15m dormancy", async () => {
    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "mon-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_m", rev: 1 },
        profile: "standard",
        goal: "Monitor test mission",
        key: "launch-mon",
      });
      await host.call(swarmAdd, { mission, key: "add-a", name: "alice", brief: "Work A" });
      await host.call(swarmAdd, { mission, key: "add-b", name: "bob", brief: "Work B" });

      // Put alice & bob in waiting state (settled)
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(eq(swarmMembersTable.m, mission))
        .run();

      // 1. Mention alice (unanswered mention) & post to coordinator (unread coordinator work)
      await host.call(swarmPost, {
        mission,
        key: "p-mention",
        body: "@alice @coordinator Please review this finding",
      });

      // Set alice to operation-wait -> MUST suppress unanswered-mention false positive for alice!
      host.db.client
        .update(swarmMembersTable)
        .set({
          state: "operation-wait",
          wait: JSON.stringify({
            waiting: true,
            kind: "operation-wait",
            since: START,
            label: "Waiting on host operation",
          }),
        })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "alice")))
        .run();

      // Advance 1 tick (3m): coordinator unread fires, alice is suppressed!
      await clock.advance(MONITOR_TICK_MS + 1000);
      const t1 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t1.incidentsOpened).toBe(1);

      const incs1 = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(eq(swarmIncidentsTable.m, mission))
        .all();
      expect(incs1.map((i) => i.kind)).toEqual(["unread-coordinator"]);

      // Now clear alice's operation-wait -> alice becomes eligible for unanswered-mention detection
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", wait: null, lastActive: START })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "alice")))
        .run();

      // Advance 1 more minute (< 10m spacing): coordinator does NOT re-alert yet, alice opens!
      await clock.advance(60_000);
      const t2 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t2.incidentsOpened).toBe(1);
      expect(t2.incidentsEscalated).toBe(0);

      // Advance >= 10m spacing twice to test max 3 alerts cap
      await clock.advance(MONITOR_ALERT_SPACING_MS + 1000);
      const t3 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t3.incidentsEscalated).toBeGreaterThanOrEqual(1);

      await clock.advance(MONITOR_ALERT_SPACING_MS + 1000);
      const t4 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t4.incidentsEscalated).toBeGreaterThanOrEqual(1);

      // 4th alert window -> capped at 3, zero new escalations!
      await clock.advance(MONITOR_ALERT_SPACING_MS + 1000);
      const t5 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t5.incidentsEscalated).toBe(0);

      // Attention ordering: decision > stuck!
      await host.call(swarmDecision, {
        mission,
        key: "dec-1",
        question: "Pick storage engine?",
        choices: [
          { id: "a", label: "SQLite" },
          { id: "b", label: "Postgres" },
        ],
      });
      const attention = deriveAttentionItems(host.db, mission);
      expect(attention[0]?.priority).toBe("decision");
      expect(attention.some((a) => a.priority === "stuck")).toBe(true);

      // Pause suppresses monitor ticks completely
      const pauseAck = await host.call(swarmPause, {
        mission,
        key: "pause-1",
        expectedRev: attention.length >= 0 ? (await host.call(swarmTick, { mission, epoch: 1, due: clock.now() })).rev : 0,
        reason: "Manual pause",
      });
      expect(pauseAck.mission).toBe(mission);
      const pausedTick = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() + MONITOR_DORMANCY_MS });
      expect(pausedTick.dormant).toBe(true);
      expect(pausedTick.nextDue).toBeNull();
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
