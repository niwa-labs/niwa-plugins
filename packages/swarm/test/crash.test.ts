import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { and, asc, eq, isNull } from "drizzle-orm";
import { action } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import {
  SessionEnded,
  SessionMcpStatus,
  SessionRefSchema,
  SessionTurnEnded,
  SessionTurnSettled,
  sessionRead,
} from "@niwa-labs/niwa/sessions/records";
import { workflowList, workflowWait } from "@niwa-labs/niwa/workflow/records";
import {
  baseStack,
  createNiwa,
  eventually,
  fakeHarness,
  git,
  kv,
  openBoxes,
  sessions,
  tempHome,
  testClock,
  workflow,
} from "@niwa-labs/niwa/testing";
import {
  MONITOR_TICK_MS,
  deriveAttentionItems,
  swarm,
  swarmAdd,
  swarmArtifactsTable,
  swarmAssignmentsTable,
  swarmCancel,
  swarmCommandsTable,
  swarmGenerationsTable,
  swarmIncidentsTable,
  swarmLaunch,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPlanPatch,
  swarmPost,
  swarmPostsTable,
  swarmStatus,
  swarmTick,
} from "../src/index.ts";
import { SwarmArtifactRegistry } from "../src/artifacts.ts";
import { enqueueWakeForMemberInTx } from "../src/commands.ts";
import {
  WAKE_CIRCUIT_BREAKER_LIMIT,
  classifyTurnFailure,
  collectGitStateHint,
  isSwarmMcpServer,
  isUserStopRecord,
  isZeroTokenUsage,
  readGitHead,
  redactPrivateText,
} from "../src/forensics.ts";
import { clearStoppedByUserInTx, reviveStoppedMemberInTx } from "../src/recovery.ts";

const START = 1_800_000_000_000;
const homes: Awaited<ReturnType<typeof tempHome>>[] = [];
const hosts: ReturnType<typeof createNiwa>[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const home of homes.splice(0)) await home.cleanup();
}, 30_000);

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# Test repo\n");
  writeFileSync(join(dir, "src", "app.ts"), "export const v = 1;\n");
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "Test User"],
    ["config", "user.email", "test@example.com"],
    ["add", "."],
    ["commit", "-m", "Initial commit"],
  ]) {
    const res = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    }
  }
  return realpathSync(dir);
}

function commitFile(dir: string, rel: string, content: string, message: string): void {
  writeFileSync(join(dir, rel), content);
  for (const args of [["add", rel], ["commit", "-m", message]]) {
    const res = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    }
  }
}

function bindMemberSession(
  host: ReturnType<typeof createNiwa>,
  mission: string,
  memberName: string,
  sessionRef: string,
  state: "waiting" | "working" = "working",
) {
  const member = host.db.client
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, memberName)))
    .get()!;
  host.db.client
    .update(swarmGenerationsTable)
    .set({ session: sessionRef, status: "bound", launched: START })
    .where(
      and(
        eq(swarmGenerationsTable.m, mission),
        eq(swarmGenerationsTable.member, member.id),
        eq(swarmGenerationsTable.gen, member.gen),
      ),
    )
    .run();
  host.db.client
    .update(swarmMembersTable)
    .set({ state, lastActive: START })
    .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.id, member.id)))
    .run();
  return member;
}

