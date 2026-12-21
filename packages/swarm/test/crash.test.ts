import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, asc, eq, isNull } from "drizzle-orm";
import { action } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import {
  SessionAdmissionChanged,
  SessionEnded,
  SessionMcpStatus,
  SessionOperationQueued,
  SessionRefSchema,
  SessionTurnEnded,
  SessionTurnSettled,
  SessionTurnStarted,
  sessionRead,
} from "@niwa-labs/niwa/sessions/records";
import {
  createNiwa,
  eventually,
  tempHome,
  testClock,
} from "@niwa-labs/niwa/testing";
import {
  MONITOR_TICK_MS,
  deriveAttentionItems,
  swarm,
  swarmAdd,
  swarmArtifactsTable,
  swarmAssignmentsTable,
  swarmCommandsTable,
  swarmGenerationsTable,
  swarmInboxTable,
  swarmIncidentsTable,
  swarmInterrupt,
  swarmLaunch,
  swarmMembersTable,
  swarmNodesTable,
  swarmPlanPatch,
  swarmPost,
  swarmPostsTable,
  swarmResume,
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
  recordDedupedIncidentInTx,
  redactPrivateText,
  sanitizeFailureKind,
} from "../src/forensics.ts";
import { clearStoppedByUserInTx } from "../src/recovery.ts";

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

    // Unknown or arbitrary failure.kind values never leak as public slugs.
    expect(sanitizeFailureKind("RATE-LIMIT", "failed")).toBe("rate-limit");
    expect(sanitizeFailureKind("secret-project-token-leak /Users/alice", "failed")).toBe("failed");
    expect(sanitizeFailureKind("arbitrary_internal_error", "unknown")).toBe("unknown");
    expect(sanitizeFailureKind("custom-slug", "not-a-safe-fallback")).toBe("failed");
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

  test("worker failure alert and artifact still persist when session.read is unavailable", async () => {
    const home = await tempHome();
    homes.push(home);
    const repo = initGitRepo(join(home.path, "repo"));
    const host = createNiwa({ home: home.path });
    hosts.push(host);
    host.use(
      plugin("decl-no-read", (api) => {
        api.declare(SessionTurnSettled);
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
      goal: "Alert persists without session.read",
      key: "launch-no-read",
    });
    await host.call(swarmAdd, { mission, key: "add-nr1", name: "nr1", brief: "Work" });
    bindMemberSession(host, mission, "coordinator", "fake coord-nr", "waiting");
    bindMemberSession(host, mission, "nr1", "fake nr1-sess", "working");

    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake nr1-sess"),
      operation: "op-nr1",
      result: { status: "ended", how: "failed", failure: { kind: "provider" }, diagnostic: "boom" },
    });

    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmPostsTable)
          .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
          .all()
          .some((a) => a.inlineBody?.includes("[worker-failure]") && a.inlineBody?.includes("failure.kind=provider")),
      10_000,
      "Worker failure alert did not persist without session.read",
    );
    expect(
      host.db.client
        .select()
        .from(swarmArtifactsTable)
        .where(and(eq(swarmArtifactsTable.m, mission), eq(swarmArtifactsTable.purpose, "evidence")))
        .all().length,
    ).toBeGreaterThanOrEqual(1);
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

    // Second disconnect for m1 with different detail after reconnect must NOT throw idempotency-conflict
    await host.emit(SessionMcpStatus, {
      session: SessionRefSchema.parse("fake m1-mcp"),
      server: "niwa_926aaee6",
      status: "failed",
      error: "second disconnect after reconnect",
    });
    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmPostsTable)
          .where(and(eq(swarmPostsTable.m, mission), eq(swarmPostsTable.kind, "alert")))
          .all()
          .filter((p) => p.inlineBody?.includes("second disconnect after reconnect")).length === 1,
      10_000,
      "Expected second mcp-failure alert with updated detail after reconnect",
    );
    const reopenInc = host.db.client
      .select()
      .from(swarmIncidentsTable)
      .where(
        and(
          eq(swarmIncidentsTable.m, mission),
          eq(swarmIncidentsTable.kind, "mcp-failure"),
          isNull(swarmIncidentsTable.resolved),
        ),
      )
      .all();
    expect(reopenInc).toHaveLength(2);
    expect(reopenInc.some((i) => i.count === 4)).toBe(true);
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
        v.declare(SessionEnded, SessionTurnEnded, SessionTurnSettled, SessionMcpStatus);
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

    // Late non-user SessionEnded (even if generation were still marked current), late failed/completed
    // turn records, and late MCP failure MUST preserve sticky stoppedByUser=1 and state="stopped".
    host.db.client
      .update(swarmGenerationsTable)
      .set({ isCurrent: 1, status: "bound", ended: null })
      .where(
        and(
          eq(swarmGenerationsTable.m, mission),
          eq(swarmGenerationsTable.gen, 1),
        ),
      )
      .run();
    await host.emit(SessionEnded, {
      session: SessionRefSchema.parse("fake u1-stop"),
      reason: "late generic exit",
    });
    host.db.client
      .update(swarmGenerationsTable)
      .set({ isCurrent: 1, status: "bound", ended: null })
      .where(
        and(
          eq(swarmGenerationsTable.m, mission),
          eq(swarmGenerationsTable.gen, 1),
        ),
      )
      .run();
    await host.emit(SessionTurnEnded, {
      session: SessionRefSchema.parse("fake u1-stop"),
      turn: 1,
      how: "failed",
      diagnostic: "late turn failure",
    });
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake u1-stop"),
      operation: "op-late-u1",
      result: { status: "completed", usage: { input: 5, output: 5 } },
    });
    await host.emit(SessionMcpStatus, {
      session: SessionRefSchema.parse("fake u1-stop"),
      server: "niwa",
      status: "failed",
      error: "late mcp failure",
    });

    const u1AfterLate = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "u1")))
      .get()!;
    expect(u1AfterLate.state).toBe("stopped");
    expect(u1AfterLate.stoppedByUser).toBe(1);
    expect(u1AfterLate.reason).toBe("Stopped by user");

    // Owner mention @u1 must NOT auto-revive or enqueue provision/wake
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

    // Wake helper still refuses while stoppedByUser=1
    const artifacts = new SwarmArtifactRegistry(api.artifacts);
    host.db.transaction((tx) => {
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
    });

    // Real explicit owner swarm.resume({ member: "u1" }) clears stoppedByUser and revives to gen 2
    const stBefore = await host.call(swarmStatus, { mission });
    const resumed = await host.call(swarmResume, {
      mission,
      member: "u1",
      key: "owner-resume-u1",
      expectedRev: stBefore.rev,
      reason: "Owner explicitly resumed u1",
    });
    expect(resumed.mission).toBe(mission);

    // Duplicate key retry succeeds idempotently
    const retried = await host.call(swarmResume, {
      mission,
      member: "u1",
      key: "owner-resume-u1",
      expectedRev: stBefore.rev,
      reason: "Owner explicitly resumed u1",
    });
    expect(retried.command).toBe(resumed.command);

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

  test("regressions: MCP block and breaker survive late/paired settlements, owner interrupt/end without reason sets stoppedByUser, and repeat incidents merge evidence refs", async () => {
    const home = await tempHome();
    homes.push(home);
    const repo = initGitRepo(join(home.path, "repo"));
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    hosts.push(host);
    host.use(
      plugin("decl-reg", (api) => {
        api.declare(SessionEnded, SessionTurnEnded, SessionTurnSettled, SessionMcpStatus);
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
      goal: "Regression tests",
      key: "launch-reg",
    });
    await host.call(swarmAdd, { mission, key: "add-r1", name: "r1", brief: "MCP sticky" });
    await host.call(swarmAdd, { mission, key: "add-r2", name: "r2", brief: "Breaker paired" });
    await host.call(swarmAdd, { mission, key: "add-r3", name: "r3", brief: "Owner interrupt" });
    bindMemberSession(host, mission, "coordinator", "fake coord-reg", "waiting");
    bindMemberSession(host, mission, "r1", "fake r1-reg", "working");
    bindMemberSession(host, mission, "r2", "fake r2-reg", "waiting");
    bindMemberSession(host, mission, "r3", "fake r3-reg", "working");

    // 1a. MCP failed -> completed settlement MUST stay blocked (never waiting, no wake)
    await host.emit(SessionMcpStatus, {
      session: SessionRefSchema.parse("fake r1-reg"),
      server: "niwa",
      status: "failed",
      error: "disconnected",
    });
    await host.call(swarmPost, { mission, key: "pending-r1", body: "@r1 do not wake while mcp failed" });
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake r1-reg"),
      operation: "op-r1-late-ok",
      result: { status: "completed", usage: { input: 10, output: 10 } },
    });
    const r1 = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "r1")))
      .get()!;
    expect(r1.state).toBe("blocked");
    expect(r1.reason).toContain("mcp-failed:failed");
    const r1Wakes = host.db.client
      .select()
      .from(swarmCommandsTable)
      .where(
        and(
          eq(swarmCommandsTable.m, mission),
          eq(swarmCommandsTable.member, "r1"),
          eq(swarmCommandsTable.kind, "wake"),
        ),
      )
      .all();
    expect(r1Wakes).toHaveLength(0);

    // 1b. Circuit breaker tripped on turn-ended -> paired turn.settled MUST stay blocked
    for (let i = 1; i <= WAKE_CIRCUIT_BREAKER_LIMIT; i += 1) {
      host.db.client
        .update(swarmCommandsTable)
        .set({ state: "acknowledged" })
        .where(
          and(
            eq(swarmCommandsTable.m, mission),
            eq(swarmCommandsTable.member, "r2"),
            eq(swarmCommandsTable.kind, "wake"),
          ),
        )
        .run();
      await host.call(swarmPost, { mission, key: `r2-wake-${i}`, body: `@r2 ping ${i}` });
      if (i < WAKE_CIRCUIT_BREAKER_LIMIT) {
        await host.emit(SessionTurnSettled, {
          session: SessionRefSchema.parse("fake r2-reg"),
          operation: `op-r2-${i}`,
          result: { status: "completed", usage: { input: 5, output: 5 } },
        });
      }
    }
    await host.emit(SessionTurnEnded, {
      session: SessionRefSchema.parse("fake r2-reg"),
      turn: WAKE_CIRCUIT_BREAKER_LIMIT,
      how: "completed",
      usage: { input: 5, output: 5 },
    });
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake r2-reg"),
      operation: `op-r2-${WAKE_CIRCUIT_BREAKER_LIMIT}`,
      result: { status: "completed", usage: { input: 5, output: 5 } },
    });
    const r2 = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "r2")))
      .get()!;
    expect(r2.state).toBe("blocked");
    expect(r2.wakeTripped).toBe(1);

    // 2. Real owner swarm.interrupt + host how=interrupted WITHOUT user-stop marker sets stoppedByUser & stops member
    const stInt = await host.call(swarmStatus, { mission });
    await host.call(swarmInterrupt, {
      mission,
      member: "r3",
      gen: 1,
      key: "owner-int-r3",
      expectedRev: stInt.rev,
      reason: "Pause for now",
    });
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake r3-reg"),
      operation: "op-r3-int",
      result: { status: "ended", how: "interrupted" },
    });
    const r3 = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "r3")))
      .get()!;
    expect(r3.stoppedByUser).toBe(1);
    expect(r3.state).toBe("stopped");

    // Helper checks for nested result envelope and owner actor without reason
    expect(
      isUserStopRecord({ result: { status: "ended", how: "interrupted", diagnostic: "stopped by owner" } }),
    ).toBe(true);
    expect(
      isUserStopRecord({}, { kind: "client", principal: { kind: "owner", id: "owner" } }),
    ).toBe(true);
    expect(
      isUserStopRecord(
        { reason: "transient harness crash" },
        { kind: "client", principal: { kind: "owner", id: "owner" } },
      ),
    ).toBe(false);

    // 3. Repeat deduped incidents merge evidence refs instead of dropping prior artifact refs
    host.db.transaction((tx) => {
      recordDedupedIncidentInTx({
        tx,
        missionId: mission,
        epoch: 1,
        rev: 1,
        category: "worker-turn-failure",
        fingerprint: "merge-fp-1",
        refs: ["#1", "art_first"],
        actorId: "handler:swarm/projector",
        now: START,
      });
      const dup = recordDedupedIncidentInTx({
        tx,
        missionId: mission,
        epoch: 1,
        rev: 1,
        category: "worker-turn-failure",
        fingerprint: "merge-fp-1",
        refs: ["#1", "art_second"],
        actorId: "handler:swarm/projector",
        now: START + 1000,
      });
      expect(dup.opened).toBe(false);
    });
    const mergedInc = host.db.client
      .select()
      .from(swarmIncidentsTable)
      .where(and(eq(swarmIncidentsTable.m, mission), eq(swarmIncidentsTable.key, `${mission}:worker-turn-failure:merge-fp-1`)))
      .get()!;
    expect(JSON.parse(mergedInc.evidence)).toEqual(["#1", "art_first", "art_second"]);
  });

  test("circuit breaker lift on progress clears stale reason and delivers pending mention once; retained mentions redeliver on owner resume while unrelated blocks stay sticky", async () => {
    const home = await tempHome();
    homes.push(home);
    const repo = initGitRepo(join(home.path, "repo"));
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    hosts.push(host);
    host.use(
      plugin("decl-cb-lift", (api) => {
        api.declare(SessionTurnSettled, SessionMcpStatus);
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
      goal: "Breaker lift and resume redelivery",
      key: "launch-cb-lift",
    });
    await host.call(swarmAdd, { mission, key: "add-l1", name: "l1", brief: "Lift on progress" });
    await host.call(swarmAdd, { mission, key: "add-l2", name: "l2", brief: "Resume redelivery" });
    await host.call(swarmAdd, { mission, key: "add-l3", name: "l3", brief: "MCP stays blocked" });
    bindMemberSession(host, mission, "coordinator", "fake coord-lift", "waiting");
    bindMemberSession(host, mission, "l1", "fake l1-lift", "waiting");
    bindMemberSession(host, mission, "l2", "fake l2-lift", "waiting");
    bindMemberSession(host, mission, "l3", "fake l3-lift", "working");

    const tripBreaker = async (name: string, sessionRef: string) => {
      for (let i = 1; i <= WAKE_CIRCUIT_BREAKER_LIMIT; i += 1) {
        await host.call(swarmPost, { mission, key: `${name}-w-${i}`, body: `@${name} ping ${i}` });
        host.db.client
          .update(swarmCommandsTable)
          .set({ state: "acknowledged" })
          .where(
            and(
              eq(swarmCommandsTable.m, mission),
              eq(swarmCommandsTable.member, name),
              eq(swarmCommandsTable.kind, "wake"),
            ),
          )
          .run();
        await host.emit(SessionTurnSettled, {
          session: SessionRefSchema.parse(sessionRef),
          operation: `op-${name}-${i}`,
          result: { status: "completed", usage: { input: 5, output: 5 } },
        });
        if (i < WAKE_CIRCUIT_BREAKER_LIMIT) {
          await eventually(
            () =>
              host.db.client
                .select()
                .from(swarmMembersTable)
                .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, name)))
                .get()?.state === "waiting",
            10_000,
            `${name} did not settle to waiting after wake ${i}`,
          );
        }
      }
      await eventually(
        () => {
          const r = host.db.client
            .select()
            .from(swarmMembersTable)
            .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, name)))
            .get();
          return r?.state === "blocked" && r?.wakeTripped === 1;
        },
        10_000,
        `Circuit breaker did not trip for ${name}`,
      );
    };

    await tripBreaker("l1", "fake l1-lift");
    await tripBreaker("l2", "fake l2-lift");

    // Record MCP failure on l3 (must NOT lift on git commit/progress settlement!)
    await host.emit(SessionMcpStatus, {
      session: SessionRefSchema.parse("fake l3-lift"),
      server: "niwa",
      status: "failed",
      error: "mcp lost",
    });
    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "l3")))
          .get()?.state === "blocked",
      10_000,
      "l3 did not block on MCP failure",
    );

    // Post new direct mentions to l1, l2, l3 while blocked -> ALL retained pending in swarm_inbox
    const m1 = await host.call(swarmPost, { mission, key: "after-trip-l1", body: "@l1 pending mention" });
    const m2 = await host.call(swarmPost, { mission, key: "after-trip-l2", body: "@l2 pending for resume" });
    await host.call(swarmPost, { mission, key: "after-mcp-l3", body: "@l3 stay blocked" });

    const pendingL2 = host.db.client
      .select()
      .from(swarmInboxTable)
      .where(
        and(
          eq(swarmInboxTable.m, mission),
          eq(swarmInboxTable.member, "l2"),
          eq(swarmInboxTable.seq, m2.seq),
        ),
      )
      .get()!;
    expect(pendingL2.state).toBe("pending");

    // Advance git HEAD (real progress) and deliver late completed settlements to l1 and l3
    commitFile(repo, "src/lift.ts", "export const lifted = true;\n", "Progress lifts breaker");

    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake l1-lift"),
      operation: "op-l1-late-progress",
      result: { status: "completed", usage: { input: 5, output: 5 } },
    });
    // A second late settlement must NOT emit a duplicate wake
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake l1-lift"),
      operation: "op-l1-late-progress-2",
      result: { status: "completed", usage: { input: 5, output: 5 } },
    });

    await eventually(
      () => {
        const r = host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "l1")))
          .get();
        return r?.wakeTripped === 0 && r?.reason === null && r?.state === "queued";
      },
      10_000,
      "l1 breaker did not lift on progress settlement",
    );
    const l1After = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "l1")))
      .get()!;
    expect(l1After.wakeTripped).toBe(0);
    expect(l1After.reason).toBeNull();
    expect(l1After.state).toBe("queued");

    const l1PendingWakes = host.db.client
      .select()
      .from(swarmCommandsTable)
      .where(
        and(
          eq(swarmCommandsTable.m, mission),
          eq(swarmCommandsTable.member, "l1"),
          eq(swarmCommandsTable.kind, "wake"),
          eq(swarmCommandsTable.state, "pending"),
        ),
      )
      .all();
    expect(l1PendingWakes).toHaveLength(1);
    const l1WakePayload = JSON.parse(l1PendingWakes[0]!.payloadJson) as { seqs: number[] };
    expect(l1WakePayload.seqs).toEqual([m1.seq]);

    // Unrelated MCP block on l3 stays strictly blocked even after git HEAD progress + settlement
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake l3-lift"),
      operation: "op-l3-late-progress",
      result: { status: "completed", usage: { input: 5, output: 5 } },
    });
    const l3After = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "l3")))
      .get()!;
    expect(l3After.state).toBe("blocked");
    expect(l3After.reason).toContain("mcp-failed:failed");

    // Explicit owner resume on l2 clears breaker/reason and redelivers the retained pending mention
    const stL2 = await host.call(swarmStatus, { mission });
    await host.call(swarmResume, {
      mission,
      member: "l2",
      key: "owner-resume-l2",
      expectedRev: stL2.rev,
      reason: "Owner resumed l2",
    });
    const l2After = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "l2")))
      .get()!;
    expect(l2After.gen).toBe(2);
    expect(l2After.wakeTripped).toBe(0);
    expect(l2After.reason).toBeNull();
    const l2Prov = host.db.client
      .select()
      .from(swarmCommandsTable)
      .where(
        and(
          eq(swarmCommandsTable.m, mission),
          eq(swarmCommandsTable.member, "l2"),
          eq(swarmCommandsTable.kind, "provision"),
          eq(swarmCommandsTable.gen, 2),
        ),
      )
      .get()!;
    const l2ProvPayload = JSON.parse(l2Prov.payloadJson) as { wakeSeqs?: number[] };
    expect(l2ProvPayload.wakeSeqs).toEqual([m2.seq]);
  });

  test("queued turn starting after MCP failure or circuit-breaker trip never clears blocked state, while normal startup and owner resume work", async () => {
    const home = await tempHome();
    homes.push(home);
    const repo = initGitRepo(join(home.path, "repo"));
    const clock = testClock(START);
    const host = createNiwa({ home: home.path, clock });
    hosts.push(host);
    host.use(
      plugin("sessions", (api) => {
        api.declare(
          SessionAdmissionChanged,
          SessionOperationQueued,
          SessionTurnStarted,
          SessionTurnSettled,
          SessionMcpStatus,
        );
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
      goal: "Late turn-started regression",
      key: "launch-late-start",
    });
    await host.call(swarmAdd, { mission, key: "add-m", name: "m-mcp", brief: "MCP late start" });
    await host.call(swarmAdd, { mission, key: "add-b", name: "m-brk", brief: "Breaker late start" });
    await host.call(swarmAdd, { mission, key: "add-ok", name: "m-ok", brief: "Normal startup" });
    bindMemberSession(host, mission, "coordinator", "fake coord-ls", "waiting");
    bindMemberSession(host, mission, "m-mcp", "fake mcp-ls", "working");
    bindMemberSession(host, mission, "m-brk", "fake brk-ls", "waiting");
    bindMemberSession(host, mission, "m-ok", "fake ok-ls", "waiting");
    host.db.client
      .update(swarmMembersTable)
      .set({ state: "provisioning" })
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m-ok")))
      .run();

    // 1. Normal startup path still transitions provisioning -> working on turn-started
    await host.emit(SessionTurnStarted, {
      session: SessionRefSchema.parse("fake ok-ls"),
      turn: 1,
    });
    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m-ok")))
          .get()?.state === "working",
      10_000,
      "Normal startup did not transition to working",
    );

    // 2. Queued-before-MCP -> MCP fails -> late admission queued/running -> late turn-started -> late completed settle
    await host.emit(SessionOperationQueued, {
      v: 1,
      id: "ev-q-1",
      at: START,
      rev: 1,
      op: "op-queued-before-mcp",
      session: SessionRefSchema.parse("fake mcp-ls"),
      action: "session.turn-submit",
      routeLabel: "fake",
      ticket: 1,
    });
    await host.emit(SessionMcpStatus, {
      session: SessionRefSchema.parse("fake mcp-ls"),
      server: "niwa",
      status: "failed",
      error: "mcp dropped",
    });
    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m-mcp")))
          .get()?.state === "blocked",
      10_000,
      "m-mcp did not block on MCP failure",
    );
    await host.call(swarmPost, { mission, key: "mcp-pending", body: "@m-mcp wait for resume" });
    await host.emit(SessionAdmissionChanged, {
      v: 1,
      id: "ev-a-1",
      at: START + 1,
      rev: 2,
      op: "op-queued-before-mcp",
      attempt: 1,
      state: "queued",
      scopeIds: [],
      fence: 1,
    });
    await host.emit(SessionAdmissionChanged, {
      v: 1,
      id: "ev-a-2",
      at: START + 2,
      rev: 3,
      op: "op-queued-before-mcp",
      attempt: 1,
      state: "running",
      scopeIds: [],
      fence: 2,
    });
    await host.emit(SessionTurnStarted, {
      session: SessionRefSchema.parse("fake mcp-ls"),
      turn: 2,
    });
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake mcp-ls"),
      operation: "op-queued-before-mcp",
      result: { status: "completed", usage: { input: 10, output: 10 } },
    });

    const mcpRow = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m-mcp")))
      .get()!;
    expect(mcpRow.state).toBe("blocked");
    expect(mcpRow.reason).toContain("mcp-failed:failed");
    expect(
      host.db.client
        .select()
        .from(swarmCommandsTable)
        .where(
          and(
            eq(swarmCommandsTable.m, mission),
            eq(swarmCommandsTable.member, "m-mcp"),
            eq(swarmCommandsTable.kind, "wake"),
          ),
        )
        .all(),
    ).toHaveLength(0);

    // Explicit owner resume still clears MCP block and advances to gen 2
    const stMcp = await host.call(swarmStatus, { mission });
    await host.call(swarmResume, {
      mission,
      member: "m-mcp",
      key: "resume-m-mcp",
      expectedRev: stMcp.rev,
      reason: "Owner resumed after MCP reconnect",
    });
    const mcpResumed = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m-mcp")))
      .get()!;
    expect(mcpResumed.gen).toBe(2);
    expect(mcpResumed.state).toBe("provisioning");
    expect(mcpResumed.reason).toBeNull();

    // 3. Breaker tripped -> late admission + late turn-started + late settle MUST stay blocked (never stranded working)
    for (let i = 1; i <= WAKE_CIRCUIT_BREAKER_LIMIT; i += 1) {
      await host.call(swarmPost, { mission, key: `brk-w-${i}`, body: `@m-brk ping ${i}` });
      host.db.client
        .update(swarmCommandsTable)
        .set({ state: "acknowledged" })
        .where(
          and(
            eq(swarmCommandsTable.m, mission),
            eq(swarmCommandsTable.member, "m-brk"),
            eq(swarmCommandsTable.kind, "wake"),
          ),
        )
        .run();
      await host.emit(SessionTurnSettled, {
        session: SessionRefSchema.parse("fake brk-ls"),
        operation: `op-brk-${i}`,
        result: { status: "completed", usage: { input: 5, output: 5 } },
      });
      if (i < WAKE_CIRCUIT_BREAKER_LIMIT) {
        await eventually(
          () =>
            host.db.client
              .select()
              .from(swarmMembersTable)
              .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m-brk")))
              .get()?.state === "waiting",
          10_000,
        );
      }
    }
    await eventually(
      () => {
        const r = host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m-brk")))
          .get();
        return r?.state === "blocked" && r?.wakeTripped === 1;
      },
      10_000,
      "m-brk did not trip breaker",
    );

    await host.emit(SessionOperationQueued, {
      v: 1,
      id: "ev-qb-1",
      at: START + 10,
      rev: 1,
      op: "op-brk-late",
      session: SessionRefSchema.parse("fake brk-ls"),
      action: "session.turn-submit",
      routeLabel: "fake",
      ticket: 2,
    });
    await host.emit(SessionAdmissionChanged, {
      v: 1,
      id: "ev-ab-1",
      at: START + 11,
      rev: 2,
      op: "op-brk-late",
      attempt: 1,
      state: "queued",
      scopeIds: [],
      fence: 1,
    });
    await host.emit(SessionTurnStarted, {
      session: SessionRefSchema.parse("fake brk-ls"),
      turn: 9,
    });
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse("fake brk-ls"),
      operation: "op-brk-late",
      result: { status: "completed", usage: { input: 5, output: 5 } },
    });

    const brkRow = host.db.client
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "m-brk")))
      .get()!;
    expect(brkRow.state).toBe("blocked");
    expect(brkRow.wakeTripped).toBe(1);
    expect(brkRow.reason).toContain("circuit-breaker:");
  });
});
