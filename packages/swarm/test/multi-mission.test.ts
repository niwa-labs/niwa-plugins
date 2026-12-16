import { describe, expect, test } from "bun:test";
import { createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import {
  openBoardPath,
  swarm,
  swarmAdd,
  swarmCancel,
  swarmChannel,
  swarmCheckpoint,
  swarmLaunch,
  swarmList,
  swarmPause,
  swarmPlanPatch,
  swarmPost,
  swarmRead,
  swarmStatus,
} from "../src/index.ts";

const START = 1_800_000_000_000;

describe("N concurrent independent Swarms (isolation + shared physical resource contention)", () => {
  test("A and B on the same root + C on another root isolate names, groups, channels, seqs, graphs, and lifecycle", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: pin.id === "root_one" ? "project-alpha" : "project-beta",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      // Launch A & B on same checkout root_one, C on root_two
      const launchA = await host.call(swarmLaunch, {
        rootPin: { id: "root_one", rev: 1 },
        profile: "standard",
        goal: "Mission A kernel",
        key: "launch-a",
      });
      const launchB = await host.call(swarmLaunch, {
        rootPin: { id: "root_one", rev: 1 },
        profile: "standard",
        goal: "Mission B simulator",
        key: "launch-b",
      });
      const launchC = await host.call(swarmLaunch, {
        rootPin: { id: "root_two", rev: 1 },
        profile: "standard",
        goal: "Mission C docs",
        key: "launch-c",
      });

      const mA = launchA.mission;
      const mB = launchB.mission;
      const mC = launchC.mission;
      expect(new Set([mA, mB, mC]).size).toBe(3);
      expect(launchA.open_board).toBe(openBoardPath(mA));
      expect(launchB.open_board).toBe(openBoardPath(mB));

      // All three reuse IDENTICAL member names (`review-1`, group `review`), channel `proof`, node `n1`, and key `k1`!
      for (const m of [mA, mB, mC]) {
        const added = await host.call(swarmAdd, {
          mission: m,
          key: "k1",
          name: "review",
          brief: `Review in ${m}`,
          n: 2,
        });
        expect(added.members.map((x) => x.name)).toEqual(["review-1", "review-2"]);

        await host.call(swarmChannel, { mission: m, op: "create", name: "proof" });
        await host.call(swarmChannel, { mission: m, op: "subscribe", name: "proof", member: "review-1" });

        await host.call(swarmPlanPatch, {
          mission: m,
          key: "plan-1",
          baseRev: 0,
          reason: "Init",
          ops: [
            { op: "thread", id: "t1", phase: "p1", ordinal: 0, title: "Main", goal: `Goal ${m}` },
            { op: "addNode", id: "n1", thread: "t1", title: `Task ${m}`, estimate: 3, owner: "review-1" },
          ],
        });
      }

      // Mission-local seq counters start independently; posting @all in A does not enter B or C!
      const postA = await host.call(swarmPost, {
        mission: mA,
        key: "rule-1",
        body: "@all Mission A contract only",
        kind: "contract",
      });
      const postB = await host.call(swarmPost, {
        mission: mB,
        key: "rule-1",
        body: "@review Mission B review ping",
      });
      expect(postA.seq).toBe(3); // 1=review-1 brief, 2=review-2 brief, 3=rule-1
      expect(postB.seq).toBe(3);

      const readB = await host.call(swarmRead, { mission: mB, channel: "*" });
      expect("items" in readB && readB.items.every((p) => !p.preview.includes("Mission A"))).toBe(true);

      // Shared physical checkout contention: A claims `src/shared` -> B trying to claim `src/shared/sub.ts` is BLOCKED before work starts, while B claiming disjoint `src/sim` succeeds!
      await host.call(swarmAdd, {
        mission: mA,
        key: "claim-a",
        name: "writer-a",
        brief: "Own shared",
        ownedPaths: ["src/shared"],
      });

      await expect(
        host.call(swarmAdd, {
          mission: mB,
          key: "claim-b-conflict",
          name: "writer-b-bad",
          brief: "Overlap shared",
          ownedPaths: ["src/shared/sub.ts"],
        }),
      ).rejects.toThrow(/ownership conflict/i);

      // Disjoint area in B succeeds immediately!
      await host.call(swarmAdd, {
        mission: mB,
        key: "claim-b-ok",
        name: "writer-b",
        brief: "Own sim",
        ownedPaths: ["src/sim"],
      });

      // Same path `src/shared` on DIFFERENT project root_two (Mission C) succeeds cleanly!
      await host.call(swarmAdd, {
        mission: mC,
        key: "claim-c-ok",
        name: "writer-c",
        brief: "Own shared on project beta",
        ownedPaths: ["src/shared"],
      });

      // Pause B -> A and C remain running!
      const stB = await host.call(swarmStatus, { mission: mB });
      await host.call(swarmPause, {
        mission: mB,
        key: "pause-b",
        expectedRev: stB.rev,
        reason: "Hold B",
      });
      expect((await host.call(swarmStatus, { mission: mB })).state).toBe("paused");
      expect((await host.call(swarmStatus, { mission: mA })).state).toBe("running");
      expect((await host.call(swarmStatus, { mission: mC })).state).toBe("running");

      // Checkpoint rotation on A advances epoch 1 -> 2 independently of B and C
      const cpA = await host.call(swarmCheckpoint, { mission: mA, epoch: 1 });
      expect(cpA.epoch).toBe(2);

      // Cancel A -> releases ONLY A's claims on `src/shared`, does NOT disturb B or C!
      const stA = await host.call(swarmStatus, { mission: mA });
      await host.call(swarmCancel, {
        mission: mA,
        key: "cancel-a",
        expectedRev: stA.rev,
        reason: "Done with A",
      });
      expect((await host.call(swarmStatus, { mission: mA })).state).toBe("cancelled");
      expect((await host.call(swarmStatus, { mission: mB })).state).toBe("paused");
      expect((await host.call(swarmStatus, { mission: mC })).state).toBe("running");

      // Now that A released `src/shared`, B can acquire `src/shared` cleanly!
      await host.call(swarmAdd, {
        mission: mB,
        key: "claim-b-after-a-cancel",
        name: "writer-b-now-ok",
        brief: "Take over shared",
        ownedPaths: ["src/shared/sub.ts"],
      });

      // List supports projectId filtering
      const listOne = await host.call(swarmList, { projectId: "root_one" });
      expect(listOne.items.map((i) => i.mission).sort()).toEqual([mA, mB].sort());
      const listTwo = await host.call(swarmList, { projectId: "root_two" });
      expect(listTwo.items.map((i) => i.mission)).toEqual([mC]);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
