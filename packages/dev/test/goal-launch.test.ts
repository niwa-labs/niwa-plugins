import { expect, test } from "bun:test";
import { action, actionRef, record } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import { baseStack, connectAsOwner, createNiwa, eventually, fakeHarness, openBoxes, tempHome, workflow } from "@niwa-labs/niwa/testing";
import { workflowWait } from "@niwa-labs/niwa/workflow/records";
import { z } from "zod";
import { dev, devStart } from "../src/index.ts";

const swarmPreflight = actionRef("swarm.preflight", {
  description: "Fixture Swarm preflight",
  input: z.object({}).passthrough(),
  output: z.object({ blocking: z.array(z.string()) }),
});
const swarmLaunch = actionRef("swarm.launch", {
  description: "Fixture Swarm launch",
  input: z.object({}).passthrough(),
  output: z.object({ mission: z.string(), open_board: z.string(), state: z.string().optional() }),
});
const swarmStatus = actionRef("swarm.status", {
  description: "Fixture Swarm status",
  input: z.object({}).passthrough(),
  output: z.object({ state: z.string(), summary: z.string().optional() }),
});
const SwarmClosedFixture = record(
  "swarm.closed",
  z.object({ v: z.literal(1), mission: z.string(), outcome: z.literal("completed"), receiptRef: z.string() }),
);

test("dev.start swarm goal bounds rollup inputs, sets a concise line, and derives clean fallback badges", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const launches: Array<Record<string, unknown>> = [];
  const { instance, control } = fakeHarness({ answer: { status: "done", summary: "unused", evidence: ["src/index.ts:1"] } });
  host.use(
    ...baseStack({ harnesses: [{ instance, control }], sandbox: openBoxes() }).plugins,
    plugin("swarm-stub", (api) => {
      api.declare(SwarmClosedFixture);
      api.action(
        action(swarmPreflight, {
          effect: "read",
          recovery: "repeat",
          run: () => ({ blocking: [] }),
        }),
      );
      api.action(
        action(swarmLaunch, {
          effect: "write",
          recovery: "repeat-with-key",
          run: (input: Record<string, unknown>) => {
            launches.push(input);
            return { mission: "m_dev_goal", open_board: "niwa://entity/mission/m_dev_goal", state: "running" };
          },
        }),
      );
      api.action(
        action(swarmStatus, {
          effect: "read",
          recovery: "repeat",
          run: () => ({ state: "completed", summary: "Team completed" }),
        }),
      );
    }),
    dev({
      projects: [
        {
          root: home.path,
          deliveries: ["local"],
          swarm: { rootPin: { id: "root-dev-goal", rev: 1 }, profile: "standard" },
        },
      ],
    }),
    workflow({ scheduledPrompts: false }),
  );
  try {
    await host.serve();
    const owner = await connectAsOwner(home.path);
    try {
      const request = "Implement Replay extensions for progress.\n" + "detail ".repeat(200);
      const started = await owner.call(devStart, {
        cwd: home.path,
        key: "swarm-goal-derived",
        kind: "feature",
        delivery: "local",
        complexity: "hard",
        parallelism: "coordinated",
        request,
      });
      expect(started.executor).toBe("swarm");
      await eventually(() => launches.length === 1, 15_000);
      await host.emit(SwarmClosedFixture, {
        v: 1,
        mission: "m_dev_goal",
        outcome: "completed",
        receiptRef: "art_receipt",
      });
      const done = await owner.call(workflowWait, { run: started.run, timeoutMs: 20_000, includeResult: true });
      expect(done.outcome ?? done).toMatchObject({
        status: "done",
        result: { status: "done", executor: "swarm", summary: "Team completed" },
      });
      const goal = launches[0]!.goal as Record<string, unknown>;
      expect(goal.title).toBe("Implement Replay extensions for progress.");
      expect(goal.badge).toBe("Replay extensions");
      expect(goal.line).not.toContain("\n");
      expect(String(goal.line).length).toBeLessThanOrEqual(240);
      expect(String(goal.details).length).toBeLessThanOrEqual(8192);
      expect(String(goal.details).length).toBeGreaterThan(1000);

      const short = await owner.call(devStart, {
        cwd: home.path,
        key: "swarm-goal-short",
        kind: "feature",
        delivery: "local",
        complexity: "hard",
        parallelism: "coordinated",
        request: "Fix it.",
      });
      await eventually(() => launches.length === 2, 15_000);
      const shortDone = await owner.call(workflowWait, { run: short.run, timeoutMs: 20_000, includeResult: true });
      expect(shortDone.outcome ?? shortDone).toMatchObject({ status: "done" });
      expect((launches[1]!.goal as Record<string, unknown>).badge).toBe("Fix it");
    } finally {
      await owner.close();
    }
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 60_000);
