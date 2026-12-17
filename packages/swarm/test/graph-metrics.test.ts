import { describe, expect, test } from "bun:test";
import { plugin } from "@niwa-labs/niwa/plugin";
import {
  SessionAdmissionChanged,
  SessionOperationQueued,
  SessionStarted,
  SessionToolDelta,
  SessionTurnSettled,
  SessionTurnStarted,
} from "@niwa-labs/niwa/sessions/records";
import { grant, principalOf } from "@niwa-labs/niwa/core";
import { connect, createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import {
  computeRealizedCpm,
  swarm,
  swarmAck,
  swarmActivity,
  swarmAdd,
  swarmEvidence,
  swarmGenerationsTable,
  swarmDrain,
  swarmFinish,
  swarmLaunch,
  swarmMembersTable,
  swarmMetrics,
  swarmPlanGet,
  swarmPlanPatch,
  swarmSegmentsTable,
  swarmStatus,
  swarmThread,
  swarmWorkReport,
} from "../src/index.ts";
import type { RealizedSegmentInput } from "../src/metrics.ts";
import { and, eq } from "drizzle-orm";

const START = 1_800_000_000_000;

describe("Work graph DAG, independent cross-review gates, and exact Kimi-style CPM metrics", () => {
  test("exact CPM matches barrier waves [4,2,3], [5,1], [2] -> C=11, W=17, P=1.55", () => {
    const segs: RealizedSegmentInput[] = [
      // Wave 1: [4, 2, 3]
      { id: "w1-a", node: "n1", member: "a", predecessors: [], rounds: 4, turns: 1, calls: 10, coverage: "exact", started: 1, ended: 2 },
      { id: "w1-b", node: "n2", member: "b", predecessors: [], rounds: 2, turns: 1, calls: 5, coverage: "exact", started: 1, ended: 2 },
      { id: "w1-c", node: "n3", member: "c", predecessors: [], rounds: 3, turns: 1, calls: 7, coverage: "exact", started: 1, ended: 2 },
      // Wave 2 (barrier after Wave 1): [5, 1]
      { id: "w2-a", node: "n4", member: "a", predecessors: ["w1-a", "w1-b", "w1-c"], rounds: 5, turns: 1, calls: 12, coverage: "exact", started: 3, ended: 4 },
      { id: "w2-b", node: "n5", member: "b", predecessors: ["w1-a", "w1-b", "w1-c"], rounds: 1, turns: 1, calls: 3, coverage: "exact", started: 3, ended: 4 },
      // Wave 3 (barrier after Wave 2): [2]
      { id: "w3-a", node: "n6", member: "a", predecessors: ["w2-a", "w2-b"], rounds: 2, turns: 1, calls: 4, coverage: "exact", started: 5, ended: 6 },
    ];

    const res = computeRealizedCpm(segs);
    expect(res.unit).toBe("rounds");
    expect(res.coverage).toBe("exact");
    expect(res.criticalSteps).toBe(11);
    expect(res.totalWork).toBe(17);
    expect(res.parallelism).toBe(1.55);
    expect(res.criticalSegments).toEqual(["w1-a", "w2-a", "w3-a"]);
    expect(res.slack.get("w1-a")).toBe(0);
    expect(res.slack.get("w1-b")).toBe(2);
    expect(res.slack.get("w2-b")).toBe(4);
  });

  test("exact CPM matches Section 6 worked fixture -> C=30, W=79, P=2.63", () => {
    const mk = (id: string, rounds: number, preds: string[]): RealizedSegmentInput => ({
      id,
      node: id,
      member: id,
      predecessors: preds,
      rounds,
      turns: 1,
      calls: rounds * 2,
      coverage: "exact",
      started: 1,
      ended: 2,
    });
    const scouts = [3, 4, 4, 2, 3, 2, 3].map((r, i) => mk(`s${i}`, r, []));
    const scoutIds = scouts.map((s) => s.id);
    const integ1 = mk("integ1", 2, scoutIds);
    const arena = [5, 7, 6, 4, 8].map((r, i) => mk(`a${i}`, r, ["integ1"]));
    const arenaIds = arena.map((a) => a.id);
    const synth = mk("synth", 3, arenaIds);
    const chain1 = [
      mk("c1-1", 6, ["synth"]),
      mk("c1-2", 3, ["c1-1"]),
      mk("c1-3", 2, ["c1-2"]),
    ];
    const chain2 = [
      mk("c2-1", 5, ["synth"]),
      mk("c2-2", 4, ["c2-1"]),
      mk("c2-3", 1, ["c2-2"]),
    ];
    const finalInteg = mk("final", 2, ["c1-3", "c2-3"]);

    const res = computeRealizedCpm([...scouts, integ1, ...arena, synth, ...chain1, ...chain2, finalInteg]);
    expect(res.criticalSteps).toBe(30);
    expect(res.totalWork).toBe(79);
    expect(res.parallelism).toBe(2.63);
  });

  test("diamond graph detects tied critical paths, and mixed coverage falls back homogeneously to turns or lower-bound", () => {
    const diamond: RealizedSegmentInput[] = [
      { id: "start", node: "n0", member: "a", predecessors: [], rounds: 2, turns: 1, calls: 2, coverage: "exact", started: 1, ended: 2 },
      { id: "left", node: "n1", member: "b", predecessors: ["start"], rounds: 3, turns: 2, calls: 5, coverage: "exact", started: 2, ended: 3 },
      { id: "right", node: "n2", member: "c", predecessors: ["start"], rounds: 3, turns: 2, calls: 4, coverage: "exact", started: 2, ended: 3 },
      { id: "join", node: "n3", member: "a", predecessors: ["left", "right"], rounds: 1, turns: 1, calls: 1, coverage: "exact", started: 3, ended: 4 },
    ];
    const exact = computeRealizedCpm(diamond);
    expect(exact.criticalSteps).toBe(6);
    expect(exact.tiedPaths).toHaveLength(2);

    // One branch lacks round boundaries -> ENTIRE comparison recomputes in turns!
    const mixed = diamond.map((s) => (s.id === "right" ? { ...s, coverage: "turn-only" as const } : s));
    const fallback = computeRealizedCpm(mixed);
    expect(fallback.unit).toBe("turns");
    expect(fallback.coverage).toBe("turn-fallback");
    expect(fallback.criticalSteps).toBe(4); // 1 + 2 + 1 turns
    expect(fallback.totalWork).toBe(6); // 1 + 2 + 2 + 1 turns

    // Missing turn coverage -> lower-bound with null parallelism (never divide by missing data!)
    const missing = diamond.map((s) => (s.id === "left" ? { ...s, coverage: "none" as const } : s));
    const lb = computeRealizedCpm(missing);
    expect(lb.unit).toBe("lower-bound");
    expect(lb.coverage).toBe("lower-bound");
    expect(lb.parallelism).toBeNull();
  });

  test("versioned DAG enforces cycles, retroactive deps, independent cross-review, rejection unrolling, and finish gates", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "graph-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_g", rev: 1 },
        profile: "standard",
        goal: "Build verified kernel",
        key: "launch-g",
      });

      await host.call(swarmAdd, { mission, key: "add-w1", name: "writer-a", brief: "Write kernel" });
      await host.call(swarmAdd, { mission, key: "add-r1", name: "reviewer-b", brief: "Review kernel", role: "verifier" });

      // Patch plan: phases, thread, 2 nodes + edge
      const p1 = await host.call(swarmPlanPatch, {
        mission,
        key: "patch-1",
        baseRev: 0,
        reason: "Initial DAG",
        ops: [
          { op: "phase", id: "p1", title: "Implementation", ordinal: 0 },
          { op: "phase", id: "p2", title: "Integration", ordinal: 1 },
          { op: "thread", id: "t1", phase: "p1", ordinal: 0, title: "Core", goal: "Implement core" },
          { op: "addNode", id: "n1", thread: "t1", title: "Write core", estimate: 4, owner: "writer-a" },
          { op: "addNode", id: "n2", thread: "t1", title: "Integrate core", estimate: 2, owner: "writer-a" },
          { op: "link", pred: "n1", succ: "n2" },
        ],
      });
      expect(p1.planRev).toBe(1);

      // Cycle detection rejects n2 -> n1
      await expect(
        host.call(swarmPlanPatch, {
          mission,
          key: "patch-cycle",
          baseRev: 1,
          reason: "Bad cycle",
          ops: [{ op: "link", pred: "n2", succ: "n1" }],
        }),
      ).rejects.toThrow(/cycle/i);

      // Start n1 -> retroactive dependency insertion into started node n1 must fail!
      await host.call(swarmWorkReport, {
        mission,
        key: "rep-start",
        node: "n1",
        state: "running",
        creditedRounds: 2,
      });
      await expect(
        host.call(swarmPlanPatch, {
          mission,
          key: "patch-retro",
          baseRev: 1,
          reason: "Retroactive edge",
          ops: [
            { op: "addNode", id: "n0", thread: "t1", title: "Pre", estimate: 1 },
            { op: "link", pred: "n0", succ: "n1" },
          ],
        }),
      ).rejects.toThrow(/retroactive|already started/i);

      // Submit n1 with candidate digest
      await host.call(swarmWorkReport, {
        mission,
        key: "rep-submit",
        node: "n1",
        state: "submitted",
        digest: "sha256-cand-1",
        refs: ["art_patch_1"],
      });

      // Bind writer-a's generation so it can call as an authenticated member.
      const writerRow = host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "writer-a")))
        .get()!;
      host.db.client
        .update(swarmGenerationsTable)
        .set({ mark: "mark-writer-a", status: "bound" })
        .where(eq(swarmGenerationsTable.member, writerRow.id))
        .run();
      const writerToken = host.issueToken(principalOf("session", "mark-writer-a"), {
        grant: grant(["swarm.*"]),
      });
      const writerClient = await connect({
        home: home.path,
        id: "session:mark-writer-a",
        token: writerToken,
      });

      try {
        // Self-approval (writer-a accepting own node n1) MUST be blocked: identity is the caller's.
        await expect(
          writerClient.call(swarmWorkReport, {
            mission,
            key: "rep-self-ok",
            node: "n1",
            state: "accepted",
            digest: "sha256-cand-1",
            refs: ["art_review_1"],
          }),
        ).rejects.toThrow(/cannot approve their own node/i);

        // A worker-supplied `reviewer` is never trusted: naming someone else is denied.
        await expect(
          writerClient.call(swarmWorkReport, {
            mission,
            key: "rep-spoof",
            node: "n1",
            state: "accepted",
            digest: "sha256-cand-1",
            reviewer: "reviewer-b",
            refs: ["art_review_1"],
          }),
        ).rejects.toThrow(/reviewer-identity-mismatch|authenticated caller|does not match|denied/i);
      } finally {
        writerClient.close();
      }

      // Digest mismatch MUST conflict!
      await expect(
        host.call(swarmWorkReport, {
          mission,
          key: "rep-bad-digest",
          node: "n1",
          state: "accepted",
          digest: "sha256-stale",
          reviewer: "reviewer-b",
          refs: ["art_review_1"],
        }),
      ).rejects.toThrow(/digest/i);

      // Rejecting n1 unrolls forward fix + re-review nodes assigned to original writer without back edges!
      const rejected = await host.call(swarmWorkReport, {
        mission,
        key: "rep-reject",
        node: "n1",
        state: "rejected",
        reviewer: "reviewer-b",
        refs: ["art_fail_1"],
      });
      expect(rejected.planRev).toBe(2);
      const planAfterReject = await host.call(swarmPlanGet, { mission });
      const fixNode = planAfterReject.nodes.find((n) => n.id.startsWith("n1-fix-"));
      const reviewNode = planAfterReject.nodes.find((n) => n.id.startsWith("n1-review-"));
      expect(fixNode?.owner).toBe("writer-a");
      expect(reviewNode?.kind).toBe("review");
      expect(planAfterReject.agyPlanJson.planRev).toBe(2);

      // Operation wait duration does NOT inflate critical steps!
      host.db.client
        .update(swarmMembersTable)
        .set({
          state: "operation-wait",
          wait: JSON.stringify({
            waiting: true,
            kind: "operation-wait",
            since: START - 45 * 60 * 1000,
            label: "Waiting on host operation",
          }),
        })
        .where(eq(swarmMembersTable.name, "writer-a"))
        .run();
      host.db.client
        .insert(swarmSegmentsTable)
        .values({
          m: mission,
          id: "seg-1",
          node: "n1",
          op: "op-1",
          attempt: 1,
          member: "writer-a",
          gen: 1,
          predecessors: "[]",
          started: START - 60_000,
          ended: START - 30_000,
          rounds: 2,
          calls: 5,
          turns: 1,
          coverage: "exact",
        })
        .run();

      const metrics = await host.call(swarmMetrics, { mission });
      expect(metrics.criticalSteps).toBe(2);
      expect(metrics.timeBreakdown.operationWaitMs).toBeGreaterThanOrEqual(45 * 60 * 1000);
      expect(metrics.forecastFraction).not.toBeNull();
      expect(metrics.forecastFraction!).toBeLessThan(1);

      // swarm.finish blocks while required nodes are not accepted
      const blockedFinish = await host.call(swarmFinish, {
        mission,
        key: "fin-1",
        summaryRef: "art_sum",
        evidence: ["art_ev"],
        planRev: 2,
      });
      expect(blockedFinish.status).toBe("blocked");
      expect((blockedFinish.missingGates ?? []).length).toBeGreaterThan(0);

      // Accept all required nodes -> swarm.finish succeeds!
      for (const reqNode of planAfterReject.nodes.filter((n) => n.required && n.state !== "accepted")) {
        await host.call(swarmWorkReport, {
          mission,
          key: `acc-${reqNode.id}`,
          node: reqNode.id,
          state: "accepted",
          digest: `sha-${reqNode.id}`,
          reviewer: reqNode.owner === "reviewer-b" ? "coordinator" : "reviewer-b",
          refs: [`art_ok_${reqNode.id}`],
        });
      }
      const doneFinish = await host.call(swarmFinish, {
        mission,
        key: "fin-2",
        summaryRef: "art_sum",
        evidence: ["art_ev"],
        planRev: 2,
      });
      expect(doneFinish.status).toBe("completed");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("projector maps SessionAdmissionChanged -> opaque operation-wait, deduplicates SessionToolDelta into K/C/W, and settles member cleanly", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      plugin("sessions", (api) => {
        api.declare(SessionAdmissionChanged, SessionToolDelta, SessionTurnSettled);
      }),
    );
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "proj-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_proj", rev: 1 },
        profile: "standard",
        goal: "Test projector telemetry",
        key: "l-proj",
      });
      const added = await host.call(swarmAdd, {
        mission,
        key: "add-p",
        name: "scout",
        brief: "Inspect codebase",
      });
      const d = await host.call(swarmDrain, { mission, epoch: 1, limit: 8 });
      const cmd = d.commands.find((c) => c.id === added.commands[0])!;
      await host.call(swarmAck, {
        mission,
        epoch: 1,
        id: cmd.id,
        fence: cmd.fence,
        status: "acknowledged",
        result: {
          session: "s-scout-1",
          mark: "mark-scout-1",
          handle: { session: "s-scout-1", operation: "op-scout-1" },
        },
      });

      // Emit SessionAdmissionChanged(queued) -> member shows opaque operation-wait (no pool info!)
      await host.emit(SessionAdmissionChanged, {
        v: 1,
        id: "adm-1",
        at: START + 100,
        rev: 1,
        op: "op-scout-1",
        attempt: 1,
        state: "queued",
        scopeIds: ["pool:secret-account"],
        fence: 1,
      });
      const stWait = await host.call(swarmStatus, { mission, member: "scout" });
      const scoutWait = stWait.roster.items[0]!;
      expect(scoutWait.state).toBe("operation-wait");
      expect(scoutWait.wait?.kind).toBe("operation-wait");
      expect(JSON.stringify(scoutWait)).not.toContain("secret-account");

      // Emit SessionAdmissionChanged(running) so scout is working, then pending tool delta!
      await host.emit(SessionAdmissionChanged, {
        v: 1,
        id: "adm-2",
        at: START + 150,
        rev: 2,
        op: "op-scout-1",
        attempt: 1,
        state: "running",
        scopeIds: ["pool:secret-account"],
        fence: 1,
      });

      const pendingDelta = {
        v: 1 as const,
        id: "td-0",
        at: START + 180,
        rev: 1,
        session: "s-scout-1" as never,
        op: "op-scout-1",
        attempt: 1,
        coverage: "full" as const,
        rounds: [{ roundId: "r-1", at: START + 180, ordinal: 1, final: false }],
        entries: [
          { callId: "c-1", roundId: "r-1", tool: "read_file", started: START + 181, status: "pending" as const },
        ],
      };
      await host.emit(SessionToolDelta, pendingDelta);

      const stActiveTool = await host.call(swarmStatus, { mission, member: "scout" });
      expect(stActiveTool.roster.items[0]?.activeTool).toEqual({
        tool: "read_file",
        status: "pending",
        started: START + 181,
      });
      expect(stActiveTool.roster.items[0]?.recentTools).toEqual([
        { tool: "read_file", status: "pending", at: START + 181 },
      ]);

      // Emit completion + additional tools (5 total -> recentTools capped at 4; c-1 deduped in K!)
      const deltaPayload = {
        v: 1 as const,
        id: "td-1",
        at: START + 200,
        rev: 2,
        session: "s-scout-1" as never,
        op: "op-scout-1",
        attempt: 1,
        coverage: "full" as const,
        rounds: [{ roundId: "r-1", at: START + 200, ordinal: 1, final: false }],
        entries: [
          { callId: "c-1", roundId: "r-1", tool: "read_file", started: START + 181, ended: START + 195, status: "done" as const },
          { callId: "c-2", roundId: "r-1", tool: "swarm_post", started: START + 202, ended: START + 205, status: "done" as const },
          { callId: "c-3", roundId: "r-1", tool: "grep", started: START + 210, ended: START + 215, status: "done" as const },
          { callId: "c-4", roundId: "r-1", tool: "edit_file", started: START + 220, ended: START + 225, status: "failed" as const },
          { callId: "c-5", roundId: "r-1", tool: "run_tests", started: START + 230, status: "pending" as const },
        ],
      };
      await host.emit(SessionToolDelta, deltaPayload);
      await host.emit(SessionToolDelta, { ...deltaPayload, id: "td-2", rev: 3 });

      const stCapped = await host.call(swarmStatus, { mission, member: "scout" });
      expect(stCapped.roster.items[0]?.activeTool).toEqual({
        tool: "run_tests",
        status: "pending",
        started: START + 230,
      });
      expect(stCapped.roster.items[0]?.recentTools).toEqual([
        { tool: "run_tests", status: "pending", at: START + 230 },
        { tool: "edit_file", status: "failed", at: START + 225 },
        { tool: "grep", status: "done", at: START + 215 },
        { tool: "swarm_post", status: "done", at: START + 205 },
      ]);

      const m = await host.call(swarmMetrics, { mission });
      expect(m.toolCalls).toBe(5);
      expect(m.coordinationCalls).toBe(1);

      // Foreign unbound session delta is strictly ignored!
      await host.emit(SessionToolDelta, {
        ...deltaPayload,
        id: "td-foreign",
        rev: 4,
        session: "s-other-999" as never,
        op: "op-foreign-999",
        entries: [{ callId: "c-foreign", tool: "read_file", started: START + 300, status: "done" as const }],
      });
      expect((await host.call(swarmMetrics, { mission })).toolCalls).toBe(5);

      // Settlement returns member cleanly to waiting and clears activeTool
      await host.emit(SessionTurnSettled, {
        session: "s-scout-1" as never,
        operation: "op-scout-1",
        result: { status: "completed", value: { done: true } },
      });
      const stDone = await host.call(swarmStatus, { mission, member: "scout" });
      expect(stDone.roster.items[0]?.state).toBe("waiting");
      expect(stDone.roster.items[0]?.activeTool).toBeNull();
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("swarm.work.report notes up to 1000 chars validate cleanly across work.report, plan.get, thread, evidence, and activity", async () => {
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
          label: "notes-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_notes", rev: 1 },
        profile: "standard",
        goal: "Verify long review notes do not break output schemas",
        key: "launch-notes",
      });
      await host.call(swarmAdd, { mission, key: "add-dev", name: "dev", brief: "Implement change" });
      await host.call(swarmAdd, { mission, key: "add-rev", name: "rev", role: "verifier", brief: "Verify change" });

      const longTitle = "T".repeat(200);
      await host.call(swarmPlanPatch, {
        mission,
        key: "p1",
        baseRev: 0,
        reason: "Define threads and nodes",
        ops: [
          { op: "phase", id: "delivery", title: "Delivery", ordinal: 1 },
          { op: "thread", id: "changes", phase: "delivery", ordinal: 1, title: "Changes", goal: "Deliver verified changes" },
          { op: "addNode", id: "resume", thread: "changes", title: "resume", estimate: 5, owner: "dev" },
          { op: "addNode", id: "longnode", thread: "changes", title: longTitle, estimate: 2, owner: "dev" },
        ],
      });

      const digest = "9".repeat(64);
      const longNote = "ACCEPTED for digest: " + "verified check details; ".repeat(35);
      expect(longNote.length).toBeGreaterThan(500);
      expect(longNote.length).toBeLessThanOrEqual(1000);

      await host.call(swarmWorkReport, {
        mission,
        key: "sub-1",
        node: "resume",
        state: "submitted",
        digest,
      });

      const revMember = host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "rev")))
        .get()!;
      host.db.client
        .update(swarmGenerationsTable)
        .set({ mark: "mark-rev-notes", session: "s-rev-notes", status: "bound" })
        .where(eq(swarmGenerationsTable.member, revMember.id))
        .run();

      const revToken = host.issueToken(principalOf("session", "mark-rev-notes"), { grant: grant(["swarm.*"]) });
      const revClient = await connect({ home: home.path, id: "session:mark-rev-notes", token: revToken });
      try {
        // Accepting with >500 char note (up to 1000) must validate cleanly on output and all read endpoints
        const accepted = await revClient.call(swarmWorkReport, {
          key: "acc-1",
          node: "resume",
          state: "accepted",
          digest,
          refs: ["commit:d6e22b80df154c9b2a336cf698ed5fae54c52e2d", "branch:wt-ce5303"],
          note: longNote,
        });
        expect(accepted.node.state).toBe("accepted");
        expect(accepted.node.evidence).toHaveLength(2);
        expect(accepted.node.evidence[0]?.note).toBe(longNote);

        // Rejecting a 200-char titled node must also truncate Fix:/Re-review: titles to <=200 chars
        const rejected = await revClient.call(swarmWorkReport, {
          key: "rej-long",
          node: "longnode",
          state: "rejected",
          refs: ["review:longnode"],
          note: "R".repeat(1000),
        });
        expect(rejected.node.state).toBe("rejected");

        const plan = await revClient.call(swarmPlanGet, {});
        expect(plan.nodes.find((n) => n.id === "resume")?.evidence[0]?.note).toBe(longNote);
        expect(plan.nodes.every((n) => n.title.length <= 200)).toBe(true);

        const thread = await revClient.call(swarmThread, { thread: "changes" });
        expect(thread.nodes?.find((n) => n.id === "resume")?.evidence[0]?.note).toBe(longNote);

        const ev = await host.call(swarmEvidence, { mission, node: "resume" });
        expect(ev.items).toHaveLength(2);
        expect(ev.items[0]?.note).toBe(longNote);

        const act = await host.call(swarmActivity, { mission, node: "resume" });
        expect(act.items.every((item) => item.summary.length <= 300)).toBe(true);
      } finally {
        await revClient.close();
      }
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("projector resolves session-less tsub admission transitions and session.turn-started so activeWorkers reflects live work", async () => {
    const home = await tempHome();
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    const sessionFixture = plugin("sessions", (api) => {
      api.declare(
        SessionStarted,
        SessionOperationQueued,
        SessionAdmissionChanged,
        SessionTurnStarted,
        SessionTurnSettled,
      );
    });
    host.use(
      sessionFixture,
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "opwait-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_opwait", rev: 1 },
        profile: "standard",
        goal: "Track live activeWorkers across tsub admission transitions",
        key: "launch-opwait",
      });
      await host.call(swarmAdd, { mission, key: "add-w1", name: "worker-a", brief: "Implement slice" });
      const drained = await host.call(swarmDrain, { mission, epoch: 1 });
      const provCmd = drained.commands[0]!;

      await host.emit(SessionStarted, {
        id: "s-a10001" as never,
        session: "ncode nat-w1" as never,
      });
      await host.call(swarmAck, {
        mission,
        epoch: 1,
        id: provCmd.id,
        fence: provCmd.fence,
        status: "acknowledged",
        result: {
          session: "s-a10001",
          mark: "mark-w1",
          handle: { session: "ncode nat-w1", operation: `${provCmd.operationKey}:brief` },
        },
      });

      // 1. session.operation.queued binds tsub:... to ncode nat-w1 and puts worker-a into operation-wait
      await host.emit(SessionOperationQueued, {
        v: 1,
        id: "so-q1",
        at: START + 100,
        rev: 1,
        op: "tsub:aaaa11112222333344445555",
        session: "ncode nat-w1" as never,
        action: "session.turn-submit",
        routeLabel: "default",
        ticket: 1,
      });
      const stQueued = await host.call(swarmStatus, { mission, member: "worker-a" });
      expect(stQueued.roster.items[0]?.state).toBe("operation-wait");
      expect(stQueued.activeWorkers).toBe(0);

      // 2. session.admission.changed (dispatching) carries ONLY op: "tsub:..." without session!
      await host.emit(SessionAdmissionChanged, {
        v: 1,
        id: "so-d1",
        at: START + 200,
        rev: 2,
        op: "tsub:aaaa11112222333344445555",
        attempt: 1,
        state: "dispatching",
        scopeIds: ["pool:default"],
        fence: 1,
      });
      const stDispatching = await host.call(swarmStatus, { mission, member: "worker-a" });
      expect(stDispatching.roster.items[0]?.state).toBe("working");
      expect(stDispatching.roster.items[0]?.wait).toBeNull();
      expect(stDispatching.activeWorkers).toBe(1);

      // 3. Re-entering operation-wait and receiving session.turn-started transitions back to working
      await host.emit(SessionAdmissionChanged, {
        v: 1,
        id: "so-r1",
        at: START + 300,
        rev: 3,
        op: "tsub:aaaa11112222333344445555",
        attempt: 1,
        state: "retry_due",
        scopeIds: ["pool:default"],
        fence: 2,
      });
      expect((await host.call(swarmStatus, { mission, member: "worker-a" })).activeWorkers).toBe(0);

      await host.emit(SessionTurnStarted, {
        session: "ncode nat-w1" as never,
        turn: 1,
      });
      const stTurnStarted = await host.call(swarmStatus, { mission, member: "worker-a" });
      expect(stTurnStarted.roster.items[0]?.state).toBe("working");
      expect(stTurnStarted.roster.items[0]?.wait).toBeNull();
      expect(stTurnStarted.activeWorkers).toBe(1);

      // 4. Durable fallback via persisted wait.operation when op was never seen in SwarmSessionIndex
      host.db.client
        .update(swarmMembersTable)
        .set({
          state: "operation-wait",
          wait: JSON.stringify({
            waiting: true,
            kind: "operation-wait",
            operation: "tsub:ffff99998888777766665555",
            since: START + 400,
            label: "Waiting on host operation",
          }),
        })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "worker-a")))
        .run();
      await host.emit(SessionAdmissionChanged, {
        v: 1,
        id: "so-run2",
        at: START + 500,
        rev: 4,
        op: "tsub:ffff99998888777766665555",
        attempt: 1,
        state: "running",
        scopeIds: ["pool:default"],
        fence: 1,
      });
      const stFallback = await host.call(swarmStatus, { mission, member: "worker-a" });
      expect(stFallback.roster.items[0]?.state).toBe("working");
      expect(stFallback.activeWorkers).toBe(1);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
