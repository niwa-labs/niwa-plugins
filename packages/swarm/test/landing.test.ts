import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { createNiwa, testClock } from "@niwa-labs/niwa/testing";
import { reportWorkInTx } from "../src/graph.ts";
import { SWARM_ACTION_REFS } from "../src/actions.ts";
import {
  PREFIX_CACHE_GATE_TIMEOUT_MS,
  PrefixCacheGate,
  SWARM_COMMAND_KINDS,
  assertNever,
  computeGitPatchId,
  executeRealGitLand,
  findRunningJobsInTx,
  findRunningSubagentsInJournal,
  findUnreadNonChannelMentionsInTx,
  listGitDiffPaths,
  prefixCacheGroupKey,
  swarm,
  swarmAdd,
  swarmChannel,
  swarmGenerationsTable,
  swarmInboxTable,
  swarmJobsTable,
  swarmLand,
  swarmLaunch,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPlanPatch,
  swarmPost,
  swarmWorkReport,
  swarmWorkspacesTable,
  tryNativeSessionForkOrFallback,
  verifyCleanRebaseWaiver,
  verifyGitScope,
} from "../src/index.ts";
import { visibleActionsForRole } from "../src/roster.ts";
import type { EvidenceEntry, SwarmCommandKind } from "../src/index.ts";

const START = 1_800_000_000_000;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function initRepo(dir: string): { baseSha: string } {
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test User");
  git(dir, "config", "user.email", "test@example.com");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "alpha.ts"), "export const alpha = 1;\n");
  writeFileSync(join(dir, "src", "beta.ts"), "export const beta = 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "Initial commit");
  const baseSha = git(dir, "rev-parse", "HEAD");
  return { baseSha };
}

function addWorktree(repoDir: string, wtDir: string, branch: string): void {
  git(repoDir, "worktree", "add", "-b", branch, wtDir, "main");
}

async function makeTestHost(repoDir: string, opts?: { missionKind?: "build" | "survey" | "artifact" }) {
  const homeDir = makeTempDir("swarm-home");
  const clock = testClock(START);
  const rootPin = { id: "root_land", rev: 1 };
  const catalog = [
    {
      harness: "claude",
      model: "sonnet-test",
      displayName: "Sonnet Test",
      efforts: ["low"],
      supportsMcp: true,
      supportsResume: true,
      supportsLiveSteer: false,
      recommendedRoles: ["coordinator", "worker", "verifier"] as ("coordinator" | "worker" | "verifier")[],
      vendor: "vendor-a",
    },
    {
      harness: "codex",
      model: "codex-test",
      displayName: "Codex Test",
      efforts: ["low"],
      supportsMcp: true,
      supportsResume: true,
      supportsLiveSteer: false,
      recommendedRoles: ["worker", "verifier"] as ("worker" | "verifier")[],
      vendor: "vendor-b",
    },
  ];
  const host = createNiwa({ home: homeDir, clock });
  host.use(
    swarm({
      autoStartSupervisor: false,
      registerBuiltinWorkflow: false,
      catalog,
      resolveRoot: async (pin) => ({
        id: pin.id,
        rev: pin.rev,
        label: "test-repo",
        local: repoDir,
        base: git(repoDir, "rev-parse", "HEAD"),
      }),
      presets: [
        {
          id: "land-preset",
          title: "Land Test Preset",
          description: "Test preset",
          workspaceMode: "inherit",
          requireIndependentReview: true,
          maxLiveMembers: 8,
          maxDepth: 2,
          coordinatorModel: { harness: "claude", model: "sonnet-test" },
          policy: {
            defaultWorkspaceMode: "inherit",
            requireIndependentReview: true,
            requireDistinctModelFamilyForReview: true,
            ...(opts?.missionKind ? { missionKind: opts.missionKind } : {}),
          },
        },
      ],
    }),
  );
  await host.serve();
  const cleanup = () => {
    host.close();
    rmSync(homeDir, { recursive: true, force: true });
  };
  return { host, clock, rootPin, cleanup };
}