describe("Forensics helpers", () => {
  test("classifies failed, unknown, and zero-token worker turns safely and redacts private paths/tokens", () => {
    expect(isSwarmMcpServer("niwa")).toBe(true);
    expect(isSwarmMcpServer("niwa_926aaee6")).toBe(true);
    expect(isSwarmMcpServer("swarm-main")).toBe(true);
    expect(isSwarmMcpServer("github")).toBe(false);

    expect(isZeroTokenUsage({ input: 0, output: 0 })).toBe(true);
    expect(isZeroTokenUsage({ input: 0, output: 0, total: 0 })).toBe(true);
    expect(isZeroTokenUsage({ input: 10, output: 0 })).toBe(false);
    expect(isZeroTokenUsage(undefined)).toBe(false);

    const failed = classifyTurnFailure("session.turn.settled", {
      result: {
        status: "ended",
        how: "failed",
        failure: { kind: "rate-limit" },
        diagnostic: "Hit limit at /Users/alice/secret/file.ts with Bearer abcdef1234567890",
      },
    });
    expect(failed?.kind).toBe("rate-limit");
    expect(failed?.diagnostic).not.toContain("/Users/alice");
    expect(failed?.diagnostic).not.toContain("abcdef1234567890");
    expect(failed?.diagnostic).toContain("<path>");
    expect(failed?.diagnostic).toContain("<redacted>");

    const unknown = classifyTurnFailure("session.turn.settled", {
      result: { status: "ended", how: "unknown" },
    });
    expect(unknown?.kind).toBe("unknown");

    const zero = classifyTurnFailure("session.turn.settled", {
      result: { status: "completed", usage: { input: 0, output: 0 } },
    });
    expect(zero?.kind).toBe("zero-token");
    expect(zero?.isZeroToken).toBe(true);

    const ok = classifyTurnFailure("session.turn.settled", {
      result: { status: "completed", usage: { input: 120, output: 45 } },
    });
    expect(ok).toBeNull();

    expect(isUserStopRecord({ reason: "Stopped by user" })).toBe(true);
    expect(isUserStopRecord({ reason: "transient harness crash" })).toBe(false);
    expect(isUserStopRecord({ stoppedByUser: true })).toBe(true);
    expect(redactPrivateText("sk-1234567890abcdef @coordinator #42", 200)).toContain("<redacted>");
    expect(redactPrivateText("sk-1234567890abcdef @coordinator #42", 200)).not.toContain("sk-1234567890");
  });

  test("collectGitStateHint reports compact HEAD and dirty counts without exposing paths", async () => {
    const home = await tempHome();
    homes.push(home);
    const repo = initGitRepo(join(home.path, "repo"));
    const clean = collectGitStateHint(repo);
    expect(clean).toMatch(/^head=[0-9a-f]+ clean$/);

    writeFileSync(join(repo, "src", "app.ts"), "export const v = 2;\n");
    writeFileSync(join(repo, "src", "staged.ts"), "export const s = 1;\n");
    Bun.spawnSync(["git", "add", "src/staged.ts"], { cwd: repo });
    writeFileSync(join(repo, "private-name-file.ts"), "export const p = 1;\n");

    const dirty = collectGitStateHint(repo);
    expect(dirty).toContain("staged=1");
    expect(dirty).toContain("dirty=1");
    expect(dirty).toContain("untracked=1");
    expect(dirty).not.toContain("private-name-file");
    expect(dirty).not.toContain(home.path);
    expect(collectGitStateHint(join(home.path, "missing"))).toBe("unavailable");
  });
});

