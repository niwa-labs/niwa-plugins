import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import {
  SessionEnded,
  SessionMcpStatus,
  SessionRefSchema,
  SessionTurnEnded,
  SessionTurnSettled,
} from "@niwa-labs/niwa/sessions/records";
import { workflowList, workflowWait } from "@niwa-labs/niwa/workflow/records";
import {
  baseStack,
  connectAsOwner,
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
import { dev, devStart } from "../packages/dev/src/index.ts";
import {
  MONITOR_TICK_MS,
  swarm,
  swarmAdd,
  swarmCancel,
  swarmGenerationsTable,
  swarmIncidentsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmPost,
  swarmResume,
  swarmStatus,
  swarmTick,
} from "../packages/swarm/src/index.ts";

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

describe("Unmocked dev + swarm + real supervisor + fake harness composition chaos", () => {
  test("launches via devStart into real swarm-supervisor, survives MCP disconnect and empty turn, preserves sticky stoppedByUser through late events and owner mention, and wakes on explicit owner resume", async () => {
    const home = await tempHome();
    homes.push(home);
    const local = initGitRepo(join(home.path, "repo"));
    const clock = testClock(1_800_000_000_000);
    const fake = fakeHarness();
    const sentMessages: string[] = [];
    const origSend = fake.control.send.bind(fake.control);
    fake.control.send = async (id, message) => {
      sentMessages.push(message);
      return origSend(id, message);
    };

    const host = createNiwa({ home: home.path, clock });
    hosts.push(host);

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

    const owner = await connectAsOwner(home.path);
    try {
      const started = await owner.call(devStart, {
        cwd: local,
        key: "chaos-dev-1",
        request: "Coordinate chaos resilience test",
        delivery: "local",
        parallelism: "coordinated",
      });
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

      for (const spec of [
        { key: "add-chaos-mcp", name: "chaos-mcp", brief: "Work until MCP disconnects midturn" },
        { key: "add-chaos-turn", name: "chaos-turn", brief: "Fail with empty/zero-token turn" },
        { key: "add-chaos-stop", name: "chaos-stop", brief: "Stop by user and require explicit owner resume" },
      ]) {
        await owner.call(swarmAdd, {
          mission: mission.id,
          ...spec,
        });
      }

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

      // Chaos 3: user stop -> late events -> owner mention -> monitor -> explicit owner resume -> wake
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

      // Reopen a late exit / settled / MCP record against the user-stopped worker:
      // stoppedByUser MUST stay sticky (1) and state MUST remain "stopped".
      await host.emit(SessionTurnEnded, {
        session: SessionRefSchema.parse(stopGen.session!),
        turn: 1,
        how: "failed",
        diagnostic: "late turn failure after user stop",
      });
      await host.emit(SessionTurnSettled, {
        session: SessionRefSchema.parse(stopGen.session!),
        operation: `op-late-${Date.now()}`,
        result: { status: "completed", usage: { input: 10, output: 5 } },
      });
      await host.emit(SessionMcpStatus, {
        session: SessionRefSchema.parse(stopGen.session!),
        server: "niwa",
        status: "failed",
        error: "late mcp failure",
      });
      // Even a late non-user SessionEnded must NOT clear stoppedByUser
      await host.emit(SessionEnded, {
        session: SessionRefSchema.parse(stopGen.session!),
        reason: "late generic exit",
      });

      // Owner mention must NOT auto-revive a user-stopped worker
      const mentionPost = await owner.call(swarmPost, {
        mission: mission.id,
        key: "owner-mention-chaos-stop",
        body: "@chaos-stop resume please when ready",
      });
      const stopAfterMention = host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.name, "chaos-stop")))
        .get()!;
      expect(stopAfterMention.state).toBe("stopped");
      expect(stopAfterMention.stoppedByUser).toBe(1);
      expect(stopAfterMention.gen).toBe(1);

      // Monitor tick must NOT auto-revive or emit unanswered-mention for the user-stopped worker
      await clock.advance(MONITOR_TICK_MS + 1000);
      await host.call(swarmTick, { mission: mission.id, epoch: 1, due: clock.now() });
      const stopIncidents = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .where(
          and(
            eq(swarmIncidentsTable.m, mission.id),
            eq(swarmIncidentsTable.kind, "unanswered-mention"),
          ),
        )
        .all()
        .filter((i) => i.key.includes(":chaos-stop:"));
      expect(stopIncidents).toHaveLength(0);

      // Explicit owner resume clears stoppedByUser, provisions gen 2 via real supervisor, and delivers the queued mention!
      const stBeforeResume = await owner.call(swarmStatus, { mission: mission.id });
      const resumed = await owner.call(swarmResume, {
        mission: mission.id,
        member: "chaos-stop",
        key: "owner-resume-chaos-stop",
        expectedRev: stBeforeResume.rev,
        reason: "Owner approved resuming chaos-stop",
      });
      // Idempotent retry returns the same command receipt
      const retried = await owner.call(swarmResume, {
        mission: mission.id,
        member: "chaos-stop",
        key: "owner-resume-chaos-stop",
        expectedRev: stBeforeResume.rev,
        reason: "Owner approved resuming chaos-stop",
      });
      expect(retried.command).toBe(resumed.command);

      await eventually(
        () => {
          const m = host.db.client
            .select()
            .from(swarmMembersTable)
            .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.name, "chaos-stop")))
            .get();
          return (
            m?.gen === 2 &&
            m.stoppedByUser === 0 &&
            (m.state === "working" || m.state === "waiting")
          );
        },
        45_000,
        "Explicit owner resume did not revive chaos-stop to gen 2",
      );

      // The revived gen 2 prompt carries the queued mention #seq from while it was stopped
      await eventually(
        () =>
          sentMessages.some(
            (msg) =>
              msg.includes("member=@chaos-stop") &&
              msg.includes(`#${mentionPost.seq}`),
          ),
        15_000,
        "Revived worker gen 2 did not receive queued mention after owner resume",
      );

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

      const finalSt = await owner.call(swarmStatus, { mission: mission.id });
      await owner.call(swarmCancel, {
        mission: mission.id,
        key: "cancel-chaos",
        expectedRev: finalSt.rev,
        reason: "Chaos test done",
      });
      await host.call(workflowWait, { run: mission.run!, timeoutMs: 20_000 });
      await host.call(workflowWait, { run: started.run, timeoutMs: 20_000 });
    } finally {
      await owner.close();
    }
  }, 150_000);
});
