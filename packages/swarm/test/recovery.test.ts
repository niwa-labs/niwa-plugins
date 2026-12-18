import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import {
  SessionRefSchema,
  SessionTurnSettled,
  sessionEnd,
} from "@niwa-labs/niwa/sessions/records";
import { workflowList, workflowWait } from "@niwa-labs/niwa/workflow/records";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import {
  baseStack,
  createNiwa,
  eventually,
  fakeHarness,
  git,
  openBoxes,
  sessions,
  tempHome,
  workflow,
} from "@niwa-labs/niwa/testing";
import {
  runMissionCleanup,
  swarm,
  swarmAdd,
  swarmCancel,
  swarmClaimsTable,
  swarmCommandsTable,
  swarmDrain,
  swarmGenerationsTable,
  swarmLaunch,
  swarmMembersTable,
  swarmMissionsTable,
  swarmPlanPatch,
  swarmPost,
  swarmResume,
  swarmRunsTable,
  swarmStatus,
  swarmWorkspacesTable,
} from "../src/index.ts";
import { SwarmArtifactRegistry as ArtifactRegistryClass } from "../src/artifacts.ts";

const homes: Awaited<ReturnType<typeof tempHome>>[] = [];
const hosts: ReturnType<typeof createNiwa>[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const home of homes.splice(0)) await home.cleanup();
}, 30_000);

function initGitRepo(dir: string): void {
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
}

async function createAutonomousFixture(opts?: {
  catalog?: Array<{
    harness: string;
    model: string;
    displayName: string;
    efforts: string[];
    supportsMcp: boolean;
    supportsResume: boolean;
    supportsLiveSteer: boolean;
    recommendedRoles: Array<"coordinator" | "worker" | "verifier">;
  }>;
}) {
  const home = await tempHome();
  homes.push(home);
  const local = join(home.path, "repo");
  initGitRepo(local);

  const fake = fakeHarness();
  const host = createNiwa({ home: home.path });
  hosts.push(host);
  let api!: PluginApi;

  const stack = baseStack();
  host.use(
    ...stack.plugins.filter((p) => p.name !== "sessions"),
    sessions({
      harnesses: [fake.binding],
      sandbox: openBoxes(),
      niwaMcp: { command: "echo", args: [] },
    }),
    git({ cleanup: false }),
    swarm({
      ...(opts?.catalog ? { catalog: opts.catalog } : {}),
      resolveRoot: async (pin) => ({ ...pin, local, label: "repo", base: "main" }),
    }),
    workflow({ scheduledPrompts: false }),
    plugin("probe", (value) => {
      api = value;
    }),
  );

  await host.serve();
  await eventually(
    async () => (await host.call(workflowList, {})).items.some((i) => i.builtin?.plugin === "swarm"),
    60_000,
    "Swarm supervisor was not registered",
  );

  return { home, local, fake, host, api };
}

async function failMissionForTest(params: {
  host: ReturnType<typeof createNiwa>;
  api: PluginApi;
  artifacts: ArtifactRegistryClass;
  missionId: string;
  reason: string;
}) {
  const pending: Array<{ type: Parameters<typeof params.host.emit>[0]; data: unknown }> = [];
  const wrappedDb = {
    ...params.api.db,
    client: params.api.db.client,
    transaction<T>(fn: (tx: Parameters<Parameters<PluginApi["db"]["transaction"]>[0]>[0]) => T): T {
      return params.api.db.transaction((tx) => {
        const wrappedTx = Object.assign(Object.create(Object.getPrototypeOf(tx)), tx, {
          select: tx.select.bind(tx),
          insert: tx.insert.bind(tx),
          update: tx.update.bind(tx),
          delete: tx.delete.bind(tx),
          emit(type: Parameters<typeof params.host.emit>[0], data: unknown) {
            pending.push({ type, data });
            return {
              id: `test-emitted-${pending.length}`,
              seq: pending.length,
              type: type.name,
              data,
              at: Date.now(),
              actor: { kind: "host", id: "host" },
            };
          },
        });
        return fn(wrappedTx) as never;
      });
    },
  };
  const cleanupApi: PluginApi = { ...params.api, db: wrappedDb };
  const result = await runMissionCleanup({
    api: cleanupApi,
    artifacts: params.artifacts,
    missionId: params.missionId,
    targetOutcome: "failed",
    reason: params.reason,
    actorId: "handler:swarm/cleanup",
    now: () => Date.now(),
  });
  for (const item of pending) {
    await params.host.emit(item.type, item.data as never);
  }
  return result;
}

