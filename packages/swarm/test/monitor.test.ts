import { describe, expect, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { action } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import { createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import {
  MONITOR_ALERT_SPACING_MS,
  MONITOR_DORMANCY_MS,
  MONITOR_TICK_MS,
  buildStallTriageContext,
  deriveAttentionItems,
  findCircularWaits,
  optionalTriageAnalyzeRef,
  swarm,
  swarmAdd,
  swarmDecision,
  swarmGenerationsTable,
  swarmIncidentsTable,
  swarmLaunch,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPause,
  swarmPlanPatch,
  swarmPost,
  swarmPostsTable,
  swarmSegmentsTable,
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

  test("Bug 1: unanswered-mention catches silent turn (lastActive updated without post/progress), re-pings then escalates, and resolves on segment progress", async () => {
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
          label: "silent-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_s", rev: 1 },
        profile: "standard",
        goal: "Detect silent MCP disconnect",
        key: "launch-silent",
      });
      await host.call(swarmAdd, {
        mission,
        key: "add-ver",
        name: "ver",
        role: "verifier",
        brief: "Verify changes",
      });

      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(eq(swarmMembersTable.m, mission))
        .run();

      const mention = await host.call(swarmPost, {
        mission,
        key: "p-ver",
        body: "@ver Please review commit abc123",
      });

      // Simulate verifier running a turn that lost Niwa MCP: lastActive jumps well past post.created + MONITOR_TICK_MS
      // and state returns to waiting with zero board posts or node/segment progress.
      await clock.advance(MONITOR_TICK_MS + 60_000);
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: clock.now() })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "ver")))
        .run();

      const t1 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t1.incidentsOpened).toBe(1);
      const incs1 = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(eq(swarmIncidentsTable.m, mission))
        .all();
      expect(incs1.map((i) => i.kind)).toEqual(["unanswered-mention"]);

      // 1st alert re-pings @ver directly
      const posts1 = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(eq(swarmPostsTable.m, mission))
        .orderBy(asc(swarmPostsTable.seq))
        .all();
      const firstAlert = posts1.at(-1)!;
      expect(firstAlert.kind).toBe("alert");
      expect(firstAlert.inlineBody).toContain("@ver [stall]");
      expect(firstAlert.inlineBody).toContain(`#${mention.seq}`);

      // Advance past alert spacing with another silent lastActive bump (state=stopped this time)
      await clock.advance(MONITOR_ALERT_SPACING_MS + 1000);
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "stopped", lastActive: clock.now() })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "ver")))
        .run();

      const t2 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t2.incidentsEscalated).toBe(1);
      const posts2 = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(eq(swarmPostsTable.m, mission))
        .orderBy(asc(swarmPostsTable.seq))
        .all();
      const secondAlert = posts2.at(-1)!;
      expect(secondAlert.inlineBody).toContain("@coordinator [stall] Escalation:");
      expect(secondAlert.inlineBody).toContain("@ver stayed silent");

      // Completing a segment after the mention counts as progress and resolves the incident
      host.db.client
        .insert(swarmSegmentsTable)
        .values({
          m: mission,
          id: "seg-ver-1",
          node: "node-ver",
          op: "op-ver-1",
          attempt: 1,
          member: "ver",
          gen: 1,
          predecessors: "[]",
          started: START + 1000,
          ended: clock.now(),
          rounds: 1,
          calls: 2,
          turns: 1,
          coverage: "exact",
        })
        .run();
      await clock.advance(1000);
      await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      const resolved = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(and(eq(swarmIncidentsTable.m, mission), eq(swarmIncidentsTable.kind, "unanswered-mention")))
        .get();
      expect(resolved?.resolved).not.toBeNull();

      // Reviewer accepting a node (evidence { by: "ver", at } on state="accepted") also credits progress
      const mention2 = await host.call(swarmPost, {
        mission,
        key: "p-ver-2",
        body: "@ver Please accept node core-accepted",
      });
      await clock.advance(MONITOR_TICK_MS + 1000);
      host.db.client
        .insert(swarmNodesTable)
        .values({
          m: mission,
          id: "core-accepted",
          thread: "t-acc",
          title: "Accepted node",
          kind: "work",
          estimate: null,
          creditedRounds: 0,
          state: "accepted",
          required: 1,
          owner: "other-worker",
          reviewer: "ver",
          paths: "[]",
          criteria: "[]",
          waits: "[]",
          evidence: JSON.stringify([{ kind: "acceptance", ref: `post:#${mention2.seq}`, by: "ver", at: clock.now() }]),
          digest: "sha256:acc",
          rev: 1,
        })
        .run();
      await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      const accInc = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(
          and(
            eq(swarmIncidentsTable.m, mission),
            eq(swarmIncidentsTable.key, `${mission}:unanswered-mention:ver:${mention2.seq}`),
          ),
        )
        .get();
      expect(accInc).toBeUndefined();
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("Bug 2: whole-swarm-idle fires with unaccepted required nodes, does not flap after alert, and avoids premature dormancy until 3-alert cap", async () => {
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
          label: "idle-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_i", rev: 1 },
        profile: "standard",
        goal: "Whole-swarm idle test",
        key: "launch-idle",
      });
      await host.call(swarmAdd, { mission, key: "add-w", name: "worker", brief: "Build feature" });

      // Add a required non-coordination plan node
      await host.call(swarmPlanPatch, {
        mission,
        key: "plan-1",
        baseRev: 0,
        reason: "Add required work node",
        ops: [
          { op: "phase", id: "p1", title: "Build", ordinal: 0 },
          { op: "thread", id: "t1", phase: "p1", ordinal: 0, title: "Core", goal: "Ship core" },
          { op: "addNode", id: "core", thread: "t1", title: "Core task", kind: "work", required: true, owner: "worker" },
        ],
      });

      // Put every live member in waiting state (all idle, no active build/decision, coordinator not done)
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(eq(swarmMembersTable.m, mission))
        .run();

      // Advance 1 tick -> whole-swarm-idle opens and wakes @coordinator [stall]
      await clock.advance(MONITOR_TICK_MS + 1000);
      const t1 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t1.incidentsOpened).toBe(1);
      expect(t1.dormant).toBe(false);
      expect(t1.nextDue).not.toBeNull();

      const inc1 = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(eq(swarmIncidentsTable.m, mission))
        .all();
      expect(inc1.map((i) => i.kind)).toEqual(["whole-swarm-idle"]);

      const posts1 = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(eq(swarmPostsTable.m, mission))
        .orderBy(asc(swarmPostsTable.seq))
        .all();
      expect(posts1.at(-1)?.inlineBody).toContain("@coordinator [stall] Whole swarm is idle");
      expect(posts1.at(-1)?.inlineBody).toContain("core(");
      expect(posts1.at(-1)?.inlineBody).toContain("@coordinator(waiting)");
      expect(posts1.at(-1)?.inlineBody).toContain("@worker(waiting)");

      // Tick 1 minute later: system alert must NOT have reset lastMeaningfulAt or auto-resolved the incident
      await clock.advance(60_000);
      const tFlap = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(tFlap.incidentsOpened).toBe(0);
      expect(tFlap.incidentsEscalated).toBe(0);
      expect(tFlap.dormant).toBe(false);
      const stillOpen = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(eq(swarmIncidentsTable.m, mission))
        .all();
      expect(stillOpen).toHaveLength(1);
      expect(stillOpen[0]?.resolved).toBeNull();

      // Advance past dormancy window (15m): MUST NOT go dormant while alert cap (3) is unexhausted
      await clock.advance(MONITOR_DORMANCY_MS);
      const t2 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t2.incidentsEscalated).toBe(1);
      expect(t2.dormant).toBe(false);
      expect(t2.nextDue).not.toBeNull();

      // 3rd alert exhausts MONITOR_MAX_ALERTS; next tick with no new alert disarms on dormancy
      await clock.advance(MONITOR_ALERT_SPACING_MS + 1000);
      const t3 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t3.incidentsEscalated).toBe(1);
      expect(t3.dormant).toBe(false);

      await clock.advance(MONITOR_TICK_MS + 1000);
      const t4 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t4.incidentsOpened).toBe(0);
      expect(t4.incidentsEscalated).toBe(0);
      expect(t4.dormant).toBe(true);
      expect(t4.nextDue).toBeNull();

      // Check that an open human decision suppresses whole-swarm-idle
      await host.call(swarmPost, { mission, key: "wake-note", body: "Checking back in" });
      await host.call(swarmDecision, {
        mission,
        key: "dec-idle",
        question: "Proceed?",
        choices: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }],
      });
      await clock.advance(MONITOR_TICK_MS + 1000);
      const tSuppressed = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(tSuppressed.incidentsOpened).toBe(0);
      expect(tSuppressed.dormant).toBe(false);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("buildStallTriageContext prefers member session id, falls back to run id, and bounds reason", () => {
    const withSession = buildStallTriageContext({
      missionId: "m-1",
      kind: "unanswered-mention",
      refs: ["#4"],
      now: START + 300_000,
      missionRun: "run-sup-1",
      stalledMember: {
        name: "ver",
        role: "verifier",
        state: "waiting",
        harness: "ncode",
        model: "glm-test",
        session: "s-abc123",
        lastPostAt: null,
        lastActive: START + 240_000,
      },
      referencedPosts: [{ seq: 4, author: "coordinator", preview: "Review branch", created: START }],
      openRequiredNodes: [{ id: "core", state: "submitted", owner: "worker" }],
    });
    expect(withSession.subject).toBe("s-abc123");
    expect(withSession.reason).toContain("mission=m-1");
    expect(withSession.reason).toContain("kind=unanswered-mention");
    expect(withSession.reason).toContain("member=@ver");
    expect(withSession.reason).toContain("model=glm-test");
    expect(withSession.reason).toContain("session=s-abc123");
    expect(withSession.reason).toContain("#4");
    expect(withSession.reason).toContain("core(submitted,owner=@worker)");
    expect(withSession.reason.length).toBeLessThanOrEqual(1400);

    const fallbackRun = buildStallTriageContext({
      missionId: "m-1",
      kind: "whole-swarm-idle",
      refs: ["#4", "core"],
      now: START + 300_000,
      missionRun: "run-sup-1",
      stalledMember: null,
      idleMembers: [{ name: "coordinator", state: "waiting" }, { name: "worker", state: "waiting" }],
      openRequiredNodes: [{ id: "core", state: "ready", owner: "worker" }],
    });
    expect(fallbackRun.subject).toBe("run-sup-1");
    expect(fallbackRun.reason).toContain("idle=@coordinator(waiting), @worker(waiting)");

    const noSubject = buildStallTriageContext({
      missionId: "m-1",
      kind: "circular-wait",
      refs: ["a", "b"],
      now: START,
      missionRun: null,
      stalledMember: null,
    });
    expect(noSubject.subject).toBeNull();
  });

  test("optional triage bridge enriches stall alert when triage.analyze is installed and respects cooldown", async () => {
    const calls: Array<{ subject: string; reason?: string; mode?: string; includeReport?: boolean }> = [];
    const mockTriage = plugin("mock-triage", (api) => {
      api.action(
        action(optionalTriageAnalyzeRef, {
          effect: "record",
          recovery: "repeat",
          run(input) {
            calls.push({
              subject: input.subject,
              reason: input.reason,
              mode: input.mode,
              includeReport: input.includeReport,
            });
            return {
              id: "triage-deadbeef",
              subject: input.subject,
              tier: "deterministic" as const,
              at: Date.now(),
              verdict: {
                category: "auth-or-quota",
                confidence: "high",
                summary: "Session lost Niwa MCP connection and exited without posting.",
                recommendedAction: "switch-harness-or-model",
                suggestedFix: "Switch verifier to another configured model with swarm.model.",
              },
            };
          },
        }),
      );
    });

    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(mockTriage);
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        stallTriage: { enabled: true, mode: "auto", maxToolCalls: 4, timeoutMs: 5000 },
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "triage-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_t", rev: 1 },
        profile: "standard",
        goal: "Triage enrichment test",
        key: "launch-triage",
      });
      await host.call(swarmAdd, {
        mission,
        key: "add-v",
        name: "ver",
        role: "verifier",
        brief: "Verify",
      });

      // Attach a mission run id AND a specific session id for ver so subject preference is verified
      const verMember = host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "ver")))
        .get()!;
      host.db.client
        .update(swarmMissionsTable)
        .set({ run: "run-mission-1" })
        .where(eq(swarmMissionsTable.id, mission))
        .run();
      host.db.client
        .update(swarmGenerationsTable)
        .set({ session: "s-verifier-99" })
        .where(and(eq(swarmGenerationsTable.m, mission), eq(swarmGenerationsTable.member, verMember.id)))
        .run();
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(eq(swarmMembersTable.m, mission))
        .run();

      await host.call(swarmPost, { mission, key: "p-v", body: "@ver Please verify" });
      await clock.advance(MONITOR_TICK_MS + 1000);
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: clock.now() })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "ver")))
        .run();

      await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.subject).toBe("s-verifier-99");
      expect(calls[0]?.includeReport).toBe(true);
      expect(calls[0]?.reason).toContain("unanswered-mention");
      expect(calls[0]?.reason).toContain("member=@ver");

      const posts = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(eq(swarmPostsTable.m, mission))
        .orderBy(asc(swarmPostsTable.seq))
        .all();
      const triagePost = posts.find((p) => p.bodyRef !== undefined && (p.inlineBody ?? "").includes("[stall-triage]"));
      expect(triagePost).toBeDefined();
      expect(triagePost?.inlineBody).toContain("@coordinator [stall-triage]");
      expect(triagePost?.inlineBody).toContain("triageId=triage-deadbeef");
      expect(triagePost?.inlineBody).toContain("category=auth-or-quota");
      expect(triagePost?.inlineBody).toContain("recommendedAction=switch-harness-or-model");
      expect(triagePost?.inlineBody).toContain("Session lost Niwa MCP connection");
      expect(triagePost?.inlineBody).toContain("Suggested fix:");

      // Immediate second tick inside cooldown does NOT re-call triage.analyze
      await clock.advance(60_000);
      await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(calls).toHaveLength(1);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("optional triage bridge degrades silently when triage.analyze throws or is disabled", async () => {
    const failingTriage = plugin("failing-triage", (api) => {
      api.action(
        action(optionalTriageAnalyzeRef, {
          effect: "record",
          recovery: "repeat",
          run() {
            throw new Error("triage backend unavailable");
          },
        }),
      );
    });

    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(failingTriage);
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        stallTriage: { enabled: true, timeoutMs: 200 },
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "fail-triage-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_f", rev: 1 },
        profile: "standard",
        goal: "Triage failure fallback test",
        key: "launch-fail-triage",
      });
      await host.call(swarmAdd, { mission, key: "add-v", name: "ver", role: "verifier", brief: "Verify" });
      const verMember = host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "ver")))
        .get()!;
      host.db.client
        .update(swarmGenerationsTable)
        .set({ session: "s-ver-fail" })
        .where(and(eq(swarmGenerationsTable.m, mission), eq(swarmGenerationsTable.member, verMember.id)))
        .run();
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(eq(swarmMembersTable.m, mission))
        .run();
      await host.call(swarmPost, { mission, key: "p-v", body: "@ver Please verify" });
      await clock.advance(MONITOR_TICK_MS + 1000);

      // Must NOT throw even though triage.analyze fails; deterministic alert still fires!
      const t1 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t1.incidentsOpened).toBe(1);

      const posts = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(eq(swarmPostsTable.m, mission))
        .all();
      expect(posts.some((p) => (p.inlineBody ?? "").includes("@ver [stall]"))).toBe(true);
      expect(posts.some((p) => (p.inlineBody ?? "").includes("[stall-triage]"))).toBe(false);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("optional triage bridge respects stallTriage: false, times out gracefully, and falls back to run id on whole-swarm-idle", async () => {
    const calls: string[] = [];
    const hangingTriage = plugin("hanging-triage", (api) => {
      api.action(
        action(optionalTriageAnalyzeRef, {
          effect: "record",
          recovery: "repeat",
          async run(input) {
            calls.push(input.subject);
            await new Promise((resolve) => setTimeout(resolve, 250));
            return {
              id: "triage-slow",
              subject: input.subject,
              tier: "deterministic" as const,
              at: Date.now(),
              verdict: {
                category: "silent-stall",
                confidence: "low",
                summary: "Too slow",
              },
            };
          },
        }),
      );
    });

    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    host.use(hangingTriage);
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        stallTriage: { enabled: true, timeoutMs: 25 },
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "timeout-triage-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_to", rev: 1 },
        profile: "standard",
        goal: "Triage timeout fallback test",
        key: "launch-timeout-triage",
      });
      await host.call(swarmPlanPatch, {
        mission,
        key: "plan-to",
        baseRev: 0,
        reason: "Required node",
        ops: [
          { op: "phase", id: "p1", title: "Build", ordinal: 0 },
          { op: "thread", id: "t1", phase: "p1", ordinal: 0, title: "Core", goal: "Core" },
          { op: "addNode", id: "core", thread: "t1", title: "Core", kind: "work", required: true },
        ],
      });
      host.db.client
        .update(swarmMissionsTable)
        .set({ run: "run-fallback-77" })
        .where(eq(swarmMissionsTable.id, mission))
        .run();
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(eq(swarmMembersTable.m, mission))
        .run();

      await clock.advance(MONITOR_TICK_MS + 1000);
      const t1 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t1.incidentsOpened).toBe(1);
      expect(calls).toEqual(["run-fallback-77"]);
      const posts = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(eq(swarmPostsTable.m, mission))
        .all();
      expect(posts.some((p) => (p.inlineBody ?? "").includes("@coordinator [stall] Whole swarm is idle"))).toBe(true);
      expect(posts.some((p) => (p.inlineBody ?? "").includes("[stall-triage]"))).toBe(false);
    } finally {
      await host.close();
      await home.cleanup();
    }

    const disabledCalls: string[] = [];
    const spyTriage = plugin("spy-triage", (api) => {
      api.action(
        action(optionalTriageAnalyzeRef, {
          effect: "record",
          recovery: "repeat",
          run(input) {
            disabledCalls.push(input.subject);
            return {
              id: "triage-never",
              subject: input.subject,
              tier: "deterministic" as const,
              at: Date.now(),
              verdict: { category: "unknown", confidence: "low", summary: "Should not run" },
            };
          },
        }),
      );
    });
    const home2 = await tempHome();
    const clock2 = testClock(START);
    const host2 = createNiwa({ home: home2.path, clock: clock2 });
    host2.use(spyTriage);
    host2.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        stallTriage: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "disabled-triage-repo",
          local: home2.path,
          base: "main",
        }),
      }),
    );
    await host2.serve();
    try {
      const { mission } = await host2.call(swarmLaunch, {
        rootPin: { id: "root_dis", rev: 1 },
        profile: "standard",
        goal: "Triage disabled test",
        key: "launch-dis-triage",
      });
      await host2.call(swarmAdd, { mission, key: "add-v", name: "ver", role: "verifier", brief: "Verify" });
      host2.db.client
        .update(swarmMissionsTable)
        .set({ run: "run-disabled-1" })
        .where(eq(swarmMissionsTable.id, mission))
        .run();
      host2.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(eq(swarmMembersTable.m, mission))
        .run();
      await host2.call(swarmPost, { mission, key: "p-v", body: "@ver Please verify" });
      await clock2.advance(MONITOR_TICK_MS + 1000);
      const t1 = await host2.call(swarmTick, { mission, epoch: 1, due: clock2.now() });
      expect(t1.incidentsOpened).toBe(1);
      expect(disabledCalls).toHaveLength(0);
    } finally {
      await host2.close();
      await home2.cleanup();
    }
  });

  test("unanswered-mention stays open during transient queued/working/operation-wait states and escalates without PK or idempotency conflict", async () => {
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
          label: "flipflop-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_ff", rev: 1 },
        profile: "standard",
        goal: "Monitor flip-flop regression",
        key: "launch-ff",
      });
      await host.call(swarmAdd, { mission, key: "add-ver", name: "ver", role: "verifier", brief: "Verify" });
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(eq(swarmMembersTable.m, mission))
        .run();

      const mention = await host.call(swarmPost, { mission, key: "p-ver-ff", body: "@ver Check this" });

      // Tick 1: opens unanswered-mention (count=1, pinged=1)
      await clock.advance(MONITOR_TICK_MS + 1000);
      const t1 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t1.incidentsOpened).toBe(1);

      // Transient states triggered by monitor's own wake: queued -> working -> operation-wait
      for (const state of ["queued", "working", "operation-wait"] as const) {
        host.db.client
          .update(swarmMembersTable)
          .set({
            state,
            wait:
              state === "operation-wait"
                ? JSON.stringify({ waiting: true, kind: "operation-wait", since: clock.now(), label: "wait" })
                : null,
          })
          .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "ver")))
          .run();

        await clock.advance(MONITOR_ALERT_SPACING_MS + 1000);
        const tTransient = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
        expect(tTransient.incidentsOpened).toBe(0);
        expect(tTransient.incidentsEscalated).toBe(0);

        const inc = host.db.client
          .select()
          .from(swarmIncidentsTable)
          .where(
            and(
              eq(swarmIncidentsTable.m, mission),
              eq(swarmIncidentsTable.key, `${mission}:unanswered-mention:ver:${mention.seq}`),
            ),
          )
          .get()!;
        expect(inc.resolved).toBeNull();
        expect(inc.count).toBe(1);
      }

      // Member settles back to waiting without posting/progress -> escalates cleanly to @coordinator (count=2)
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", wait: null, lastActive: clock.now() })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "ver")))
        .run();
      await clock.advance(1000);
      const tEsc = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(tEsc.incidentsOpened).toBe(0);
      expect(tEsc.incidentsEscalated).toBe(1);

      const incAfterEsc = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(
          and(
            eq(swarmIncidentsTable.m, mission),
            eq(swarmIncidentsTable.key, `${mission}:unanswered-mention:ver:${mention.seq}`),
          ),
        )
        .get()!;
      expect(incAfterEsc.resolved).toBeNull();
      expect(incAfterEsc.count).toBe(2);

      const alerts = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
        .orderBy(asc(swarmPostsTable.seq))
        .all();
      expect(alerts.at(-1)?.inlineBody).toContain("@coordinator [stall] Escalation:");

      // Leaving the mission (retiring) resolves the incident
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "retiring" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "ver")))
        .run();
      await clock.advance(1000);
      await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      const incAfterRet = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(
          and(
            eq(swarmIncidentsTable.m, mission),
            eq(swarmIncidentsTable.key, `${mission}:unanswered-mention:ver:${mention.seq}`),
          ),
        )
        .get()!;
      expect(incAfterRet.resolved).not.toBeNull();
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("resolved whole-swarm-idle and unread-coordinator re-open in place with updated body, respecting spacing, 3-alert cap, and dormancy", async () => {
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
          label: "reopen-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_ro", rev: 1 },
        profile: "standard",
        goal: "Re-open invariants",
        key: "launch-ro",
      });
      await host.call(swarmAdd, { mission, key: "add-w", name: "worker", brief: "Work" });
      await host.call(swarmPlanPatch, {
        mission,
        key: "plan-ro",
        baseRev: 0,
        reason: "Required node",
        ops: [
          { op: "phase", id: "p1", title: "P1", ordinal: 0 },
          { op: "thread", id: "t1", phase: "p1", ordinal: 0, title: "T1", goal: "G1" },
          { op: "addNode", id: "core", thread: "t1", title: "Core", kind: "work", required: true, owner: "worker" },
        ],
      });
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(eq(swarmMembersTable.m, mission))
        .run();

      // Post to coordinator so both unread-coordinator and whole-swarm-idle open
      await host.call(swarmPost, { mission, key: "p-coord", body: "@coordinator Need direction" });
      await clock.advance(MONITOR_TICK_MS + 1000);
      const t1 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(t1.incidentsOpened).toBe(2);

      const openedRows = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(eq(swarmIncidentsTable.m, mission))
        .all();
      const origIdle = openedRows.find((r) => r.kind === "whole-swarm-idle")!;
      const origCoord = openedRows.find((r) => r.kind === "unread-coordinator")!;
      expect(origIdle.count).toBe(1);
      expect(origCoord.count).toBe(1);

      // Legitimately resolve both by making coordinator working
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "working" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "coordinator")))
        .run();
      await clock.advance(1000);
      await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      const resolvedRows = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(eq(swarmIncidentsTable.m, mission))
        .all();
      expect(resolvedRows.every((r) => r.resolved !== null)).toBe(true);

      // Return coordinator to waiting WITHIN spacing window -> re-opens in place with NO board alert, preserving opened/count/lastAlert
      const postsBeforeReopen = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
        .all().length;
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "coordinator")))
        .run();
      await clock.advance(60_000);
      const tReopenSpaced = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(tReopenSpaced.incidentsOpened).toBe(2);
      expect(tReopenSpaced.incidentsEscalated).toBe(0);
      expect(tReopenSpaced.dormant).toBe(false);

      const postsAfterSpaced = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
        .all().length;
      expect(postsAfterSpaced).toBe(postsBeforeReopen);

      const afterSpaced = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(eq(swarmIncidentsTable.m, mission))
        .all();
      const idleAfterSpaced = afterSpaced.find((r) => r.kind === "whole-swarm-idle")!;
      expect(idleAfterSpaced.resolved).toBeNull();
      expect(idleAfterSpaced.opened).toBe(origIdle.opened);
      expect(idleAfterSpaced.count).toBe(1);
      expect(idleAfterSpaced.lastAlert).toBe(origIdle.lastAlert);

      // Resolve again, then advance past spacing -> re-opens & escalates (count=2) with updated idle duration body (no idempotency-conflict)
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "working" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "coordinator")))
        .run();
      await clock.advance(1000);
      await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });

      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "coordinator")))
        .run();
      await clock.advance(MONITOR_ALERT_SPACING_MS + 1000);
      const tReopenAlert2 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(tReopenAlert2.incidentsEscalated).toBe(2);

      // Resolve & advance past spacing again -> 3rd alert exhausts MONITOR_MAX_ALERTS (count=3)
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "working" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "coordinator")))
        .run();
      await clock.advance(1000);
      await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });

      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "coordinator")))
        .run();
      await clock.advance(MONITOR_ALERT_SPACING_MS + 1000);
      const tReopenAlert3 = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(tReopenAlert3.incidentsEscalated).toBe(2);

      // Resolve & re-open AFTER cap is exhausted -> updates resolved:null, emits NO 4th alert, and disarms dormancy!
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "working" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "coordinator")))
        .run();
      await clock.advance(1000);
      await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });

      const postsAtCap = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
        .all().length;

      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "coordinator")))
        .run();
      await clock.advance(MONITOR_ALERT_SPACING_MS + MONITOR_DORMANCY_MS);
      const tAtCap = await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
      expect(tAtCap.incidentsEscalated).toBe(0);
      expect(tAtCap.dormant).toBe(true);
      expect(tAtCap.nextDue).toBeNull();

      const postsAfterCap = host.db.client
        .select()
        .from(swarmPostsTable)
        .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
        .all().length;
      expect(postsAfterCap).toBe(postsAtCap);

      const finalRows = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(eq(swarmIncidentsTable.m, mission))
        .all();
      for (const row of finalRows) {
        expect(row.resolved).toBeNull();
        expect(row.count).toBe(3);
      }
      expect(finalRows.find((r) => r.kind === "whole-swarm-idle")!.opened).toBe(origIdle.opened);
      expect(finalRows.find((r) => r.kind === "unread-coordinator")!.opened).toBe(origCoord.opened);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
