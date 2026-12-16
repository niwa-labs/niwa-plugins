import { describe, expect, test } from "bun:test";
import { createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import { authenticatedReviewer } from "../src/acl.ts";
import type { SwarmActor } from "../src/acl.ts";
import type { CatalogModel } from "../src/contracts.ts";
import { SwarmDeniedError } from "../src/contracts.ts";
import {
  BUDGET_MAX_LIVE_MEMBERS,
  filterCatalogByBudget,
  modelAllowedByPolicy,
  resolveApprovedModel,
} from "../src/roster.ts";
import {
  swarm,
  swarmAdd,
  swarmLaunch,
  swarmModel,
  swarmModels,
  swarmPreflight,
  swarmStatus,
} from "../src/index.ts";

const START = 1_800_000_000_000;

function entry(over: Partial<CatalogModel> & Pick<CatalogModel, "harness" | "model">): CatalogModel {
  return {
    displayName: `${over.harness}/${over.model}`,
    efforts: ["high"],
    supportsMcp: true,
    supportsResume: true,
    supportsLiveSteer: false,
    recommendedRoles: ["coordinator", "worker", "verifier"],
    ...over,
  };
}

const CATALOG: CatalogModel[] = [
  entry({ harness: "default", model: "default" }),
  entry({
    harness: "ncode",
    model: "big",
    vendor: "acme",
    sessionProfile: "deep",
    options: { ncode: { mode: "plan" } },
    budgets: ["large"],
  }),
  entry({ harness: "pi", model: "small", vendor: "globex", budgets: ["small", "medium"] }),
];

describe("unified approved catalog gate", () => {
  test("an absent or empty catalog approves nothing", () => {
    expect(() => resolveApprovedModel(undefined, { harness: "pi", model: "small" })).toThrow(
      /not in approved catalog/,
    );
    expect(() => resolveApprovedModel([], { harness: "pi", model: "small" })).toThrow(
      /not in approved catalog/,
    );
  });

  test("vendor and sessionProfile come from the catalog and cannot be spoofed", () => {
    const ok = resolveApprovedModel(CATALOG, { harness: "ncode", model: "big", effort: "high" });
    expect(ok).toEqual({
      harness: "ncode",
      model: "big",
      effort: "high",
      sessionProfile: "deep",
      vendor: "acme",
      options: { ncode: { mode: "plan" } },
    });
    expect(() =>
      resolveApprovedModel(CATALOG, { harness: "ncode", model: "big", vendor: "globex" }),
    ).toThrow(/vendor/);
    expect(() =>
      resolveApprovedModel(CATALOG, { harness: "ncode", model: "big", sessionProfile: "other" }),
    ).toThrow(/sessionProfile/);
  });

  test("options blocks are only accepted for declared harness kinds and merge over defaults", () => {
    const merged = resolveApprovedModel(CATALOG, {
      harness: "ncode",
      model: "big",
      options: { ncode: { prompt: "p" } },
    });
    expect(merged.options).toEqual({ ncode: { mode: "plan", prompt: "p" } });
    expect(() =>
      resolveApprovedModel(CATALOG, { harness: "ncode", model: "big", options: { pi: {} } }),
    ).toThrow(/not approved/);
    expect(() =>
      resolveApprovedModel(CATALOG, { harness: "pi", model: "small", options: { pi: {} } }),
    ).toThrow(/not approved/);
  });

  test("allowedModels policy matches bare model or harness:model", () => {
    expect(modelAllowedByPolicy(undefined, { harness: "pi", model: "small" })).toBe(true);
    expect(modelAllowedByPolicy(["pi:small"], { harness: "pi", model: "small" })).toBe(true);
    expect(modelAllowedByPolicy(["big"], { harness: "pi", model: "small" })).toBe(false);
  });
});

describe("budget hints", () => {
  test("filters recommended profiles and exposes default concurrency caps", () => {
    expect(filterCatalogByBudget(CATALOG, "small").map((c) => c.model)).toEqual(["default", "small"]);
    expect(filterCatalogByBudget(CATALOG, "large").map((c) => c.model)).toEqual(["default", "big"]);
    expect(filterCatalogByBudget(CATALOG, undefined)).toHaveLength(3);
    expect(BUDGET_MAX_LIVE_MEMBERS.small).toBeLessThan(BUDGET_MAX_LIVE_MEMBERS.medium);
    expect(BUDGET_MAX_LIVE_MEMBERS.medium).toBeLessThan(BUDGET_MAX_LIVE_MEMBERS.large);
  });
});

describe("authenticated reviewer identity", () => {
  const member = {
    kind: "member",
    principalId: "p",
    badge: "@rev",
    mission: "m_x",
    memberId: "mem_1",
    memberName: "rev",
    role: "verifier",
    generation: 3,
    parent: null,
    workspaceId: "ws_root",
    session: null,
  } as const satisfies SwarmActor;

  test("members are identified by who they are, never by a payload field", () => {
    expect(authenticatedReviewer(member)).toEqual({ name: "rev", generation: 3 });
    expect(authenticatedReviewer(member, "rev")).toEqual({ name: "rev", generation: 3 });
    expect(() => authenticatedReviewer(member, "someone-else")).toThrow(SwarmDeniedError);
  });

  test("non-member callers ignore the payload field; supervisors cannot review", () => {
    const owner = { kind: "owner", principalId: "p", badge: "owner" } as const satisfies SwarmActor;
    expect(authenticatedReviewer(owner, "reviewer-b")).toEqual({ name: "owner", generation: null });
    const supervisor = {
      kind: "supervisor",
      principalId: "p",
      badge: "sup",
      mission: "m_x",
      runId: "r",
      epoch: 1,
    } as const satisfies SwarmActor;
    expect(() => authenticatedReviewer(supervisor)).toThrow(SwarmDeniedError);
  });
});

describe("swarm.launch / add / model / models with the approved catalog and budget", () => {
  test("every entry point enforces the same catalog; budget is persisted and exposed", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        catalog: CATALOG,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "upgrade-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const pre = await host.call(swarmPreflight, {
        rootPin: { id: "root_u", rev: 1 },
        budget: "small",
      });
      expect(pre.models.map((m) => m.model)).toEqual(["default", "small"]);

      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_u", rev: 1 },
        profile: "standard",
        goal: "Budgeted mission",
        budget: "small",
        key: "launch-budget",
      });

      const status = await host.call(swarmStatus, { mission });
      expect(status.budget).toBe("small");
      expect(status.pointers).toMatchObject({ board: "swarm.read", threads: "swarm.thread" });

      const models = await host.call(swarmModels, { mission });
      expect(models.budget).toBe("small");
      expect(models.maxLiveMembers).toBe(BUDGET_MAX_LIVE_MEMBERS.small);
      expect(models.items.map((m) => m.model)).toEqual(["default", "small"]);
      const all = await host.call(swarmModels, { mission, all: true });
      expect(all.items).toHaveLength(3);

      // Unapproved model is refused by swarm.add and swarm.model alike.
      await expect(
        host.call(swarmAdd, {
          mission,
          key: "add-bad",
          name: "rogue",
          brief: "x",
          model: { harness: "evil", model: "unlisted" },
        }),
      ).rejects.toThrow(/not in approved catalog/);

      const added = await host.call(swarmAdd, {
        mission,
        key: "add-ok",
        name: "scout",
        brief: "x",
        model: { harness: "pi", model: "small" },
      });
      expect(added.members[0]!.model).toMatchObject({ harness: "pi", model: "small", vendor: "globex" });

      await expect(
        host.call(swarmModel, {
          mission,
          key: "switch-bad",
          member: "scout",
          expectedGen: 1,
          to: { harness: "evil", model: "unlisted" },
        }),
      ).rejects.toThrow(/not in approved catalog/);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("launch fails closed when the coordinator model is not approved", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        catalog: [entry({ harness: "pi", model: "small", vendor: "globex" })],
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "upgrade-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      await expect(
        host.call(swarmLaunch, {
          rootPin: { id: "root_u", rev: 1 },
          profile: "standard",
          goal: "No approved coordinator",
          key: "launch-closed",
        }),
      ).rejects.toThrow(/not in approved catalog/);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