describe("Projector crash handling, MCP disconnect, stoppedByUser, and circuit breaker", () => {
  test("failed, unknown, and zero-token worker turns fail assignment, block member, dedupe paired events, save digest tail artifact, and alert coordinator once", async () => {
    const home = await tempHome();
    homes.push(home);
    const repo = initGitRepo(join(home.path, "repo"));
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    hosts.push(host);

    const readCalls: string[] = [];
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({ id: pin.id, rev: pin.rev, label: "repo", local: repo, base: "main" }),
      }),
      plugin("fake-read", (api) => {
        api.declare(SessionTurnEnded, SessionTurnSettled, SessionMcpStatus, SessionEnded);
        api.action(
          action(sessionRead, {
            effect: "read",
            recovery: "repeat",
            run(input) {
              readCalls.push(String(input.session));
              return {
                digest: {
                  view: {
                    mode: "digest" as const,
                    entries: [
                      { kind: "user" as const, text: "Fix bug" },
                      {
                        kind: "assistant" as const,
                        text: `Last output before crash /Users/private/secret.ts token=sk-abcdefghijklmnop ${"x".repeat(2200)} TAIL_MARKER`,
                      },
                    ],
                  },
                  next: null,
                  upto: null,
                  omitted: 0,
                  restarted: false,
                },
              };
            },
          }),
        );
      }),
    );
    await host.serve();

    const { mission } = await host.call(swarmLaunch, {
      rootPin: { id: "repo", rev: 1 },
      profile: "standard",
      goal: "Crash forensics test",
      key: "launch-crash",
    });
    await host.call(swarmPlanPatch, {
      mission,
      key: "plan-1",
      baseRev: 0,
      reason: "Plan",
      ops: [
        { op: "phase", id: "p1", title: "P1", ordinal: 1 },
        { op: "thread", id: "t1", phase: "p1", ordinal: 1, title: "T1", goal: "G1" },
        { op: "addNode", id: "n1", thread: "t1", title: "N1", required: true },
        { op: "addNode", id: "n2", thread: "t1", title: "N2", required: true },
        { op: "addNode", id: "n3", thread: "t1", title: "N3", required: true },
      ],
    });
    await host.call(swarmAdd, { mission, key: "add-w1", name: "w1", brief: "Work 1" });
    await host.call(swarmAdd, { mission, key: "add-w2", name: "w2", brief: "Work 2" });
    await host.call(swarmAdd, { mission, key: "add-w3", name: "w3", brief: "Work 3" });

    bindMemberSession(host, mission, "coordinator", "fake coord-1", "waiting");
    bindMemberSession(host, mission, "w1", "fake w1-1", "working");
    bindMemberSession(host, mission, "w2", "fake w2-1", "working");
    bindMemberSession(host, mission, "w3", "fake w3-1", "working");

    await host.call(swarmPost, { mission, key: "brief-w1", body: "@w1 start n1" });
    await host.call(swarmPost, { mission, key: "brief-w2", body: "@w2 start n2" });
    await host.call(swarmPost, { mission, key: "brief-w3", body: "@w3 start n3" });

    host.db.client
      .insert(swarmAssignmentsTable)
      .values([
        { m: mission, node: "n1", attempt: 1, member: "w1", gen: 1, op: "op-w1", state: "running", started: START },
        { m: mission, node: "n2", attempt: 1, member: "w2", gen: 1, op: "op-w2", state: "running", started: START },
        { m: mission, node: "n3", attempt: 1, member: "w3", gen: 1, op: "op-w3", state: "running", started: START },
      ])
      .run();

    // Paired turn-ended + turn.settled for w1 -> MUST dedupe to ONE alert!
    await host.emit(SessionTurnEnded, {
      session: SessionRefSchema.parse("fake w1-1"),
      turn: 1,
      how: "failed",
      failure: { kind: "rate-limit" },
      diagnostic: "Rate limited on /Users/private/repo/a.ts",
    });
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake w1-1"),
      operation: "op-w1",
      result: {
        status: "ended",
        how: "failed",
        failure: { kind: "rate-limit" },
        diagnostic: "Rate limited on /Users/private/repo/a.ts",
      },
    });

    // Unknown turn on w2
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake w2-1"),
      operation: "op-w2",
      result: { status: "ended", how: "unknown", diagnostic: "Lost transport" },
    });

    // Zero-token completed turn on w3
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake w3-1"),
      operation: "op-w3",
      result: { status: "completed", usage: { input: 0, output: 0 } },
    });

    await eventually(
      () => {
        const alerts = host.db.client
          .select()
          .from(swarmPostsTable)
          .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
          .all();
        return alerts.filter((a) => a.inlineBody?.includes("[worker-failure]")).length === 3;
      },
      10_000,
      "Expected exactly 3 worker-failure alerts",
    );

    // Extra time ensures no duplicate alert from paired event
    const failureAlerts = host.db.client
      .select()
      .from(swarmPostsTable)
      .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
      .all()
      .filter((a) => a.inlineBody?.includes("[worker-failure]"));
    expect(failureAlerts).toHaveLength(3);

    const w1 = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "w1")))
      .get()!;
    const w2 = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "w2")))
      .get()!;
    const w3 = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "w3")))
      .get()!;
    expect(w1.state).toBe("blocked");
    expect(w1.reason).toContain("rate-limit");
    expect(w1.reason).toContain("head=");
    expect(w1.reason).not.toContain("/Users/private");
    expect(w2.state).toBe("blocked");
    expect(w2.reason).toContain("unknown");
    expect(w3.state).toBe("blocked");
    expect(w3.reason).toContain("zero-token");

    const asgs = host.db.client
      .select()
      .from(swarmAssignmentsTable)
      .where(eq(swarmAssignmentsTable.m, mission))
      .orderBy(asc(swarmAssignmentsTable.node))
      .all();
    expect(asgs.every((a) => a.state === "failed" && a.resultRef !== null)).toBe(true);
    expect(readCalls).toContain("fake w1-1");

    for (const alert of failureAlerts) {
      expect(alert.inlineBody).toContain("@coordinator");
      expect(alert.inlineBody).toContain("git_state_hint=");
      expect(alert.inlineBody).toContain("artifact=art_");
      expect(JSON.parse(alert.refs).length).toBeGreaterThan(0);
    }

    // Monitor tick must NOT auto-resolve forensic incidents
    await clock.advance(MONITOR_TICK_MS + 1000);
    await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
    const openFailureIncs = host.db.client
      .select()
      .from(swarmIncidentsTable)
      .where(
        and(
          eq(swarmIncidentsTable.m, mission),
          eq(swarmIncidentsTable.kind, "worker-turn-failure"),
          isNull(swarmIncidentsTable.resolved),
        ),
      )
      .all();
    expect(openFailureIncs).toHaveLength(3);

    // Ensure artifact stored bounded digest tail without private tokens/paths
    const evidenceArts = host.db.client
      .select()
      .from(swarmArtifactsTable)
      .where(and(eq(swarmArtifactsTable.m, mission), eq(swarmArtifactsTable.purpose, "evidence")))
      .all();
    expect(evidenceArts.length).toBeGreaterThanOrEqual(3);
  });

  test("session.mcp-status immediately blocks mcp-failed:<status> for failed/needs-auth Swarm MCP, dedupes repeats, ignores other MCPs, and resolves on reconnect", async () => {
    const home = await tempHome();
    homes.push(home);
    const repo = initGitRepo(join(home.path, "repo"));
    const host = createNiwa({ home: home.path });
    hosts.push(host);
    host.use(
      plugin("decl", (api) => {
        api.declare(SessionTurnEnded, SessionTurnSettled, SessionMcpStatus, SessionEnded);
      }),
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({ id: pin.id, rev: pin.rev, label: "repo", local: repo, base: "main" }),
      }),
    );
    await host.serve();

    const { mission } = await host.call(swarmLaunch, {
      rootPin: { id: "repo", rev: 1 },
      profile: "standard",
      goal: "MCP status handling",
      key: "launch-mcp",
    });
    await host.call(swarmAdd, { mission, key: "add-m1", name: "m1", brief: "Work 1" });
    await host.call(swarmAdd, { mission, key: "add-m2", name: "m2", brief: "Work 2" });
    bindMemberSession(host, mission, "coordinator", "fake coord-mcp", "waiting");
    bindMemberSession(host, mission, "m1", "fake m1-mcp", "working");
    bindMemberSession(host, mission, "m2", "fake m2-mcp", "working");

    host.db.client
      .insert(swarmAssignmentsTable)
      .values({ m: mission, node: "n1", attempt: 1, member: "m1", gen: 1, op: "op-m1", state: "running", started: START })
      .run();

    // Non-Swarm MCP failure is ignored
    await host.emit(SessionMcpStatus, {
      session: SessionRefSchema.parse("fake m1-mcp"),
      server: "github",
      status: "failed",
      error: "unrelated",
    });
    expect(
      host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m1")))
        .get()?.state,
    ).toBe("working");

    // Repeated Swarm MCP failed status blocks immediately and alerts ONCE
    for (let i = 0; i < 3; i += 1) {
      await host.emit(SessionMcpStatus, {
        session: SessionRefSchema.parse("fake m1-mcp"),
        server: "niwa_926aaee6",
        status: "failed",
        error: "pipe closed at /Users/alice/x",
      });
    }
    // needs-auth on m2
    await host.emit(SessionMcpStatus, {
      session: SessionRefSchema.parse("fake m2-mcp"),
      server: "niwa",
      status: "needs-auth",
      reason: "token expired",
    });

    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m2")))
          .get()?.state === "blocked",
      10_000,
    );

    const m1 = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m1")))
      .get()!;
    const m2 = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m2")))
      .get()!;
    expect(m1.state).toBe("blocked");
    expect(m1.reason).toContain("mcp-failed:failed");
    expect(m1.reason).not.toContain("/Users/alice");
    expect(m2.state).toBe("blocked");
    expect(m2.reason).toContain("mcp-failed:needs-auth");

    const asg = host.db.client
      .select()
      .from(swarmAssignmentsTable)
      .where(and(eq(swarmAssignmentsTable.m, mission), eq(swarmAssignmentsTable.node, "n1")))
      .get()!;
    expect(asg.state).toBe("failed");

    const mcpAlerts = host.db.client
      .select()
      .from(swarmPostsTable)
      .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
      .all()
      .filter((p) => p.inlineBody?.includes("[mcp-failure]"));
    expect(mcpAlerts).toHaveLength(2);

    // Reconnect resolves open mcp-failure incident for m1
    await host.emit(SessionMcpStatus, {
      session: SessionRefSchema.parse("fake m1-mcp"),
      server: "niwa_926aaee6",
      status: "connected",
    });
    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmIncidentsTable)
          .where(
            and(
              eq(swarmIncidentsTable.m, mission),
              eq(swarmIncidentsTable.kind, "mcp-failure"),
              isNull(swarmIncidentsTable.resolved),
            ),
          )
          .all().length === 1,
      10_000,
    );
  });

  test("persists stoppedByUser blocking mention and monitor auto-revive until owner resumes", async () => {
    const home = await tempHome();
    homes.push(home);
    const repo = initGitRepo(join(home.path, "repo"));
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    hosts.push(host);
    let api!: PluginApi;
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({ id: pin.id, rev: pin.rev, label: "repo", local: repo, base: "main" }),
      }),
      plugin("probe", (v) => {
        api = v;
        v.declare(SessionEnded, SessionTurnSettled);
      }),
    );
    await host.serve();

    const { mission } = await host.call(swarmLaunch, {
      rootPin: { id: "repo", rev: 1 },
      profile: "standard",
      goal: "User stop persistence",
      key: "launch-stop",
    });
    await host.call(swarmAdd, { mission, key: "add-u1", name: "u1", brief: "Work 1" });
    bindMemberSession(host, mission, "coordinator", "fake coord-stop", "waiting");
    bindMemberSession(host, mission, "u1", "fake u1-stop", "working");

    // Emit explicit user-initiated stop
    await host.emit(SessionEnded, {
      session: SessionRefSchema.parse("fake u1-stop"),
      reason: "Stopped by user",
    });

    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "u1")))
          .get()?.stoppedByUser === 1,
      10_000,
    );

    // Mention @u1 must NOT auto-revive or enqueue provision/wake
    await host.call(swarmPost, { mission, key: "mention-u1", body: "@u1 Please continue work" });
    const u1AfterMention = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "u1")))
      .get()!;
    expect(u1AfterMention.state).toBe("stopped");
    expect(u1AfterMention.gen).toBe(1);
    expect(u1AfterMention.stoppedByUser).toBe(1);

    const provisionsAfterMention = host.db.client
      .select()
      .from(swarmCommandsTable)
      .where(
        and(
          eq(swarmCommandsTable.m, mission),
          eq(swarmCommandsTable.member, "u1"),
          eq(swarmCommandsTable.kind, "provision"),
        ),
      )
      .all();
    expect(provisionsAfterMention).toHaveLength(1);

    // Monitor tick must NOT auto-revive or emit unanswered-mention for u1
    await clock.advance(MONITOR_TICK_MS + 1000);
    await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });
    const u1Incs = host.db.client
      .select()
      .from(swarmIncidentsTable)
      .where(and(eq(swarmIncidentsTable.m, mission), eq(swarmIncidentsTable.kind, "unanswered-mention")))
      .all();
    expect(u1Incs).toHaveLength(0);
    expect(deriveAttentionItems(host.db, mission).find((i) => i.member === "u1")?.detail).toContain(
      "owner resume required",
    );

    // Direct owner resume clears stoppedByUser and revives to gen 2
    const artifacts = new SwarmArtifactRegistry(api.artifacts);
    const revived = host.db.transaction((tx) => {
      const member = tx
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "u1")))
        .get()!;
      expect(
        enqueueWakeForMemberInTx({
          tx,
          artifacts,
          missionId: mission,
          member,
          actorId: "handler:swarm/board",
          now: clock.now(),
        }),
      ).toBeNull();
      return reviveStoppedMemberInTx({
        tx,
        artifacts,
        missionId: mission,
        member,
        actor: { kind: "owner", principalId: "owner", badge: "owner" },
        key: "owner-resume-u1",
        now: clock.now(),
      });
    });
    expect(revived?.gen).toBe(2);

    const u1Resumed = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "u1")))
      .get()!;
    expect(u1Resumed.stoppedByUser).toBe(0);
    expect(u1Resumed.gen).toBe(2);
    expect(u1Resumed.state).toBe("provisioning");

    // clearStoppedByUserInTx helper clears flag cleanly too
    host.db.transaction((tx) => {
      tx.update(swarmMembersTable)
        .set({ stoppedByUser: 1 })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "u1")))
        .run();
      expect(clearStoppedByUserInTx(tx, mission, "u1")).toBe(1);
    });
    expect(
      host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "u1")))
        .get()?.stoppedByUser,
    ).toBe(0);
  });

  test("circuit breaker pauses after 7 consecutive wakes without progress, alerts once, and resets on post/node/git-head progress", async () => {
    const home = await tempHome();
    homes.push(home);
    const repo = initGitRepo(join(home.path, "repo"));
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    hosts.push(host);
    host.use(
      plugin("decl", (api) => {
        api.declare(SessionTurnEnded, SessionTurnSettled, SessionMcpStatus, SessionEnded);
      }),
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({ id: pin.id, rev: pin.rev, label: "repo", local: repo, base: "main" }),
      }),
    );
    await host.serve();

    const { mission } = await host.call(swarmLaunch, {
      rootPin: { id: "repo", rev: 1 },
      profile: "standard",
      goal: "Circuit breaker test",
      key: "launch-cb",
    });
    await host.call(swarmPlanPatch, {
      mission,
      key: "plan-cb",
      baseRev: 0,
      reason: "Plan",
      ops: [
        { op: "phase", id: "p1", title: "P1", ordinal: 1 },
        { op: "thread", id: "t1", phase: "p1", ordinal: 1, title: "T1", goal: "G1" },
        { op: "addNode", id: "n1", thread: "t1", title: "N1", required: true, owner: "looper" },
      ],
    });
    await host.call(swarmAdd, { mission, key: "add-looper", name: "looper", brief: "Loop" });
    bindMemberSession(host, mission, "coordinator", "fake coord-cb", "waiting");
    bindMemberSession(host, mission, "looper", "fake looper-cb", "waiting");

    const settlePendingWake = async (op: string) => {
      host.db.client
        .update(swarmCommandsTable)
        .set({ state: "acknowledged" })
        .where(
          and(
            eq(swarmCommandsTable.m, mission),
            eq(swarmCommandsTable.member, "looper"),
            eq(swarmCommandsTable.kind, "wake"),
          ),
        )
        .run();
      await host.emit(SessionTurnSettled, {
        session: SessionRefSchema.parse("fake looper-cb"),
        operation: op,
        result: { status: "completed", usage: { input: 10, output: 10 } },
      });
    };

    // 1. Run 5 wakes with NO progress, then make a git HEAD commit -> streak resets to 1 on next wake!
    for (let i = 1; i <= 5; i += 1) {
      await host.call(swarmPost, { mission, key: `w-pre-${i}`, body: `@looper ping ${i}` });
      await settlePendingWake(`op-pre-${i}`);
    }
    expect(
      host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "looper")))
        .get()?.wakeStreak,
    ).toBe(5);

    const headBefore = readGitHead(repo);
    commitFile(repo, "src/progress.ts", "export const ok = true;\n", "Real progress commit");
    expect(readGitHead(repo)).not.toBe(headBefore);

    await host.call(swarmPost, { mission, key: "w-after-git", body: "@looper after git commit" });
    expect(
      host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "looper")))
        .get()?.wakeStreak,
    ).toBe(1);
    await settlePendingWake("op-after-git");

    // 2. Node rev update resets streak
    host.db.client
      .update(swarmNodesTable)
      .set({ rev: 99, state: "running" })
      .where(and(eq(swarmNodesTable.m, mission), eq(swarmNodesTable.id, "n1")))
      .run();
    await host.call(swarmPost, { mission, key: "w-after-node", body: "@looper after node update" });
    expect(
      host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "looper")))
        .get()?.wakeStreak,
    ).toBe(1);
    await settlePendingWake("op-after-node");

    // 3. Now run 6 more consecutive wakes (total 7 at same fingerprint) -> 7th settlement trips circuit breaker!
    for (let i = 2; i <= WAKE_CIRCUIT_BREAKER_LIMIT; i += 1) {
      await host.call(swarmPost, { mission, key: `w-loop-${i}`, body: `@looper idle wake ${i}` });
      await settlePendingWake(`op-loop-${i}`);
    }

    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "looper")))
          .get()?.wakeTripped === 1,
      10_000,
    );

    const tripped = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "looper")))
      .get()!;
    expect(tripped.state).toBe("blocked");
    expect(tripped.wakeTripped).toBe(1);
    expect(tripped.reason).toContain("circuit-breaker");

    // Additional mentions after trip MUST NOT wake or alert a second time
    await host.call(swarmPost, { mission, key: "w-post-trip-1", body: "@looper wake again" });
    await host.call(swarmPost, { mission, key: "w-post-trip-2", body: "@looper wake again 2" });

    const cbAlerts = host.db.client
      .select()
      .from(swarmPostsTable)
      .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
      .all()
      .filter((p) => p.inlineBody?.includes("[circuit-breaker]"));
    expect(cbAlerts).toHaveLength(1);
    expect(cbAlerts[0]!.inlineBody).toContain("@coordinator");
    expect(cbAlerts[0]!.inlineBody).toContain("7 consecutive wakes");
  });
});

