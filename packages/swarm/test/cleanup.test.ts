import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { action } from "@niwa-labs/niwa/core";
import {
  gitWorktreeCreate,
  gitWorktreeGet,
  gitWorktreePin,
  gitWorktreeUnpin,
} from "@niwa-labs/niwa/git/records";
import { plugin } from "@niwa-labs/niwa/plugin";
import { createNiwa, git, tempHome, testClock } from "@niwa-labs/niwa/testing";
import {
  missionCleanupPolicy,
  swarm,
  swarmArtifactRead,
  swarmCancel,
  swarmLaunch,
  swarmMissionsTable,
  swarmSnapshot,
  swarmStatus,
  swarmWorkspacesTable,
} from "../src/index.ts";

const START = 1_800_000_000_000;

function runGit(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
}

function initGitRepo(dir: string): void {
  runGit(dir, ["init", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "initial\n");
  runGit(dir, ["add", "README.md"]);
  runGit(dir, ["commit", "-m", "Initial commit"]);
}

function registerManagedWorkspace(
  host: ReturnType<typeof createNiwa>,
  params: {
    mission: string;
    id: string;
    treeId: string;
    path: string;
    holder: string;
    landedRef: string | null;
  },
): void {
  host.db.client
    .insert(swarmWorkspacesTable)
    .values({
      m: params.mission,
      id: params.id,
      physicalKey: `wt:${params.treeId}`,
      mode: "branch",
      rootPin: JSON.stringify({ id: "root_git", rev: 1 }),
      base: "main",
      treeId: params.treeId,
      pathRef: params.path,
      cacheId: null,
      holder: params.holder,
      initialManifest: "{}",
      state: params.landedRef !== null ? "landed" : "active",
      landedRef: params.landedRef,
    })
    .run();
}

describe("Swarm shared worktree cleanup policy ('on-land' | 'always' | 'keep')", () => {
  test("policy 'on-land' (default) removes clean landed worktrees, retains dirty & unlanded as dirty-retained, and never touches inherit checkout", async () => {
    const repo = await tempHome();
    const home = await tempHome();
    initGitRepo(repo.path);

    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(git({ cleanup: false }));
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "cleanup-repo",
          local: repo.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_git", rev: 1 },
        profile: "standard",
        goal: "Default on-land cleanup test",
        key: "l-on-land",
      });

      const mRow = host.db.client
        .select()
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, mission))
        .get()!;
      expect(missionCleanupPolicy(mRow)).toBe("on-land");

      // 1. Clean landed worktree (commit ahead of base + landedRef set) -> REMOVED!
      const wtLanded = await host.call(gitWorktreeCreate, {
        repo: repo.path,
        base: "main",
        description: "landed worker branch",
        holder: `swarm:${mission}:ws_landed`,
      });
      writeFileSync(join(wtLanded.path, "landed.txt"), "shipped\n");
      runGit(wtLanded.path, ["add", "landed.txt"]);
      runGit(wtLanded.path, ["commit", "-m", "Landed commit"]);
      registerManagedWorkspace(host, {
        mission,
        id: "ws_landed",
        treeId: wtLanded.id,
        path: wtLanded.path,
        holder: `swarm:${mission}:ws_landed`,
        landedRef: "approval:landed-1",
      });

      // 2. Unlanded clean worktree (commit ahead of base + landedRef null) -> dirty-retained!
      const wtUnlanded = await host.call(gitWorktreeCreate, {
        repo: repo.path,
        base: "main",
        description: "unlanded worker branch",
        holder: `swarm:${mission}:ws_unlanded`,
      });
      writeFileSync(join(wtUnlanded.path, "wip.txt"), "in progress\n");
      runGit(wtUnlanded.path, ["add", "wip.txt"]);
      runGit(wtUnlanded.path, ["commit", "-m", "WIP commit"]);
      registerManagedWorkspace(host, {
        mission,
        id: "ws_unlanded",
        treeId: wtUnlanded.id,
        path: wtUnlanded.path,
        holder: `swarm:${mission}:ws_unlanded`,
        landedRef: null,
      });

      // 3. Dirty worktree (uncommitted change, even with landedRef set) -> dirty-retained!
      const wtDirty = await host.call(gitWorktreeCreate, {
        repo: repo.path,
        base: "main",
        description: "dirty worker branch",
        holder: `swarm:${mission}:ws_dirty`,
      });
      writeFileSync(join(wtDirty.path, "untracked.txt"), "unsaved\n");
      registerManagedWorkspace(host, {
        mission,
        id: "ws_dirty",
        treeId: wtDirty.id,
        path: wtDirty.path,
        holder: `swarm:${mission}:ws_dirty`,
        landedRef: "approval:dirty-1",
      });

      const st = await host.call(swarmStatus, { mission });
      const cancelled = await host.call(swarmCancel, {
        mission,
        key: "cancel-on-land",
        expectedRev: st.rev,
        reason: "Test on-land cleanup",
      });

      expect(cancelled.state).toBe("acknowledged");
      expect(cancelled.removedWorktrees).toEqual([wtLanded.id]);

      // Landed clean worktree is physically removed; unlanded, dirty, and inherit checkouts remain intact!
      expect(existsSync(wtLanded.path)).toBe(false);
      expect(existsSync(wtUnlanded.path)).toBe(true);
      expect(existsSync(wtDirty.path)).toBe(true);
      expect(existsSync(join(repo.path, "README.md"))).toBe(true);

      const snap = await host.call(swarmSnapshot, { mission, detail: "full" });
      const byId = new Map(snap.workspacesPreview.map((w) => [w.id, w]));
      expect(byId.get("ws_root")?.state).toBe("active");
      expect(byId.get("ws_landed")?.state).toBe("removed");
      expect(byId.get("ws_unlanded")?.state).toBe("dirty-retained");
      expect(byId.get("ws_dirty")?.state).toBe("dirty-retained");

      // Verify cleanup receipt records policy, removedWorktrees, unpinnedWorktrees, and retainedAssets
      const updatedMission = host.db.client
        .select()
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, mission))
        .get()!;
      expect(updatedMission.summaryRef).not.toBeNull();
      const receiptChunk = await host.call(swarmArtifactRead, {
        mission,
        ref: updatedMission.summaryRef!,
      });
      const receipt = JSON.parse(receiptChunk.text) as {
        cleanupPolicy: string;
        removedWorktrees: string[];
        unpinnedWorktrees: string[];
        retainedAssets: string[];
      };
      expect(receipt.cleanupPolicy).toBe("on-land");
      expect(receipt.removedWorktrees).toEqual([wtLanded.id]);
      expect(receipt.unpinnedWorktrees).toEqual([wtLanded.id]);
      expect(receipt.retainedAssets.some((a) => a.includes("ws_root") && a.includes("inherit"))).toBe(true);
      expect(receipt.retainedAssets.some((a) => a.includes(wtUnlanded.id) && a.includes("unlanded"))).toBe(true);
      expect(receipt.retainedAssets.some((a) => a.includes(wtDirty.id) && a.includes("dirty"))).toBe(true);
    } finally {
      await host.close();
      await home.cleanup();
      await repo.cleanup();
    }
  });

  test("policy 'keep' unpins clean worktree and retains it without removal", async () => {
    const repo = await tempHome();
    const home = await tempHome();
    initGitRepo(repo.path);

    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(git({ cleanup: false }));
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "keep-repo",
          local: repo.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_git", rev: 1 },
        profile: "standard",
        goal: "Keep cleanup policy test",
        cleanup: "keep",
        key: "l-keep",
      });

      const mRow = host.db.client
        .select()
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, mission))
        .get()!;
      expect(missionCleanupPolicy(mRow)).toBe("keep");

      const wt = await host.call(gitWorktreeCreate, {
        repo: repo.path,
        base: "main",
        description: "kept clean worktree",
        holder: `swarm:${mission}:ws_keep`,
      });
      registerManagedWorkspace(host, {
        mission,
        id: "ws_keep",
        treeId: wt.id,
        path: wt.path,
        holder: `swarm:${mission}:ws_keep`,
        landedRef: "approval:kept-1",
      });

      const st = await host.call(swarmStatus, { mission });
      const cancelled = await host.call(swarmCancel, {
        mission,
        key: "cancel-keep",
        expectedRev: st.rev,
        reason: "Keep worktrees for inspection",
      });

      expect(cancelled.removedWorktrees).toEqual([]);
      expect(existsSync(wt.path)).toBe(true);

      // Pin released, worktree retained cleanly
      const wtInfo = await host.call(gitWorktreeGet, { id: wt.id });
      expect(wtInfo.pinned).toBeUndefined();

      const wsRow = host.db.client
        .select()
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_keep")))
        .get()!;
      expect(wsRow.state).toBe("retained");
    } finally {
      await host.close();
      await home.cleanup();
      await repo.cleanup();
    }
  });

  test("policy 'always' overrides mission default, removes unlanded managed worktree, respects foreign pins, and never touches inherit checkout", async () => {
    const repo = await tempHome();
    const home = await tempHome();
    initGitRepo(repo.path);

    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(git({ cleanup: false }));
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "always-repo",
          local: repo.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      // Launch with "keep", override with "always" at cancel time!
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_git", rev: 1 },
        profile: "standard",
        goal: "Always cleanup override test",
        cleanup: "keep",
        key: "l-always",
      });

      // 1. Unlanded + dirty worktree -> removed under "always"!
      const wtUnlanded = await host.call(gitWorktreeCreate, {
        repo: repo.path,
        base: "main",
        description: "unlanded disposable tree",
        holder: `swarm:${mission}:ws_disp`,
      });
      writeFileSync(join(wtUnlanded.path, "scratch.txt"), "disposable\n");
      runGit(wtUnlanded.path, ["add", "scratch.txt"]);
      runGit(wtUnlanded.path, ["commit", "-m", "Unlanded commit"]);
      writeFileSync(join(wtUnlanded.path, "dirty.txt"), "uncommitted\n");
      registerManagedWorkspace(host, {
        mission,
        id: "ws_disp",
        treeId: wtUnlanded.id,
        path: wtUnlanded.path,
        holder: `swarm:${mission}:ws_disp`,
        landedRef: null,
      });

      // 2. Worktree also pinned by an external holder -> retained as "retained"!
      const wtPinned = await host.call(gitWorktreeCreate, {
        repo: repo.path,
        base: "main",
        description: "externally pinned tree",
        holder: `swarm:${mission}:ws_pinned`,
      });
      await host.call(gitWorktreePin, { id: wtPinned.id, holder: "external-inspector" });
      registerManagedWorkspace(host, {
        mission,
        id: "ws_pinned",
        treeId: wtPinned.id,
        path: wtPinned.path,
        holder: `swarm:${mission}:ws_pinned`,
        landedRef: null,
      });

      const st = await host.call(swarmStatus, { mission });
      const cancelled = await host.call(swarmCancel, {
        mission,
        key: "cancel-always",
        expectedRev: st.rev,
        reason: "Force cleanup",
        cleanup: "always",
      });

      expect(cancelled.removedWorktrees).toEqual([wtUnlanded.id]);
      expect(existsSync(wtUnlanded.path)).toBe(false);
      expect(existsSync(wtPinned.path)).toBe(true);
      // Original inherit checkout is NEVER touched!
      expect(existsSync(join(repo.path, "README.md"))).toBe(true);

      const dispRow = host.db.client
        .select()
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_disp")))
        .get()!;
      expect(dispRow.state).toBe("removed");

      const pinnedRow = host.db.client
        .select()
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_pinned")))
        .get()!;
      expect(pinnedRow.state).toBe("retained");
    } finally {
      await host.close();
      await home.cleanup();
      await repo.cleanup();
    }
  });

  test("falls back gracefully to legacy git.worktree.get + git.worktree.unpin when git.worktree.cleanup is unregistered", async () => {
    const home = await tempHome();
    const unpinned: Array<{ id: string; holder: string }> = [];

    const legacyGitMock = plugin("legacy-git-mock", (api) => {
      api.action(
        action(gitWorktreeGet, {
          effect: "read",
          recovery: "repeat",
          run(input) {
            return {
              id: input.id as never,
              description: "legacy worktree" as never,
              repo: home.path,
              path: join(home.path, input.id),
              branch: input.id,
              base: "main",
              baseSha: "0".repeat(40),
              dirty: false,
              aheadOfBase: 0,
              pinned: true as const,
              pinCount: 1,
            };
          },
        }),
      );
      api.action(
        action(gitWorktreeUnpin, {
          effect: "write",
          recovery: "repeat",
          run(input) {
            unpinned.push({ id: input.id, holder: input.holder });
            return { id: input.id as never, holder: input.holder, unpinned: true, pinCount: 0 };
          },
        }),
      );
    });

    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(legacyGitMock);
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "legacy-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_git", rev: 1 },
        profile: "standard",
        goal: "Legacy fallback cleanup test",
        key: "l-legacy",
      });

      registerManagedWorkspace(host, {
        mission,
        id: "ws_legacy_clean",
        treeId: "wt-aabbcc",
        path: join(home.path, "wt-aabbcc"),
        holder: `swarm:${mission}:ws_legacy_clean`,
        landedRef: "approval:legacy-1",
      });

      const st = await host.call(swarmStatus, { mission });
      const cancelled = await host.call(swarmCancel, {
        mission,
        key: "cancel-legacy",
        expectedRev: st.rev,
        reason: "Legacy cleanup",
      });

      expect(cancelled.removedWorktrees).toEqual([]);
      expect(unpinned).toEqual([{ id: "wt-aabbcc", holder: `swarm:${mission}:ws_legacy_clean` }]);

      const wsRow = host.db.client
        .select()
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_legacy_clean")))
        .get()!;
      expect(wsRow.state).toBe("retained");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