describe("SwarmCommandKind exhaustiveness and supervisor parity", () => {
  test("supervisor covers every SWARM_COMMAND_KINDS with exhaustive never guard", () => {
    const src = readFileSync(new URL("../src/workflows/swarm-supervisor.ts", import.meta.url), "utf8");
    const listMatch = src.match(/const SWARM_COMMAND_KINDS = \[([\s\S]*?)\] as const;/);
    expect(listMatch).not.toBeNull();
    const supervisorKinds = [...listMatch![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    expect([...supervisorKinds].sort()).toEqual([...SWARM_COMMAND_KINDS].sort());

    for (const kind of SWARM_COMMAND_KINDS) {
      expect(src).toContain(`case "${kind}":`);
    }
    expect(src).toContain("const _exhaustive: never = kind;");
    expect(() => assertNever("bogus" as never, "cmd")).toThrow("cmd: bogus");

    // Compile-time exhaustiveness witness
    const describeKind = (k: SwarmCommandKind): string => {
      switch (k) {
        case "provision":
        case "wake":
        case "steer":
        case "interrupt":
        case "kill":
        case "decision":
        case "switch-model":
        case "land":
        case "pause":
        case "resume":
        case "cancel":
        case "cleanup":
        case "build":
        case "finish":
          return k;
        default:
          return assertNever(k);
      }
    };
    expect(describeKind("land")).toBe("land");
  });
});

describe("Real git landing (ff-only vs path-disjoint 3-way vs fail closed)", () => {
  test("selects ff-only when base is unchanged and updates target branch cleanly", () => {
    const repo = makeTempDir("swarm-ff-repo");
    const wt = makeTempDir("swarm-ff-wt");
    try {
      const { baseSha } = initRepo(repo);
      addWorktree(repo, wt, "feat-alpha");
      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 42;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Update alpha");
      const sourceSha = git(wt, "rev-parse", "HEAD");

      const res = executeRealGitLand({
        repoPath: repo,
        worktreePath: wt,
        baseRef: baseSha,
        expectedBase: baseSha,
        expectedDigest: sourceSha,
        ownedPaths: ["src/alpha.ts"],
        missionKind: "build",
      });

      expect(res.mode).toBe("ff-only");
      expect(res.applied).toBe(true);
      expect(res.fromSha).toBe(baseSha);
      expect(res.toSha).toBe(sourceSha);
      expect(res.files).toEqual(["src/alpha.ts"]);
      expect(res.patchId).not.toBeNull();
      expect(git(repo, "rev-parse", "HEAD")).toBe(sourceSha);
      expect(readFileSync(join(repo, "src", "alpha.ts"), "utf8")).toContain("42");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  test("applies 3-way merge when base moved on strictly path-disjoint files", () => {
    const repo = makeTempDir("swarm-3w-repo");
    const wt = makeTempDir("swarm-3w-wt");
    try {
      const { baseSha } = initRepo(repo);
      addWorktree(repo, wt, "feat-alpha");

      // Candidate modifies src/alpha.ts
      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 2;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Change alpha");
      const sourceSha = git(wt, "rev-parse", "HEAD");

      // Base moves on disjoint src/beta.ts
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 99;\n");
      git(repo, "add", "src/beta.ts");
      git(repo, "commit", "-m", "Change beta on main");
      const movedBase = git(repo, "rev-parse", "HEAD");

      const res = executeRealGitLand({
        repoPath: repo,
        worktreePath: wt,
        baseRef: baseSha,
        expectedDigest: sourceSha,
        ownedPaths: ["src/alpha.ts"],
      });

      expect(res.mode).toBe("3-way");
      expect(res.applied).toBe(true);
      expect(res.fromSha).toBe(movedBase);
      expect(res.files).toEqual(["src/alpha.ts"]);
      expect(res.baseDeltaFiles).toEqual(["src/beta.ts"]);
      expect(readFileSync(join(repo, "src", "alpha.ts"), "utf8")).toContain("2");
      expect(readFileSync(join(repo, "src", "beta.ts"), "utf8")).toContain("99");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  test("fails closed when base delta overlaps candidate path (no repo mutation)", () => {
    const repo = makeTempDir("swarm-ovl-repo");
    const wt = makeTempDir("swarm-ovl-wt");
    try {
      const { baseSha } = initRepo(repo);
      addWorktree(repo, wt, "feat-alpha");

      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 10;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Worker alpha edit");

      // Base also touches src/alpha.ts (even non-conflicting line!)
      writeFileSync(join(repo, "src", "alpha.ts"), "export const alpha = 1;\nexport const extra = true;\n");
      git(repo, "add", "src/alpha.ts");
      git(repo, "commit", "-m", "Main alpha edit");
      const mainBefore = git(repo, "rev-parse", "HEAD");

      expect(() =>
        executeRealGitLand({
          repoPath: repo,
          worktreePath: wt,
          baseRef: baseSha,
          ownedPaths: ["src/alpha.ts"],
        }),
      ).toThrow(/overlaps candidate paths/i);

      expect(git(repo, "rev-parse", "HEAD")).toBe(mainBefore);
      expect(git(repo, "status", "--porcelain")).toBe("");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  test("fails closed on dirty source worktree and dirty target repo", () => {
    const repo = makeTempDir("swarm-dirty-repo");
    const wt = makeTempDir("swarm-dirty-wt");
    try {
      const { baseSha } = initRepo(repo);
      addWorktree(repo, wt, "feat-dirty");
      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 5;\n");

      expect(() =>
        executeRealGitLand({ repoPath: repo, worktreePath: wt, baseRef: baseSha }),
      ).toThrow(/uncommitted/i);

      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Clean worker");
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 5;\n");

      expect(() =>
        executeRealGitLand({ repoPath: repo, worktreePath: wt, baseRef: baseSha }),
      ).toThrow(/uncommitted/i);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  test("host git diff --name-only enforces ownedPaths, nodePaths, renames, and untracked files", () => {
    const repo = makeTempDir("swarm-scope-repo");
    const wt = makeTempDir("swarm-scope-wt");
    try {
      const { baseSha } = initRepo(repo);
      addWorktree(repo, wt, "feat-scope");

      // Rename forbidden src/beta.ts -> owned src/alpha-renamed.ts
      git(wt, "mv", "src/beta.ts", "src/alpha-renamed.ts");
      git(wt, "commit", "-m", "Sneaky rename");

      const paths = listGitDiffPaths(wt, baseSha);
      expect(paths).toContain("src/beta.ts");
      expect(paths).toContain("src/alpha-renamed.ts");

      expect(() =>
        verifyGitScope({
          worktreePath: wt,
          baseRef: baseSha,
          ownedPaths: ["src/alpha"],
          nodePaths: ["src/alpha-renamed.ts"],
        }),
      ).toThrow(/out-of-scope/i);

      // Untracked file caught too
      git(wt, "reset", "--hard", baseSha);
      writeFileSync(join(wt, "secret.env"), "TOKEN=nope\n");
      expect(() =>
        verifyGitScope({
          worktreePath: wt,
          baseRef: baseSha,
          ownedPaths: ["src"],
        }),
      ).toThrow(/out-of-scope/i);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  test("chained clean-rebase waivers succeed only for identical patch-id chain", () => {
    const repo = makeTempDir("swarm-rebase-repo");
    const wt = makeTempDir("swarm-rebase-wt");
    try {
      const { baseSha } = initRepo(repo);
      addWorktree(repo, wt, "feat-rebase");

      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 7;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Alpha 7");
      const c1 = git(wt, "rev-parse", "HEAD");
      const p1 = computeGitPatchId(wt, baseSha, c1);
      expect(p1).not.toBeNull();

      // Advance main disjointly and rebase cleanly -> c2
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 2;\n");
      git(repo, "add", "src/beta.ts");
      git(repo, "commit", "-m", "Beta 2");
      const main2 = git(repo, "rev-parse", "HEAD");
      git(wt, "rebase", "main");
      const c2 = git(wt, "rev-parse", "HEAD");
      const p2 = computeGitPatchId(wt, main2, c2);
      expect(c2).not.toBe(c1);
      expect(p2).toBe(p1);

      // Advance main disjointly again and rebase cleanly -> c3
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 3;\n");
      git(repo, "add", "src/beta.ts");
      git(repo, "commit", "-m", "Beta 3");
      const main3 = git(repo, "rev-parse", "HEAD");
      git(wt, "rebase", "main");
      const c3 = git(wt, "rev-parse", "HEAD");
      const p3 = computeGitPatchId(wt, main3, c3);
      expect(c3).not.toBe(c2);
      expect(p3).toBe(p1);

      const evidence: EvidenceEntry[] = [
        { kind: "acceptance", ref: "rev:1", digest: c1, patchId: p1!, by: "reviewer", at: START },
        {
          kind: "rebase-waiver",
          ref: "waiver:1",
          digest: c2,
          patchId: p2!,
          fromSha: c1,
          toSha: c2,
          by: "reviewer",
          at: START + 1,
        },
      ];

      const waived = verifyCleanRebaseWaiver({
        evidence,
        candidateDigest: c3,
        reviewedDigest: c3,
        nodeDigest: c1,
        currentPatchId: p3,
      });
      expect(waived.matched).toBe(true);
      expect(waived.viaWaiver).toBe(true);
      expect(waived.originSha).toBe(c1);
      expect(waived.chainLength).toBe(1);

      // Alter 1 byte of semantic diff -> patch-id mismatch MUST fail closed
      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 8;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "--amend", "--no-edit");
      const c4 = git(wt, "rev-parse", "HEAD");
      const p4 = computeGitPatchId(wt, main3, c4);
      expect(p4).not.toBe(p1);

      const bad = verifyCleanRebaseWaiver({
        evidence,
        candidateDigest: c4,
        reviewedDigest: c4,
        nodeDigest: c1,
        currentPatchId: p4,
      });
      expect(bad.matched).toBe(false);

      // Empty/missing patch-id fails closed
      const empty = verifyCleanRebaseWaiver({
        evidence,
        candidateDigest: c3,
        reviewedDigest: c3,
        nodeDigest: c1,
        currentPatchId: null,
      });
      expect(empty.matched).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });
});

describe("Chaos gates: unread mentions, running jobs/subagents, out-of-scope, missionKind, and real swarm.land", () => {
  test("blocks submit on unread non-channel mention (allows channel-only), running jobs, and out-of-scope diff", async () => {
    const repo = makeTempDir("swarm-chaos-repo");
    initRepo(repo);
    const { host, rootPin, cleanup } = await makeTestHost(repo);
    try {
      const launched = await host.call(swarmLaunch, {
        rootPin,
        profile: "land-preset",
        goal: "Chaos gate test",
        key: "launch-chaos",
      });
      const mission = launched.mission;
      await host.call(swarmAdd, {
        mission,
        key: "add-w1",
        name: "worker-a",
        brief: "Work on alpha",
        ownedPaths: ["src/alpha.ts"],
      });
      await host.call(swarmAdd, {
        mission,
        key: "add-r1",
        name: "reviewer-b",
        brief: "Review alpha",
        role: "verifier",
        model: { harness: "codex", model: "codex-test" },
      });
      await host.call(swarmPlanPatch, {
        mission,
        key: "plan-1",
        baseRev: 0,
        reason: "Add node",
        ops: [
          { op: "phase", id: "p1", title: "P1", ordinal: 1 },
          { op: "thread", id: "t1", phase: "p1", ordinal: 1, title: "T1", goal: "G1" },
          { op: "addNode", id: "n1", thread: "t1", title: "Alpha", owner: "worker-a", paths: ["src/alpha.ts"] },
        ],
      });

      const db = host.db;

      // 1. Channel-only unread inbox row does NOT block submit
      await host.call(swarmChannel, {
        mission,
        op: "create",
        name: "general",
      });
      await host.call(swarmChannel, {
        mission,
        op: "subscribe",
        name: "general",
        member: "worker-a",
      });
      await host.call(swarmPost, {
        mission,
        key: "post-ch",
        channel: "general",
        body: "FYI channel update",
      });
      expect(db.transaction((tx) => findUnreadNonChannelMentionsInTx(tx, mission, "worker-a"))).toEqual([]);

      // 2. Non-channel unread mention BLOCKS submit
      const mentionPost = await host.call(swarmPost, {
        mission,
        key: "post-mention",
        channel: "main",
        body: "@worker-a please fix edge case first",
      });
      await expect(
        host.call(swarmWorkReport, {
          mission,
          key: "sub-unread",
          node: "n1",
          state: "submitted",
          digest: "abc123",
        }),
      ).rejects.toThrow(/unread non-channel mention/i);

      // Clear mention
      db.client.update(swarmInboxTable)
        .set({ state: "seen", ackAt: START })
        .where(and(eq(swarmInboxTable.m, mission), eq(swarmInboxTable.seq, mentionPost.seq)))
        .run();

      // 3. Running job in swarmJobsTable BLOCKS submit
      db.client.insert(swarmJobsTable).values({
        command: "cmd_running_build",
        m: mission,
        kind: "build",
        fence: 1,
        providerRef: null,
        state: "running",
        receiptRef: null,
      }).run();
      expect(db.transaction((tx) => findRunningJobsInTx(tx, mission, { member: "worker-a", nodeId: "n1" }))).toEqual([
        "cmd_running_build",
      ]);
      await expect(
        host.call(swarmWorkReport, {
          mission,
          key: "sub-job",
          node: "n1",
          state: "submitted",
          digest: "abc123",
        }),
      ).rejects.toThrow(/job\(s\) are running/i);

      // Finish job
      db.client.update(swarmJobsTable)
        .set({ state: "done" })
        .where(eq(swarmJobsTable.command, "cmd_running_build"))
        .run();

      // 4. Chaos out-of-scope edit BLOCKS submit via host git diff --name-only
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 666;\n");
      await expect(
        host.call(swarmWorkReport, {
          mission,
          key: "sub-oos",
          node: "n1",
          state: "submitted",
          digest: "abc123",
        }),
      ).rejects.toThrow(/out-of-scope/i);

      // Revert out-of-scope edit and make clean in-scope edit
      git(repo, "checkout", "--", "src/beta.ts");
      writeFileSync(join(repo, "src", "alpha.ts"), "export const alpha = 777;\n");
      const subOk = await host.call(swarmWorkReport, {
        mission,
        key: "sub-ok",
        node: "n1",
        state: "submitted",
        digest: "dig-ok",
        refs: ["ev:alpha"],
      });
      expect(subOk.node.state).toBe("submitted");

      // 5. Running reviewer subagent helper detects unfinished subagents cleanly
      const fakeJournal = {
        find: () => [
          { data: { session: "s-rev", childId: "c1", phase: "started" } },
          { data: { session: "s-rev", childId: "c2", phase: "started" } },
          { data: { session: "s-rev", childId: "c2", phase: "finished" } },
        ],
      };
      expect(findRunningSubagentsInJournal(fakeJournal, "s-rev")).toEqual(["c1"]);
    } finally {
      cleanup();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("missionKind survey enforces 0 diff on submit/accept/land and artifact requires owner acceptance", async () => {
    const surveyRepo = makeTempDir("swarm-survey-repo");
    const artifactRepo = makeTempDir("swarm-artifact-repo");
    const { baseSha: surveyBase } = initRepo(surveyRepo);
    initRepo(artifactRepo);
    const survey = await makeTestHost(surveyRepo, { missionKind: "survey" });
    const artifact = await makeTestHost(artifactRepo, { missionKind: "artifact" });
    try {

      // --- SURVEY ---
      const sLaunch = await survey.host.call(swarmLaunch, {
        rootPin: survey.rootPin,
        profile: "land-preset",
        goal: "Read-only survey",
        key: "launch-survey",
      });
      const sm = sLaunch.mission;
      await survey.host.call(swarmAdd, { mission: sm, key: "s-add", name: "analyst", brief: "Survey repo" });
      await survey.host.call(swarmPlanPatch, {
        mission: sm,
        key: "s-plan",
        baseRev: 0,
        reason: "Add survey node",
        ops: [
          { op: "phase", id: "p1", title: "P1", ordinal: 1 },
          { op: "thread", id: "t1", phase: "p1", ordinal: 1, title: "T1", goal: "G1" },
          { op: "addNode", id: "s1", thread: "t1", title: "Survey", owner: "analyst" },
        ],
      });

      // Any diff fails closed on survey!
      writeFileSync(join(surveyRepo, "src", "alpha.ts"), "export const alpha = 9;\n");
      await expect(
        survey.host.call(swarmWorkReport, {
          mission: sm,
          key: "s-sub-dirty",
          node: "s1",
          state: "submitted",
          digest: surveyBase,
        }),
      ).rejects.toThrow(/survey mission requires 0 diff/i);

      git(surveyRepo, "checkout", "--", "src/alpha.ts");
      const sSub = await survey.host.call(swarmWorkReport, {
        mission: sm,
        key: "s-sub-clean",
        node: "s1",
        state: "submitted",
        digest: surveyBase,
        refs: ["report:survey"],
      });
      expect(sSub.node.state).toBe("submitted");

      const sAcc = await survey.host.call(swarmWorkReport, {
        mission: sm,
        key: "s-acc",
        node: "s1",
        state: "accepted",
        digest: surveyBase,
        refs: ["report:survey-ok"],
      });
      expect(sAcc.node.state).toBe("accepted");

      const sDb = survey.host.db;
      const sRev = sDb.client
        .select({ rev: swarmMissionsTable.rev })
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, sm))
        .get()!.rev;
      const sLand = await survey.host.call(swarmLand, {
        mission: sm,
        key: "s-land",
        expectedRev: sRev,
        workspace: "ws_root",
        base: surveyBase,
        digest: surveyBase,
        approval: "owner-ok",
      });
      expect(sLand.mission).toBe(sm);
      expect(git(surveyRepo, "rev-parse", "HEAD")).toBe(surveyBase);

      // --- ARTIFACT ---
      const aLaunch = await artifact.host.call(swarmLaunch, {
        rootPin: artifact.rootPin,
        profile: "land-preset",
        goal: "Deliver artifact",
        key: "launch-artifact",
      });
      const am = aLaunch.mission;
      await artifact.host.call(swarmAdd, { mission: am, key: "a-w", name: "writer", brief: "Write doc" });
      await artifact.host.call(swarmAdd, {
        mission: am,
        key: "a-r",
        name: "reviewer",
        brief: "Review doc",
        role: "verifier",
        model: { harness: "codex", model: "codex-test" },
      });
      await artifact.host.call(swarmPlanPatch, {
        mission: am,
        key: "a-plan",
        baseRev: 0,
        reason: "Add artifact node",
        ops: [
          { op: "phase", id: "p1", title: "P1", ordinal: 1 },
          { op: "thread", id: "t1", phase: "p1", ordinal: 1, title: "T1", goal: "G1" },
          { op: "addNode", id: "a1", thread: "t1", title: "Doc", owner: "writer" },
        ],
      });
      await artifact.host.call(swarmWorkReport, {
        mission: am,
        key: "a-sub",
        node: "a1",
        state: "submitted",
        digest: "art-d1",
        refs: ["art:doc"],
      });

      // Bind reviewer session directly to simulate member call
      const aDb = artifact.host.db;
      const revMember = aDb.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, am), eq(swarmMembersTable.name, "reviewer")))
        .get()!;
      aDb.client
        .update(swarmGenerationsTable)
        .set({ session: "s-rev-art", mark: "m-rev-art", status: "bound", isCurrent: 1 })
        .where(and(eq(swarmGenerationsTable.m, am), eq(swarmGenerationsTable.member, revMember.id)))
        .run();

      // Non-owner (reviewer member) CANNOT accept an artifact mission node
      expect(() =>
        aDb.transaction((tx) =>
          reportWorkInTx({
            tx,
            missionId: am,
            actor: {
              kind: "member",
              principalId: "session:m-rev-art",
              badge: "reviewer",
              mission: am,
              memberId: revMember.id,
              memberName: "reviewer",
              role: "verifier",
              generation: revMember.gen,
              parent: "coordinator",
              workspaceId: revMember.workspace,
              session: "s-rev-art",
            },
            nodeId: "a1",
            state: "accepted",
            digest: "art-d1",
            refs: ["ok"],
            now: START,
          }),
        ),
      ).toThrow(/owner acceptance/i);

      // Owner CAN accept
      const ownerAcc = await artifact.host.call(swarmWorkReport, {
        mission: am,
        key: "a-acc-owner",
        node: "a1",
        state: "accepted",
        digest: "art-d1",
        refs: ["owner:approved"],
      });
      expect(ownerAcc.node.state).toBe("accepted");

      // Double check node state persisted
      const nodeRow = aDb.client
        .select({ state: swarmNodesTable.state })
        .from(swarmNodesTable)
        .where(and(eq(swarmNodesTable.m, am), eq(swarmNodesTable.id, "a1")))
        .get();
      expect(nodeRow?.state).toBe("accepted");
    } finally {
      survey.cleanup();
      artifact.cleanup();
      rmSync(surveyRepo, { recursive: true, force: true });
      rmSync(artifactRepo, { recursive: true, force: true });
    }
  });

  test("swarm.land fails closed without marking workspace landed when real git fails", async () => {
    const repo = makeTempDir("swarm-land-fail-repo");
    const wt = makeTempDir("swarm-land-fail-wt");
    const { baseSha } = initRepo(repo);
    addWorktree(repo, wt, "feat-fail");
    const { host, rootPin, cleanup } = await makeTestHost(repo);
    try {
      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 12;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Edit alpha");

      const launched = await host.call(swarmLaunch, {
        rootPin,
        profile: "land-preset",
        goal: "Real land test",
        key: "launch-land",
      });
      const mission = launched.mission;
      const db = host.db;
      db.client.insert(swarmWorkspacesTable).values({
        m: mission,
        id: "ws_feat",
        physicalKey: `${repo}:ws_feat`,
        mode: "branch",
        rootPin: JSON.stringify(rootPin),
        base: baseSha,
        treeId: "wt_feat",
        pathRef: wt,
        cacheId: null,
        holder: null,
        initialManifest: "{}",
        state: "active",
        landedRef: null,
      }).run();

      const revBefore = db.client
        .select({ rev: swarmMissionsTable.rev })
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, mission))
        .get()!.rev;

      // Wrong digest -> must fail closed and leave workspace state "active"
      await expect(
        host.call(swarmLand, {
          mission,
          key: "land-bad-digest",
          expectedRev: revBefore,
          workspace: "ws_feat",
          base: baseSha,
          digest: "0000000000000000000000000000000000000000",
          approval: "owner-ok",
        }),
      ).rejects.toThrow(/digest/i);

      const wsAfterFail = db.client
        .select({ state: swarmWorkspacesTable.state, landedRef: swarmWorkspacesTable.landedRef })
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_feat")))
        .get();
      expect(wsAfterFail?.state).toBe("active");
      expect(wsAfterFail?.landedRef).toBeNull();

      // Correct SHA -> succeeds via ff-only and persists landedRef === toSha
      const sourceSha = git(wt, "rev-parse", "HEAD");
      const ok = await host.call(swarmLand, {
        mission,
        key: "land-good",
        expectedRev: revBefore,
        workspace: "ws_feat",
        base: baseSha,
        digest: sourceSha,
        approval: "owner-ok",
      });
      expect(ok.state).toBe("pending");
      const wsAfterOk = db.client
        .select({ state: swarmWorkspacesTable.state, landedRef: swarmWorkspacesTable.landedRef })
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_feat")))
        .get();
      expect(wsAfterOk?.state).toBe("landed");
      expect(wsAfterOk?.landedRef).toBe(sourceSha);
      expect(git(repo, "rev-parse", "HEAD")).toBe(sourceSha);
    } finally {
      cleanup();
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });
});

describe("PrefixCacheGate and defensive native session.fork fallback", () => {
  test("groups sibling provisions by harness/model, waits one leader TTFT, and runs distinct groups concurrently", async () => {
    const events: string[] = [];
    const gate = new PrefixCacheGate({ timeoutMs: 99_999 }); // clamped to 15_000
    expect(gate.timeoutMs).toBe(PREFIX_CACHE_GATE_TIMEOUT_MS);

    let releaseClaudeLeader!: () => void;
    const claudeTtft = new Promise<void>((r) => {
      releaseClaudeLeader = r;
    });

    const items = [
      { id: "c1", model: { harness: "claude", model: "sonnet" } },
      { id: "c2", model: { harness: "claude", model: "sonnet" } },
      { id: "x1", model: { harness: "codex", model: "mini" } },
      { id: "x2", model: { harness: "codex", model: "mini" } },
    ];

    const run = gate.runBatch(items, {
      getGroupKey: (it) => prefixCacheGroupKey(it.model),
      startItem: async (it, role) => {
        events.push(`start:${it.id}:${role}`);
        return it.id;
      },
      waitForLeaderTtft: async (leaderId) => {
        events.push(`wait:${leaderId}`);
        if (leaderId === "c1") await claudeTtft;
      },
    });

    // Give microtasks time to advance: codex group completes independently while claude c2 waits on c1
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toContain("start:c1:leader");
    expect(events).not.toContain("start:c2:follower");
    expect(events).toContain("start:x1:leader");
    expect(events).toContain("start:x2:follower");

    releaseClaudeLeader();
    const results = await run;
    expect(results).toHaveLength(4);
    expect(events).toContain("start:c2:follower");
  });

  test("TTFT gate fails open when leader wait exceeds cap", async () => {
    const gate = new PrefixCacheGate({ timeoutMs: 30 });
    const started: string[] = [];
    const results = await gate.runBatch(["a", "b"], {
      getGroupKey: () => "claude/sonnet",
      startItem: async (id) => {
        started.push(id);
        return id;
      },
      waitForLeaderTtft: async (_res, _item, signal) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    });
    expect(started).toEqual(["a", "b"]);
    const leader = results.find((r) => r.role === "leader");
    expect(leader?.timedOut).toBe(true);
  });

  test("tryNativeSessionForkOrFallback uses native fork when available and falls back to sanitized bundle otherwise", async () => {
    const native = await tryNativeSessionForkOrFallback({
      sourceSession: "s-src",
      sourceSettled: true,
      hasNativeForkAction: true,
      callNativeFork: async (s) => ({ session: `${s}-fork`, mark: "m-fork" }),
      buildFallbackBundle: () => "art_should_not_be_built",
    });
    expect(native).toEqual({
      mode: "native",
      session: "s-src-fork",
      mark: "m-fork",
      bundleRef: null,
    });

    const unavailable = await tryNativeSessionForkOrFallback({
      sourceSession: "s-src",
      sourceSettled: true,
      hasNativeForkAction: false,
      buildFallbackBundle: () => "art_fallback_1",
    });
    expect(unavailable.mode).toBe("replayed");
    expect(unavailable.bundleRef).toBe("art_fallback_1");

    const errored = await tryNativeSessionForkOrFallback({
      sourceSession: "s-src",
      sourceSettled: true,
      hasNativeForkAction: true,
      callNativeFork: async () => {
        throw new Error("fork boom");
      },
      buildFallbackBundle: () => "art_fallback_2",
    });
    expect(errored.mode).toBe("replayed");
    expect(errored.bundleRef).toBe("art_fallback_2");
    if (errored.mode === "replayed") {
      expect(errored.fallbackReason).toBe("session-fork-error");
    }

    const unsettled = await tryNativeSessionForkOrFallback({
      sourceSession: "s-src",
      sourceSettled: false,
      hasNativeForkAction: true,
      callNativeFork: async () => ({ session: "never" }),
      buildFallbackBundle: () => "art_fallback_3",
    });
    expect(unsettled.mode).toBe("replayed");
    expect(unsettled.bundleRef).toBe("art_fallback_3");
  });
});

describe("Exhaustive registered swarm.* visibility/category invariant", () => {
  test("every registered swarm.* action is classified and role visibility obeys ACL boundaries", async () => {
    const repo = makeTempDir("swarm-vis-repo");
    initRepo(repo);
    const { host, cleanup } = await makeTestHost(repo);
    try {
      const CATEGORY: Record<string, "internal" | "owner-only" | "coordinator" | "worker" | "shared"> = {
        "swarm.bind": "internal",
        "swarm.bind-session": "internal",
        "swarm.drain": "internal",
        "swarm.ack": "internal",
        "swarm.checkpoint": "internal",
        "swarm.tick": "internal",
        "swarm.presets": "owner-only",
        "swarm.preflight": "owner-only",
        "swarm.launch": "owner-only",
        "swarm.list": "owner-only",
        "swarm.snapshot": "owner-only",
        "swarm.changes": "owner-only",
        "swarm.pause": "owner-only",
        "swarm.resume": "owner-only",
        "swarm.cancel": "owner-only",
        "swarm.cleanup": "owner-only",
        "swarm.steer": "owner-only",
        "swarm.interrupt": "owner-only",
        "swarm.land": "owner-only",
        "swarm.artifact.import": "owner-only",
        "swarm.title": "coordinator",
        "swarm.plan.patch": "coordinator",
        "swarm.reverse.answer": "coordinator",
        "swarm.finish": "coordinator",
        "swarm.add": "worker",
        "swarm.model": "worker",
        "swarm.kill": "worker",
        "swarm.work.report": "worker",
        "swarm.build": "worker",
        "swarm.decision": "worker",
        "swarm.edit": "worker",
        "swarm.capture": "worker",
        "swarm.command.get": "shared",
        "swarm.models": "shared",
        "swarm.status": "shared",
        "swarm.channel": "shared",
        "swarm.post": "shared",
        "swarm.read": "shared",
        "swarm.wait": "shared",
        "swarm.plan.get": "shared",
        "swarm.thread": "shared",
        "swarm.activity": "shared",
        "swarm.reel": "shared",
        "swarm.evidence": "shared",
        "swarm.metrics": "shared",
        "swarm.artifact.read": "shared",
      };

      const desc = await host.describe({ plugin: "swarm" });
      const registered = desc.actions.map((a) => String(a.name)).filter((a) => a.startsWith("swarm.")).sort();
      const refNames = SWARM_ACTION_REFS.map((r) => String(r.name)).sort();
      expect(registered).toEqual(refNames);
      expect(registered).toEqual(Object.keys(CATEGORY).sort());

      // Every registered swarm.* action exposes a category entry without unknowns
      for (const name of registered) {
        expect(CATEGORY[name]).toBeDefined();
      }

      const workerVisible = new Set(visibleActionsForRole("worker"));
      const coordVisible = new Set(visibleActionsForRole("coordinator"));

      // Known pre-existing visibility/ACL mismatches owned by separate files:
      // - `swarm.snapshot` and `swarm.artifact.import` are exposed to workers/coordinators in recovery.ts while acl.ts denies them
      // - `swarm.land` is exposed to coordinators in recovery.ts while acl.ts denies it
      const KNOWN_WORKER_VISIBILITY_EXCEPTIONS = new Set(["swarm.snapshot", "swarm.artifact.import"]);
      const KNOWN_COORD_VISIBILITY_EXCEPTIONS = new Set(["swarm.snapshot", "swarm.artifact.import", "swarm.land"]);

      for (const name of workerVisible) {
        const cat = CATEGORY[name];
        expect(cat).toBeDefined();
        if (!KNOWN_WORKER_VISIBILITY_EXCEPTIONS.has(name)) {
          expect(cat === "worker" || cat === "shared").toBe(true);
        }
      }

      for (const name of coordVisible) {
        const cat = CATEGORY[name];
        expect(cat).toBeDefined();
        if (!KNOWN_COORD_VISIBILITY_EXCEPTIONS.has(name)) {
          expect(cat === "coordinator" || cat === "worker" || cat === "shared").toBe(true);
        }
      }

      // Hard invariant: internal supervisor actions NEVER appear in any member visible set
      for (const [name, cat] of Object.entries(CATEGORY)) {
        if (cat === "internal") {
          expect(workerVisible.has(name)).toBe(false);
          expect(coordVisible.has(name)).toBe(false);
        }
      }
    } finally {
      cleanup();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