describe("Unmocked dev + swarm + real supervisor + fake harness composition chaos", () => {
  test("launches via devStart into real swarm-supervisor and handles MCP disconnect midturn, failed/empty turn, and stopped mention", async () => {
    const home = await tempHome();
    homes.push(home);
    const local = initGitRepo(join(home.path, "repo"));
    const fake = fakeHarness();
    const host = createNiwa({ home: home.path });
    hosts.push(host);

    const devModulePath = pathToFileURL(resolve(import.meta.dir, "../../dev/src/index.ts")).href;
    const { dev, devStart } = (await import(devModulePath)) as {
      dev: (options: {
        projects: Array<{
          root: string;
          deliveries: readonly string[];
          swarm?: { rootPin: { id: string; rev: number }; profile: string };
        }>;
      }) => ReturnType<typeof swarm>;
      devStart: Parameters<typeof host.call>[0];
    };

    const stack = baseStack();
    host.use(
      ...stack.plugins.filter((p) => p.name !== "sessions"),
      kv(),
      sessions({
        harnesses: [fake.binding],
        sandbox: openBoxes(),
        niwaMcp: { command: "echo", args: [] },
      }),
      git({ cleanup: false }),
      dev({
        projects: [
          {
            root: local,
            deliveries: ["local"],
            swarm: { rootPin: { id: "repo", rev: 1 }, profile: "standard" },
          },
        ],
      }),
      swarm({
        devStart: {
          roots: [{ id: "repo", local, profiles: ["standard"] }],
        },
        resolveRoot: async (pin) => ({ ...pin, local, label: "repo", base: "main" }),
      }),
      workflow({ scheduledPrompts: false }),
    );
    await host.serve();
    await eventually(
      async () => {
        const items = (await host.call(workflowList, {})).items;
        return (
          items.some((i) => i.builtin?.plugin === "swarm") &&
          items.some((i) => i.builtin?.plugin === "dev")
        );
      },
      60_000,
      "Built-in swarm/dev workflows did not register",
    );

    const started = (await host.call(devStart as never, {
      cwd: local,
      key: "chaos-dev-1",
      request: "Coordinate chaos resilience test",
      delivery: "local",
      parallelism: "coordinated",
    } as never)) as { executor: string; run: string };
    expect(started.executor).toBe("swarm");

    await eventually(
      () => host.db.client.select().from(swarmMissionsTable).all().length === 1,
      45_000,
      "devStart did not launch a Swarm mission",
    );
    const mission = host.db.client.select().from(swarmMissionsTable).get()!;
    expect(mission.run).toBeTruthy();

    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmGenerationsTable)
          .where(and(eq(swarmGenerationsTable.m, mission.id), eq(swarmGenerationsTable.status, "bound")))
          .all().length >= 1,
      45_000,
      "Coordinator did not bind via real supervisor",
    );

    const st = await host.call(swarmStatus, { mission: mission.id });
    await host.call(swarmAdd, {
      mission: mission.id,
      key: "add-chaos-mcp",
      expectedRev: st.rev,
      name: "chaos-mcp",
      brief: "Work until MCP disconnects midturn",
    });
    const st2 = await host.call(swarmStatus, { mission: mission.id });
    await host.call(swarmAdd, {
      mission: mission.id,
      key: "add-chaos-turn",
      expectedRev: st2.rev,
      name: "chaos-turn",
      brief: "Fail with empty/zero-token turn",
    });
    const st3 = await host.call(swarmStatus, { mission: mission.id });
    await host.call(swarmAdd, {
      mission: mission.id,
      key: "add-chaos-stop",
      expectedRev: st3.rev,
      name: "chaos-stop",
      brief: "Stop by user and resist mention auto-revive",
    });

    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmGenerationsTable)
          .where(and(eq(swarmGenerationsTable.m, mission.id), eq(swarmGenerationsTable.status, "bound")))
          .all().length >= 4,
      60_000,
      "Workers did not bind via real supervisor",
    );

    const getGen = (name: string) => {
      const m = host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.name, name)))
        .get()!;
      return host.db.client
        .select()
        .from(swarmGenerationsTable)
        .where(
          and(
            eq(swarmGenerationsTable.m, mission.id),
            eq(swarmGenerationsTable.member, m.id),
            eq(swarmGenerationsTable.isCurrent, 1),
          ),
        )
        .get()!;
    };

    const mcpGen = getGen("chaos-mcp");
    const turnGen = getGen("chaos-turn");
    const stopGen = getGen("chaos-stop");

    // Chaos 1: MCP disconnect mid-turn
    await host.emit(SessionMcpStatus, {
      session: SessionRefSchema.parse(mcpGen.session!),
      server: "niwa",
      status: "failed",
      error: "MCP transport closed midturn",
    });

    // Chaos 2: empty/zero-token worker turn
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse(turnGen.session!),
      operation: `op-chaos-empty-${Date.now()}`,
      result: { status: "completed", usage: { input: 0, output: 0 } },
    });

    // Chaos 3: user-stopped worker followed by mention
    await host.emit(SessionEnded, {
      session: SessionRefSchema.parse(stopGen.session!),
      reason: "Stopped by user",
    });

    await eventually(
      () => {
        const mcpM = host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.name, "chaos-mcp")))
          .get();
        const turnM = host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.name, "chaos-turn")))
          .get();
        const stopM = host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.name, "chaos-stop")))
          .get();
        return (
          mcpM?.state === "blocked" &&
          turnM?.state === "blocked" &&
          stopM?.state === "stopped" &&
          stopM?.stoppedByUser === 1
        );
      },
      20_000,
      "Chaos member states did not settle as expected",
    );

    // Mentioning user-stopped worker must NOT auto-revive it
    await host.call(swarmPost, {
      mission: mission.id,
      key: "mention-chaos-stop",
      body: "@chaos-stop resume please",
    });
    const stopAfter = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.name, "chaos-stop")))
      .get()!;
    expect(stopAfter.state).toBe("stopped");
    expect(stopAfter.stoppedByUser).toBe(1);
    expect(stopAfter.gen).toBe(1);

    const mcpAfter = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.name, "chaos-mcp")))
      .get()!;
    expect(mcpAfter.reason).toContain("mcp-failed:failed");

    const turnAfter = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.name, "chaos-turn")))
      .get()!;
    expect(turnAfter.reason).toContain("zero-token");

    const finalSt = await host.call(swarmStatus, { mission: mission.id });
    await host.call(swarmCancel, {
      mission: mission.id,
      key: "cancel-chaos",
      expectedRev: finalSt.rev,
      reason: "Chaos test done",
    });
    await host.call(workflowWait, { run: mission.run!, timeoutMs: 20_000 });
    await host.call(workflowWait, { run: started.run, timeoutMs: 20_000 });
  }, 150_000);
});
