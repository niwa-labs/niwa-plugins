import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
            .all()
            .filter((g) => g.m === mission.id && g.status === "bound").length >= 1,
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

      // Deterministically advance the manual testClock while waiting so sibling launch gates
      // (e.g. 15s PrefixCacheGate timers in cross-slice integration) fire without weakening assertions.
      const boundDeadline = Date.now() + 60_000;
      let nextClockStep = Date.now() + 400;
      while (
        host.db.client
          .select()
          .from(swarmGenerationsTable)
          .all()
          .filter((g) => g.m === mission.id && g.status === "bound").length < 4
      ) {
        if (Date.now() > boundDeadline) {
          throw new Error("Workers did not bind via real supervisor");
        }
        if (Date.now() >= nextClockStep) {
          await clock.advance(5_000);
          nextClockStep = Date.now() + 400;
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      const getMember = (name: string) =>
        host.db.client
          .select()
          .from(swarmMembersTable)
          .all()
          .find((m) => m.m === mission.id && m.name === name);

      const getGen = (name: string) => {
        const m = getMember(name)!;
        return host.db.client
          .select()
          .from(swarmGenerationsTable)
          .all()
          .find((g) => g.m === mission.id && g.member === m.id && g.isCurrent === 1)!;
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
          const mcpM = getMember("chaos-mcp");
          const turnM = getMember("chaos-turn");
          const stopM = getMember("chaos-stop");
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
      const stopAfterMention = getMember("chaos-stop")!;
      expect(stopAfterMention.state).toBe("stopped");
      expect(stopAfterMention.stoppedByUser).toBe(1);
      expect(stopAfterMention.gen).toBe(1);

      // Monitor tick must NOT auto-revive or emit unanswered-mention for the user-stopped worker
      await clock.advance(MONITOR_TICK_MS + 1000);
      await host.call(swarmTick, { mission: mission.id, epoch: 1, due: clock.now() });
      const stopIncidents = host.db.client
        .select()
        .from(swarmIncidentsTable)
        .all()
        .filter(
          (i) =>
            i.m === mission.id &&
            i.kind === "unanswered-mention" &&
            i.key.includes(":chaos-stop:"),
        );
      expect(stopIncidents).toHaveLength(0);

      const isRevisionMismatch = (err: unknown): boolean =>
        err instanceof Error && err.message.includes("Control revision mismatch");

      const callWithRevRetry = async <T>(
        fn: (expectedRev: number) => Promise<T>,
      ): Promise<{ result: T; expectedRev: number }> => {
        for (let attempt = 0; attempt < 6; attempt += 1) {
          const st = await owner.call(swarmStatus, { mission: mission.id });
          try {
            return { result: await fn(st.rev), expectedRev: st.rev };
          } catch (err) {
            if (!isRevisionMismatch(err) || attempt === 5) throw err;
          }
        }
        throw new Error("Exhausted Control revision mismatch retries");
      };

      // Explicit owner resume clears stoppedByUser, provisions gen 2 via real supervisor, and delivers the queued mention!
      const { result: resumed, expectedRev: resumeRev } = await callWithRevRetry((expectedRev) =>
        owner.call(swarmResume, {
          mission: mission.id,
          member: "chaos-stop",
          key: "owner-resume-chaos-stop",
          expectedRev,
          reason: "Owner approved resuming chaos-stop",
        }),
      );
      // Idempotent retry returns the same command receipt
      const retried = await owner.call(swarmResume, {
        mission: mission.id,
        member: "chaos-stop",
        key: "owner-resume-chaos-stop",
        expectedRev: resumeRev,
        reason: "Owner approved resuming chaos-stop",
      });
      expect(retried.command).toBe(resumed.command);

      await eventually(
        () => {
          const m = getMember("chaos-stop");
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

      const mcpAfter = getMember("chaos-mcp")!;
      expect(mcpAfter.reason).toContain("mcp-failed:failed");

      const turnAfter = getMember("chaos-turn")!;
      expect(turnAfter.reason).toContain("zero-token");

      // Failure alert persists even if session.read is unavailable on a session/host
      await eventually(
        () =>
          host.db.client
            .select()
            .from(swarmIncidentsTable)
            .all()
            .some((i) => i.m === mission.id && i.kind === "worker-turn-failure"),
        15_000,
        "worker-turn-failure incident did not persist",
      );

      await callWithRevRetry((expectedRev) =>
        owner.call(swarmCancel, {
          mission: mission.id,
          key: "cancel-chaos",
          expectedRev,
          reason: "Chaos test done",
        }),
      );
      await host.call(workflowWait, { run: mission.run!, timeoutMs: 20_000 });
      await host.call(workflowWait, { run: started.run, timeoutMs: 20_000 });
    } finally {
      await owner.close();
    }
  }, 150_000);
});