describe("Swarm failed-mission recovery and coordinator resilience", () => {
  test("swarm.resume revives a failed mission across epochs, reactivates retained worktrees, and revives stopped workers on mention", async () => {
    const { fake, host, api } = await createAutonomousFixture();
    const sentMessages: Array<{ id: string; message: string }> = [];
    const origSend = fake.control.send.bind(fake.control);
    fake.control.send = async (id, message) => {
      sentMessages.push({ id: id.native, message });
      return origSend(id, message);
    };

    const launched = await host.call(swarmLaunch, {
      rootPin: { id: "repo", rev: 1 },
      profile: "isolated-branches",
      goal: "Build isolated feature and verify results.",
      key: "launch-recover-1",
      autoStartCoordinator: true,
    });
    if (!("run" in launched)) throw new Error("Expected autonomous supervisor run");
    const missionId = launched.mission;
    const firstRun = launched.run;

    // Wait for coordinator gen 1 to provision and bind
    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmGenerationsTable)
          .where(and(eq(swarmGenerationsTable.m, missionId), eq(swarmGenerationsTable.status, "bound")))
          .all().length >= 1,
      45_000,
      "Coordinator did not bind",
    );

    // Add a plan node and a branch worker with ownedPaths
    await host.call(swarmPlanPatch, {
      mission: missionId,
      key: "plan-1",
      baseRev: 0,
      reason: "Initial plan",
      ops: [
        { op: "phase", id: "p1", title: "Implementation", ordinal: 1 },
        { op: "thread", id: "t1", phase: "p1", ordinal: 1, title: "Core", goal: "Implement core", criteria: ["tests pass"] },
        { op: "addNode", id: "n1", thread: "t1", title: "Build feature", kind: "work", required: true, paths: ["src"] },
      ],
    });

    const stBeforeAdd = await host.call(swarmStatus, { mission: missionId });
    await host.call(swarmAdd, {
      mission: missionId,
      key: "add-builder",
      expectedRev: stBeforeAdd.rev,
      name: "builder",
      brief: "Implement src/app.ts changes in your branch worktree.",
      workspace: "branch",
      ownedPaths: ["src"],
    });

    // Wait for builder to bind and create its managed branch worktree
    await eventually(
      () => {
        const ws = host.db.client
          .select()
          .from(swarmWorkspacesTable)
          .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.mode, "branch")))
          .get();
        return ws?.treeId !== null && ws?.treeId !== undefined;
      },
      45_000,
      "Builder worktree was not created",
    );

    const builderWsBefore = host.db.client
      .select()
      .from(swarmWorkspacesTable)
      .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.mode, "branch")))
      .get()!;
    expect(builderWsBefore.treeId).toBeTruthy();
    expect(existsSync(builderWsBefore.pathRef)).toBe(true);

    // Put an uncommitted file in the builder worktree so cleanup retains it as dirty-retained
    writeFileSync(join(builderWsBefore.pathRef, "src", "wip.ts"), "export const wip = true;\n");

    // Simulate a legacy mission failure cleanup (like an unrecoverable failure before this fix)
    const artifacts = new ArtifactRegistryClass(api.artifacts);
    const cleaned = await failMissionForTest({
      host,
      api,
      artifacts,
      missionId,
      reason: "Coordinator turn failed: not signed in",
    });
    expect(cleaned.finalState).toBe("failed");

    const failedStatus = await host.call(swarmStatus, { mission: missionId });
    expect(failedStatus.state).toBe("failed");
    expect(failedStatus.roster.items.find((m) => m.name === "coordinator")?.state).toBe("stopped");
    expect(failedStatus.roster.items.find((m) => m.name === "builder")?.state).toBe("stopped");
    expect(existsSync(builderWsBefore.pathRef)).toBe(true);
    expect(
      host.db.client
        .select()
        .from(swarmClaimsTable)
        .where(and(eq(swarmClaimsTable.m, missionId), isNull(swarmClaimsTable.released)))
        .all(),
    ).toHaveLength(0);

    // Resume the failed mission!
    const resumed = await host.call(swarmResume, {
      mission: missionId,
      key: "recover-mission-1",
      expectedRev: failedStatus.rev,
      reason: "Re-authenticated coordinator",
    });
    expect(resumed.mission).toBe(missionId);
    expect(resumed.epoch).toBe(2);
    expect(resumed.run).toBeTruthy();
    expect(resumed.run).not.toBe(firstRun);
    expect(resumed.reactivatedWorkspaces).toContain(builderWsBefore.treeId!);

    // Idempotent retry with the exact same key succeeds cleanly even though state is now "running"
    const retried = await host.call(swarmResume, {
      mission: missionId,
      key: "recover-mission-1",
      expectedRev: failedStatus.rev,
      reason: "Re-authenticated coordinator",
    });
    expect(retried.command).toBe(resumed.command);
    expect(retried.epoch).toBe(2);
    expect(retried.run).toBe(resumed.run);

    // Wait for coordinator gen 2 to bind and receive RECOVERY MODE prompt
    await eventually(
      () => {
        const coord = host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "coordinator")))
          .get();
        return coord?.gen === 2 && (coord.state === "working" || coord.state === "waiting");
      },
      45_000,
      "Recovered coordinator gen 2 did not start",
    );

    const coordRecoveryMsg = sentMessages.find((m) => m.message.includes("RECOVERY MODE") && m.message.includes("@coordinator"));
    expect(coordRecoveryMsg?.message).toContain("@builder");
    expect(coordRecoveryMsg?.message).toContain("Re-authenticated coordinator");

    // Ownership claims were re-acquired and retained worktree was reactivated
    const activeClaims = host.db.client
      .select()
      .from(swarmClaimsTable)
      .where(and(eq(swarmClaimsTable.m, missionId), isNull(swarmClaimsTable.released)))
      .all();
    expect(activeClaims.some((c) => c.member === "builder" && c.prefix === "src")).toBe(true);

    const builderWsAfterResume = host.db.client
      .select()
      .from(swarmWorkspacesTable)
      .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, builderWsBefore.id)))
      .get()!;
    expect(builderWsAfterResume.state).toBe("active");

    // Old epoch 1 is strictly fenced out
    await expect(host.call(swarmDrain, { mission: missionId, epoch: 1 })).rejects.toThrow(/Stale epoch/);
    const runs = host.db.client.select().from(swarmRunsTable).where(eq(swarmRunsTable.m, missionId)).all();
    expect(runs.find((r) => r.epoch === 1)?.state).toBe("superseded");
    expect(runs.find((r) => r.epoch === 2)?.run).toBe(resumed.run);

    // Mentioning the stopped worker @builder automatically revives it in its EXACT existing worktree!
    await host.call(swarmPost, {
      mission: missionId,
      key: "wake-builder-after-recovery",
      body: "@builder Continue finishing src/wip.ts in your existing worktree.",
    });

    await eventually(
      () => {
        const builder = host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "builder")))
          .get();
        return builder?.gen === 2 && (builder.state === "working" || builder.state === "waiting");
      },
      45_000,
      "Stopped builder did not revive on @mention",
    );

    const builderWsAfterRevive = host.db.client
      .select()
      .from(swarmWorkspacesTable)
      .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, builderWsBefore.id)))
      .get()!;
    expect(builderWsAfterRevive.treeId).toBe(builderWsBefore.treeId);
    expect(builderWsAfterRevive.pathRef).toBe(builderWsBefore.pathRef);
    expect(existsSync(join(builderWsAfterRevive.pathRef, "src", "wip.ts"))).toBe(true);

    const builderRecoveryMsg = sentMessages.find((m) => m.message.includes("member=@builder") && m.message.includes("RECOVERY MODE"));
    expect(builderRecoveryMsg?.message).toContain("Implement src/app.ts changes");

    // Clean shutdown
    const finalStatus = await host.call(swarmStatus, { mission: missionId });
    await host.call(swarmCancel, {
      mission: missionId,
      key: "cancel-end",
      expectedRev: finalStatus.rev,
      reason: "Test complete",
    });
    await host.call(workflowWait, { run: resumed.run!, timeoutMs: 15_000 });
  }, 150_000);

  test("mid-mission coordinator turn failure pauses instead of failing, preserves workers, and resumes cleanly", async () => {
    const { fake, host } = await createAutonomousFixture();
    let coordSessionId = "";
    const origSend = fake.control.send.bind(fake.control);
    fake.control.send = async (id, message) => {
      if (message.includes("member=@coordinator") && !coordSessionId) {
        coordSessionId = id.native;
      }
      return origSend(id, message);
    };

    const launched = await host.call(swarmLaunch, {
      rootPin: { id: "repo", rev: 1 },
      profile: "standard",
      goal: "Verify coordinator pause resilience.",
      key: "launch-pause-resilience",
      autoStartCoordinator: true,
    });
    if (!("run" in launched)) throw new Error("Expected supervisor run");
    const missionId = launched.mission;

    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "coordinator")))
          .get()?.state === "working",
      45_000,
    );

    const stAdd = await host.call(swarmStatus, { mission: missionId });
    await host.call(swarmAdd, {
      mission: missionId,
      key: "add-alice",
      expectedRev: stAdd.rev,
      name: "alice",
      brief: "Keep working independently.",
    });

    await eventually(
      () =>
        host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "alice")))
          .get()?.state === "working",
      45_000,
    );

    const coordGen1 = host.db.client
      .select()
      .from(swarmGenerationsTable)
      .where(and(eq(swarmGenerationsTable.m, missionId), eq(swarmGenerationsTable.isCurrent, 1)))
      .all()
      .find((g) => g.session !== null && g.member === host.db.client.select().from(swarmMembersTable).where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "coordinator"))).get()!.id)!;

    // Emit a failed coordinator turn (e.g. auth expired: "not signed in")
    await host.emit(SessionTurnSettled, {
      session: SessionRefSchema.parse(coordGen1.session!),
      operation: `op-coord-fail-${Date.now()}`,
      result: { status: "ended", how: "failed", diagnostic: "not signed in" },
    });

    // Mission MUST pause (NOT fail!) and keep worker alice alive!
    await eventually(
      () => host.db.client.select().from(swarmMissionsTable).where(eq(swarmMissionsTable.id, missionId)).get()?.state === "paused",
      15_000,
      "Mission did not auto-pause on coordinator turn failure",
    );

    const pausedStatus = await host.call(swarmStatus, { mission: missionId });
    expect(pausedStatus.state).toBe("paused");
    expect(pausedStatus.roster.items.find((m) => m.name === "coordinator")).toMatchObject({
      state: "blocked",
      reason: "Coordinator turn failed: not signed in",
    });
    expect(pausedStatus.roster.items.find((m) => m.name === "alice")?.state).toBe("working");
    expect((await host.records.read()).filter((e) => e.type === "swarm.closed")).toHaveLength(0);

    // Resume on the SAME supervisor run & epoch -> coordinator cleanly re-provisions as gen 2!
    const resumed = await host.call(swarmResume, {
      mission: missionId,
      key: "resume-after-auth-fix",
      expectedRev: pausedStatus.rev,
      reason: "Signed back in",
    });
    expect(resumed.epoch).toBe(1);
    expect(resumed.run).toBe(launched.run);

    await eventually(
      () => {
        const coord = host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "coordinator")))
          .get();
        return coord?.gen === 2 && (coord.state === "working" || coord.state === "waiting");
      },
      45_000,
      "Coordinator did not revive to gen 2 after auto-pause resume",
    );

    // Unexpected coordinator SessionEnded ALSO pauses instead of failing
    const coordGen2 = host.db.client
      .select()
      .from(swarmGenerationsTable)
      .where(and(eq(swarmGenerationsTable.m, missionId), eq(swarmGenerationsTable.gen, 2), eq(swarmGenerationsTable.isCurrent, 1)))
      .get()!;
    await host.call(sessionEnd, { session: coordGen2.session!, reason: "transient harness crash" });

    await eventually(
      () => host.db.client.select().from(swarmMissionsTable).where(eq(swarmMissionsTable.id, missionId)).get()?.state === "paused",
      15_000,
      "Mission did not auto-pause on coordinator SessionEnded",
    );
    const pausedAfterCrash = await host.call(swarmStatus, { mission: missionId });
    expect(pausedAfterCrash.roster.items.find((m) => m.name === "coordinator")?.state).toBe("stopped");
    expect(pausedAfterCrash.roster.items.find((m) => m.name === "alice")?.state).toBe("working");

    await host.call(swarmResume, {
      mission: missionId,
      key: "resume-after-crash",
      expectedRev: pausedAfterCrash.rev,
      reason: "Restart coordinator",
    });
    await eventually(
      () => {
        const coord = host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "coordinator")))
          .get();
        return coord?.gen === 3 && (coord.state === "working" || coord.state === "waiting");
      },
      45_000,
      "Coordinator did not revive to gen 3 after SessionEnded resume",
    );

    const finalSt = await host.call(swarmStatus, { mission: missionId });
    await host.call(swarmCancel, {
      mission: missionId,
      key: "cancel-pause-test",
      expectedRev: finalSt.rev,
      reason: "Done",
    });
    await host.call(workflowWait, { run: launched.run, timeoutMs: 15_000 });
  }, 150_000);

  test("swarm.resume enforces ownership conflicts on failed inherit missions, allows coordinatorModel swap, and rejects completed/cancelled missions", async () => {
    const home = await tempHome();
    homes.push(home);
    const local = join(home.path, "repo");
    initGitRepo(local);

    const catalog = [
      {
        harness: "default",
        model: "default",
        displayName: "Default",
        efforts: ["medium", "high"],
        supportsMcp: true,
        supportsResume: true,
        supportsLiveSteer: false,
        recommendedRoles: ["coordinator", "worker", "verifier"] as Array<"coordinator" | "worker" | "verifier">,
      },
      {
        harness: "default",
        model: "alt-coord",
        displayName: "Alt Coordinator",
        efforts: ["high"],
        supportsMcp: true,
        supportsResume: true,
        supportsLiveSteer: false,
        recommendedRoles: ["coordinator"] as Array<"coordinator">,
      },
    ];

    const host = createNiwa({ home: home.path });
    hosts.push(host);
    let api!: PluginApi;
    host.use(
      ...baseStack().plugins,
      swarm({
        catalog,
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({ ...pin, local, label: "repo", base: "main" }),
      }),
      plugin("probe", (v) => {
        api = v;
      }),
    );
    await host.serve();

    // Launch Mission A (inherit checkout, owns "src")
    const a = await host.call(swarmLaunch, {
      rootPin: { id: "repo", rev: 1 },
      profile: "standard",
      goal: "Mission A",
      key: "launch-a",
    });
    const stA1 = await host.call(swarmStatus, { mission: a.mission });
    await host.call(swarmAdd, {
      mission: a.mission,
      key: "add-a-worker",
      expectedRev: stA1.rev,
      name: "worker-a",
      brief: "Edit src",
      ownedPaths: ["src"],
    });

    // Fail Mission A (releases its claims on "src")
    const artifacts = new ArtifactRegistryClass(api.artifacts);
    await failMissionForTest({
      host,
      api,
      artifacts,
      missionId: a.mission,
      reason: "Simulated crash",
    });

    // Launch Mission B and claim "src" on the same inherit checkout
    const b = await host.call(swarmLaunch, {
      rootPin: { id: "repo", rev: 1 },
      profile: "standard",
      goal: "Mission B",
      key: "launch-b",
    });
    const stB1 = await host.call(swarmStatus, { mission: b.mission });
    await host.call(swarmAdd, {
      mission: b.mission,
      key: "add-b-worker",
      expectedRev: stB1.rev,
      name: "worker-b",
      brief: "Edit src",
      ownedPaths: ["src"],
    });

    // Attempting to resume Mission A while Mission B owns "src" MUST fail cleanly with ownership-conflict
    const stAFailed = await host.call(swarmStatus, { mission: a.mission });
    await expect(
      host.call(swarmResume, {
        mission: a.mission,
        key: "resume-a-conflict",
        expectedRev: stAFailed.rev,
        reason: "Try resume",
      }),
    ).rejects.toThrow(/ownership conflict/i);
    expect((await host.call(swarmStatus, { mission: a.mission })).state).toBe("failed");

    // Cancel Mission B -> releases "src" AND Mission B itself cannot be resumed (cancelled is terminal)
    const stB2 = await host.call(swarmStatus, { mission: b.mission });
    await host.call(swarmCancel, {
      mission: b.mission,
      key: "cancel-b",
      expectedRev: stB2.rev,
      reason: "Release src",
    });
    const stBCancelled = await host.call(swarmStatus, { mission: b.mission });
    await expect(
      host.call(swarmResume, {
        mission: b.mission,
        key: "resume-cancelled-b",
        expectedRev: stBCancelled.rev,
        reason: "Should fail",
      }),
    ).rejects.toThrow(/paused or failed/i);

    // Now resume Mission A with a coordinatorModel swap!
    const resumedA = await host.call(swarmResume, {
      mission: a.mission,
      key: "resume-a-ok",
      expectedRev: stAFailed.rev,
      reason: "Switch coordinator model and continue",
      coordinatorModel: { harness: "default", model: "alt-coord", effort: "high" },
    });
    expect(resumedA.epoch).toBe(2);

    const stAResumed = await host.call(swarmStatus, { mission: a.mission });
    expect(stAResumed.state).toBe("running");
    const coord = stAResumed.roster.items.find((m) => m.name === "coordinator")!;
    expect(coord.model.model).toBe("alt-coord");
    expect(coord.generation).toBe(2);
    expect(coord.state).toBe("provisioning");

    // Ensure provision command was queued with the overridden coordinator model
    const coordProv = host.db.client
      .select()
      .from(swarmCommandsTable)
      .where(
        and(
          eq(swarmCommandsTable.m, a.mission),
          eq(swarmCommandsTable.member, "coordinator"),
          eq(swarmCommandsTable.kind, "provision"),
        ),
      )
      .all();
    expect(coordProv.length).toBeGreaterThanOrEqual(1);
    const payload = JSON.parse(coordProv[coordProv.length - 1]!.payloadJson) as {
      model: { model: string };
      recovered: boolean;
    };
    expect(payload.model.model).toBe("alt-coord");
    expect(payload.recovered).toBe(true);
  }, 60_000);
});
