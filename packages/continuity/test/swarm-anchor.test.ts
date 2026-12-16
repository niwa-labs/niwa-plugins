import { describe, expect, test } from "bun:test";
import { plugin } from "@niwa-labs/niwa/plugin";
import { SwarmRollup } from "@niwa-labs/niwa-swarm/records";
import { createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import { continuity } from "../src/index.ts";
import { continuityWorkstreamList } from "../src/records.ts";
import { normalizeScopeFromCwd, resolveScopeFromVerifiedRoot } from "../src/sources.ts";

const START = 1_800_000_000_000;

describe("Optional Continuity anchor for SwarmRollup", () => {
  test("resolveScopeFromVerifiedRoot uses verified root identity and NEVER basename(wt-...)", () => {
    expect(resolveScopeFromVerifiedRoot("root_abc", "project-atlas")).toBe("project-atlas");
    expect(resolveScopeFromVerifiedRoot("root_abc", "wt-12345abc")).toBe("root_abc");
    expect(resolveScopeFromVerifiedRoot("root_abc", null)).toBe("root_abc");
    // Unrelated session cwd scope normalization remains completely unchanged
    expect(normalizeScopeFromCwd("/workspace/services/billing")).toBe("billing");
  });

  test("SwarmRollup upserts exactly ONE workstream anchor per mission scoped by verified rootId", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      plugin("swarm", (api) => {
        api.declare(SwarmRollup);
      }),
    );
    host.use(continuity({ defaultScope: "atlas-core", reconcileIntervalMs: 0 }));

    await host.serve();
    try {
      const missionId = "m_anchor_001";
      await host.emit(SwarmRollup, {
        v: 1,
        mission: missionId,
        rev: 1,
        at: START,
        actorId: "owner",
        epoch: 1,
        anchor: `swarm:${missionId}`,
        rootId: "root_atlas",
        rootLabel: "atlas-core",
        title: "Verify storage invariants",
        goal: "Prove crash recovery",
        attentionCount: 0,
        state: "running",
      });

      const list1 = await host.call(continuityWorkstreamList, { scope: "atlas-core" });
      expect(list1.items).toHaveLength(1);
      expect(list1.items[0]?.scope).toBe("atlas-core");
      expect(list1.items[0]?.title).toBe("Verify storage invariants");
      expect(list1.items[0]?.state).toBe("active");

      // Subsequent rollup updates the SAME single workstream anchor (zero duplicates!)
      await host.emit(SwarmRollup, {
        v: 1,
        mission: missionId,
        rev: 3,
        at: START + 10_000,
        actorId: "owner",
        epoch: 1,
        anchor: `swarm:${missionId}`,
        rootId: "root_atlas",
        rootLabel: "atlas-core",
        title: "Verify storage invariants v2",
        goal: "Crash recovery + fencing",
        attentionCount: 2,
        summaryRef: "art_summary_1",
        evidenceRefs: ["art_ev_1"],
        state: "paused",
      });

      const list2 = await host.call(continuityWorkstreamList, { scope: "atlas-core" });
      expect(list2.items).toHaveLength(1);
      expect(list2.items[0]?.id).toBe(list1.items[0]?.id);
      expect(list2.items[0]?.title).toBe("Verify storage invariants v2");
      expect(list2.items[0]?.state).toBe("waiting");
      expect(list2.items[0]?.openLoops).toBe(2);
      expect(list2.items[0]?.rev).toBe(2);

      // Worktree-style rootLabel (`wt-...`) falls back to verified rootId, never basename(wt-...)
      await host.emit(SwarmRollup, {
        v: 1,
        mission: "m_anchor_wt",
        rev: 1,
        at: START + 20_000,
        actorId: "owner",
        epoch: 1,
        anchor: "swarm:m_anchor_wt",
        rootId: "root_verified_99",
        rootLabel: "wt-ephemeral-1234",
        title: "Isolated branch mission",
        goal: "Test root scope",
        attentionCount: 0,
        state: "completed",
      });

      const listWt = await host.call(continuityWorkstreamList, { scope: "root_verified_99" });
      expect(listWt.items).toHaveLength(1);
      expect(listWt.items[0]?.scope).toBe("root_verified_99");
      expect(listWt.items[0]?.state).toBe("done");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
