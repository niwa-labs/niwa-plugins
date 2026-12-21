import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { action, actionRef } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import {
  baseStack,
  createNiwa,
  eventually,
  fakeHarness,
  git as gitPlugin,
  openBoxes,
  sessions,
  testClock,
  workflow,
} from "@niwa-labs/niwa/testing";
import { workflowList } from "@niwa-labs/niwa/workflow/records";
import { z } from "zod";
import { WorktreeCreated, WorktreeId, WorktreePinned } from "@niwa-labs/niwa/git/records";
import { canonicalDigest } from "../src/external.ts";
import { reportWorkInTx } from "../src/graph.ts";
import { SWARM_ACTION_REFS } from "../src/actions.ts";
import type { SwarmCommandKind as SupervisorCommandKind } from "../src/workflows/swarm-supervisor.ts";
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
  swarmCommandsTable,
  swarmDrain,
  swarmGenerationsTable,
  swarmInboxTable,
  swarmJobsTable,
  swarmLand,
  swarmLandExec,
  swarmLaunch,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPlanPatch,
  swarmPost,
  swarmProvisionSession,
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
  test("supervisor stays standalone and covers every SWARM_COMMAND_KINDS with exhaustive never guard", () => {
    // Bidirectional compile-time equality between contracts.ts and standalone swarm-supervisor.ts.
    // Adding or removing a kind on either side fails `tsc --noEmit`.
    type AssertNever<T extends never> = T;
    type _MissingInSupervisor = AssertNever<Exclude<SwarmCommandKind, SupervisorCommandKind>>;
    type _ExtraInSupervisor = AssertNever<Exclude<SupervisorCommandKind, SwarmCommandKind>>;
    const _eqCheck: [_MissingInSupervisor, _ExtraInSupervisor] | null = null;
    expect(_eqCheck).toBeNull();

    const src = readFileSync(new URL("../src/workflows/swarm-supervisor.ts", import.meta.url), "utf8");
    // Niwa copies builtin workflow scripts into an isolated temp dir before typechecking,
    // so relative imports (even `import type`) fail TS2307.
    expect(src).not.toMatch(/from\s+["']\.\.?\//);
    const recordMatch = src.match(/const SWARM_COMMAND_KIND_RECORD: Record<SwarmCommandKind, true> = \{([\s\S]*?)\};/);
    expect(recordMatch).not.toBeNull();
    const supervisorKinds = [...recordMatch![1]!.matchAll(/(?:"([^"]+)"|([a-z][a-z0-9-]*))\s*:\s*true/g)].map(
      (m) => (m[1] ?? m[2])!,
    );
    expect([...supervisorKinds].sort()).toEqual([...SWARM_COMMAND_KINDS].sort());

    for (const kind of SWARM_COMMAND_KINDS) {
      expect(src).toContain(`case "${kind}":`);
    }
    expect(src).toContain("const _exhaustive: never = kind;");
    // PrefixCacheGate must NOT use session.activity (emits on user prompt echo before model output).
    expect(src).toContain('type: "session.tool.delta"');
    expect(src).toContain('type: "session.turn.settled"');
    expect(src).not.toContain('type: "session.activity"');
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
        targetRef: "main",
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
        targetRef: "main",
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
      // Confirm git diff vs moved target contains only candidate file, and vs pinned base contains both disjoint slices.
      expect(git(repo, "diff", "--name-only", `${movedBase}..${res.toSha}`).split("\n").sort()).toEqual([
        "src/alpha.ts",
      ]);
      expect(git(repo, "diff", "--name-only", `${baseSha}..${res.toSha}`).split("\n").sort()).toEqual([
        "src/alpha.ts",
        "src/beta.ts",
      ]);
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
          targetRef: "main",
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
        executeRealGitLand({ repoPath: repo, worktreePath: wt, baseRef: baseSha, targetRef: "main" }),
      ).toThrow(/uncommitted/i);

      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Clean worker");
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 5;\n");

      expect(() =>
        executeRealGitLand({ repoPath: repo, worktreePath: wt, baseRef: baseSha, targetRef: "main" }),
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

      // 1. Missing link in chain (c1 -> c2 exists, c2 -> c3 missing) MUST fail closed!
      const missingLinkEvidence: EvidenceEntry[] = [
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
      const missingLink = verifyCleanRebaseWaiver({
        evidence: missingLinkEvidence,
        candidateDigest: c3,
        reviewedDigest: c3,
        nodeDigest: c1,
        currentPatchId: p3,
      });
      expect(missingLink.matched).toBe(false);

      // 2. Unanchored reviewedDigest (candidateDigest !== reviewedDigest) MUST fail closed!
      const unanchored = verifyCleanRebaseWaiver({
        evidence: missingLinkEvidence,
        candidateDigest: c2,
        reviewedDigest: c3,
        nodeDigest: c1,
        currentPatchId: p2,
      });
      expect(unanchored.matched).toBe(false);

      // 3. Explicit unbroken chain (c1 -> c2 -> c3 with matching patch-id at every hop) succeeds with chainLength 2!
      const evidence: EvidenceEntry[] = [
        ...missingLinkEvidence,
        {
          kind: "rebase-waiver",
          ref: "waiver:2",
          digest: c3,
          patchId: p3!,
          fromSha: c2,
          toSha: c3,
          by: "reviewer",
          at: START + 2,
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
      expect(waived.chainLength).toBe(2);

      // 4. Broken mid-chain patch-id MUST fail closed!
      const brokenMidEvidence: EvidenceEntry[] = [
        { kind: "acceptance", ref: "rev:1", digest: c1, patchId: p1!, by: "reviewer", at: START },
        {
          kind: "rebase-waiver",
          ref: "waiver:1",
          digest: c2,
          patchId: "0".repeat(40),
          fromSha: c1,
          toSha: c2,
          by: "reviewer",
          at: START + 1,
        },
        {
          kind: "rebase-waiver",
          ref: "waiver:2",
          digest: c3,
          patchId: p3!,
          fromSha: c2,
          toSha: c3,
          by: "reviewer",
          at: START + 2,
        },
      ];
      expect(
        verifyCleanRebaseWaiver({
          evidence: brokenMidEvidence,
          candidateDigest: c3,
          reviewedDigest: c3,
          nodeDigest: c1,
          currentPatchId: p3,
        }).matched,
      ).toBe(false);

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

      // Failed intent is durably recorded with state "failed" before advancing to a new key
      const failedCmd = db.client
        .select({ state: swarmCommandsTable.state })
        .from(swarmCommandsTable)
        .where(and(eq(swarmCommandsTable.m, mission), eq(swarmCommandsTable.key, "land-bad-digest")))
        .get();
      expect(failedCmd?.state).toBe("failed");

      const revAfterFail = db.client
        .select({ rev: swarmMissionsTable.rev })
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, mission))
        .get()!.rev;

      // Correct SHA -> succeeds via ff-only and persists landedRef === toSha
      const sourceSha = git(wt, "rev-parse", "HEAD");
      const ok = await host.call(swarmLand, {
        mission,
        key: "land-good",
        expectedRev: revAfterFail,
        workspace: "ws_feat",
        base: baseSha,
        digest: sourceSha,
        approval: "owner-ok",
      });
      expect(ok.state).toBe("acknowledged");
      const wsAfterOk = db.client
        .select({ state: swarmWorkspacesTable.state, landedRef: swarmWorkspacesTable.landedRef })
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_feat")))
        .get();
      expect(wsAfterOk?.state).toBe("landed");
      expect(wsAfterOk?.landedRef).toBe(sourceSha);
      expect(git(repo, "rev-parse", "HEAD")).toBe(sourceSha);

      // Same key with identical parameters replays cleanly as acknowledged
      const replayOk = await host.call(swarmLand, {
        mission,
        key: "land-good",
        expectedRev: revAfterFail,
        workspace: "ws_feat",
        base: baseSha,
        digest: sourceSha,
        approval: "owner-ok",
      });
      expect(replayOk.command).toBe(ok.command);
      expect(replayOk.state).toBe("acknowledged");

      // Parameter-bound idempotency: same key with modified digest or approval MUST fail conflict!
      await expect(
        host.call(swarmLand, {
          mission,
          key: "land-good",
          expectedRev: revAfterFail,
          workspace: "ws_feat",
          base: baseSha,
          digest: "1111111111111111111111111111111111111111",
          approval: "owner-ok",
        }),
      ).rejects.toThrow(/different landing parameters/i);
      await expect(
        host.call(swarmLand, {
          mission,
          key: "land-good",
          expectedRev: revAfterFail,
          workspace: "ws_feat",
          base: baseSha,
          digest: sourceSha,
          approval: "different-approval",
        }),
      ).rejects.toThrow(/different landing parameters/i);
    } finally {
      cleanup();
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  test("refuses target branch mismatch and blocks accepting submitted A while HEAD is B", async () => {
    const repo = makeTempDir("swarm-target-ref-repo");
    const wt = makeTempDir("swarm-target-ref-wt");
    const { baseSha } = initRepo(repo);
    addWorktree(repo, wt, "feat-ab");
    const { host, rootPin, cleanup } = await makeTestHost(repo);
    try {
      // Create commit A and commit B on worktree
      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 100;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Commit A");
      const shaA = git(wt, "rev-parse", "HEAD");

      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 200;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Commit B");
      const shaB = git(wt, "rev-parse", "HEAD");

      // Checkout a DIFFERENT branch in target repo and attempt to land against `main`
      git(repo, "checkout", "-b", "other-branch");
      const otherSha = git(repo, "rev-parse", "HEAD");
      expect(() =>
        executeRealGitLand({
          repoPath: repo,
          worktreePath: wt,
          baseRef: "main",
          expectedDigest: shaB,
        }),
      ).toThrow(/expected branch "main"/i);
      // SHA-only baseRef with NO explicit targetRef MUST fail closed even on a branch sharing baseSha!
      expect(() =>
        executeRealGitLand({
          repoPath: repo,
          worktreePath: wt,
          baseRef: baseSha,
          expectedDigest: shaB,
        }),
      ).toThrow(/explicit pinned target branch/i);
      expect(git(repo, "rev-parse", "HEAD")).toBe(otherSha);
      git(repo, "checkout", "main");

      // Submit A while HEAD is A, then move HEAD to B -> accepting A/A MUST fail closed!
      git(wt, "reset", "--hard", shaA);
      const launched = await host.call(swarmLaunch, {
        rootPin,
        profile: "land-preset",
        goal: "Bind reviewed SHA to HEAD",
        key: "launch-ab",
      });
      const mission = launched.mission;
      await host.call(swarmAdd, { mission, key: "add-w", name: "writer", brief: "Write alpha", workspace: "inherit" });
      const db = host.db;
      db.client
        .update(swarmWorkspacesTable)
        .set({ pathRef: wt, base: baseSha, mode: "branch" })
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_root")))
        .run();
      await host.call(swarmPlanPatch, {
        mission,
        key: "p-ab",
        baseRev: 0,
        reason: "Add node",
        ops: [
          { op: "phase", id: "p1", title: "P1", ordinal: 1 },
          { op: "thread", id: "t1", phase: "p1", ordinal: 1, title: "T1", goal: "G1" },
          { op: "addNode", id: "n-ab", thread: "t1", title: "AB", owner: "writer", paths: ["src/alpha.ts"] },
        ],
      });
      const subA = await host.call(swarmWorkReport, {
        mission,
        key: "sub-a",
        node: "n-ab",
        state: "submitted",
        digest: shaA,
        refs: ["commit:a"],
      });
      expect(subA.node.state).toBe("submitted");

      // Now move workspace HEAD to commit B without re-submitting
      git(wt, "reset", "--hard", shaB);
      await expect(
        host.call(swarmWorkReport, {
          mission,
          key: "acc-a-while-b",
          node: "n-ab",
          state: "accepted",
          digest: shaA,
          refs: ["review:a"],
        }),
      ).rejects.toThrow(/does not match workspace HEAD/i);

      // Verify acceptance evidence was NOT polluted with B's patch-id
      const nodeRow = db.client
        .select({ state: swarmNodesTable.state, evidence: swarmNodesTable.evidence })
        .from(swarmNodesTable)
        .where(and(eq(swarmNodesTable.m, mission), eq(swarmNodesTable.id, "n-ab")))
        .get()!;
      expect(nodeRow.state).toBe("submitted");
      expect(JSON.parse(nodeRow.evidence).some((e: EvidenceEntry) => e.kind === "accepted")).toBe(false);
    } finally {
      cleanup();
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  test("recovers interrupted 3-way merge before commit and completed ref update without double-merge or aborting foreign merge", () => {
    const repo = makeTempDir("swarm-rec-repo");
    const wt = makeTempDir("swarm-rec-wt");
    const foreignWt = makeTempDir("swarm-rec-foreign");
    try {
      const { baseSha } = initRepo(repo);
      addWorktree(repo, wt, "feat-rec");
      addWorktree(repo, foreignWt, "feat-foreign");

      // Candidate modifies src/alpha.ts
      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 55;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Alpha 55");
      const sourceSha = git(wt, "rev-parse", "HEAD");

      // Foreign branch modifies src/beta.ts
      writeFileSync(join(foreignWt, "src", "beta.ts"), "export const beta = 44;\n");
      git(foreignWt, "add", "src/beta.ts");
      git(foreignWt, "commit", "-m", "Foreign beta");
      const foreignSha = git(foreignWt, "rev-parse", "HEAD");

      // Base moves disjointly on src/beta.ts
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 11;\n");
      git(repo, "add", "src/beta.ts");
      git(repo, "commit", "-m", "Main beta 11");
      const preMergeHead = git(repo, "rev-parse", "HEAD");

      // 1. Foreign MERGE_HEAD in progress MUST fail closed without aborting foreign merge!
      try {
        git(repo, "merge", "--no-commit", "--no-ff", foreignSha);
      } catch {
        // Expected conflict leaves MERGE_HEAD === foreignSha
      }
      expect(git(repo, "rev-parse", "MERGE_HEAD")).toBe(foreignSha);
      expect(() =>
        executeRealGitLand({
          repoPath: repo,
          worktreePath: wt,
          baseRef: baseSha,
          targetRef: "main",
          recoveryExpectedTargetSha: preMergeHead,
          expectedDigest: sourceSha,
        }),
      ).toThrow(/unresolved merge in progress/i);
      // Foreign MERGE_HEAD left untouched!
      expect(git(repo, "rev-parse", "MERGE_HEAD")).toBe(foreignSha);
      git(repo, "merge", "--abort");

      // 2. Interrupted 3-way merge BEFORE commit for THIS exact sourceSha -> recovers, aborts partial, re-merges cleanly!
      git(repo, "merge", "--no-commit", "--no-ff", sourceSha);
      expect(git(repo, "rev-parse", "MERGE_HEAD")).toBe(sourceSha);
      const recoveredPreCommit = executeRealGitLand({
        repoPath: repo,
        worktreePath: wt,
        baseRef: baseSha,
        targetRef: "main",
        recoveryExpectedTargetSha: preMergeHead,
        expectedDigest: sourceSha,
        ownedPaths: ["src/alpha.ts"],
      });
      expect(recoveredPreCommit.mode).toBe("3-way");
      expect(recoveredPreCommit.applied).toBe(true);
      const mergeCommitSha = git(repo, "rev-parse", "HEAD");
      expect(mergeCommitSha).not.toBe(preMergeHead);
      expect(readFileSync(join(repo, "src", "alpha.ts"), "utf8")).toContain("55");
      expect(readFileSync(join(repo, "src", "beta.ts"), "utf8")).toContain("11");

      // 3. Completed 3-way merge commit where SQLite receipt was lost -> reconciles idempotently without double-merge!
      const recoveredPostCommit = executeRealGitLand({
        repoPath: repo,
        worktreePath: wt,
        baseRef: baseSha,
        targetRef: "main",
        recoveryExpectedTargetSha: preMergeHead,
        expectedDigest: sourceSha,
      });
      expect(recoveredPostCommit.mode).toBe("3-way");
      expect(recoveredPostCommit.recovered).toBe(true);
      expect(recoveredPostCommit.toSha).toBe(mergeCommitSha);
      expect(git(repo, "rev-parse", "HEAD")).toBe(mergeCommitSha);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
      rmSync(foreignWt, { recursive: true, force: true });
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

  test("fenced swarm.provision-session never orphans on replay/CAS errors, is idempotent, and enforces distinct child identities", async () => {
    const repo = makeTempDir("swarm-fork-fence-repo");
    const homeDir = makeTempDir("swarm-fork-fence-home");
    const forkCalls: Array<{ session: string; operation?: string; cwd?: string; visible?: { actions?: string[] } }> = [];
    let forkCounter = 0;
    let returnParentSession = false;

    const fakeForkRef = actionRef("session.fork", {
      description: "Test native fork",
      input: z.strictObject({
        session: z.string(),
        operation: z.string().optional(),
        cwd: z.string().optional(),
        visible: z.strictObject({ actions: z.array(z.string()) }).optional(),
      }),
      output: z.strictObject({
        session: z.string(),
        mark: z.string().optional(),
      }),
    });

    const host = createNiwa({ home: homeDir, clock: testClock(START) });
    host.use(
      plugin("test-fork", (api) => {
        api.action(
          action(fakeForkRef, {
            effect: "write",
            recovery: "repeat-with-key",
            run(input) {
              forkCalls.push(input);
              if (returnParentSession) return { session: input.session, mark: "m-parent-dup" };
              forkCounter += 1;
              return { session: `s-child-${forkCounter}`, mark: `m-child-${forkCounter}` };
            },
          }),
        );
      }),
    );
    host.use(
      swarm({
        autoStartSupervisor: false,
        registerBuiltinWorkflow: false,
        catalog: [
          {
            harness: "claude",
            model: "sonnet-test",
            displayName: "Sonnet Test",
            efforts: ["low"],
            supportsMcp: true,
            supportsResume: true,
            supportsLiveSteer: false,
            recommendedRoles: ["coordinator", "worker", "verifier"],
            vendor: "vendor-a",
          },
        ],
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "fork-repo",
          local: repo,
          base: git(repo, "rev-parse", "HEAD"),
        }),
        presets: [
          {
            id: "fork-preset",
            title: "Fork Test",
            description: "Fork test",
            workspaceMode: "inherit",
            requireIndependentReview: true,
            maxLiveMembers: 8,
            maxDepth: 2,
            coordinatorModel: { harness: "claude", model: "sonnet-test" },
            policy: { defaultWorkspaceMode: "inherit", requireIndependentReview: true },
          },
        ],
      }),
    );
    try {
      initRepo(repo);
      await host.serve();
      const launched = await host.call(swarmLaunch, {
        rootPin: { id: "root_fork", rev: 1 },
        profile: "fork-preset",
        goal: "Fork fencing test",
        key: "launch-fork",
      });
      const mission = launched.mission;
      await host.call(swarmAdd, { mission, key: "add-parent", name: "parent", brief: "Parent worker" });

      // Mark parent settled with a bound session id
      const db = host.db;
      const parentRow = db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "parent")))
        .get()!;
      db.client
        .update(swarmMembersTable)
        .set({ state: "waiting" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.id, parentRow.id)))
        .run();
      db.client
        .update(swarmGenerationsTable)
        .set({ session: "s-parent-1", mark: "m-parent-1", status: "bound" })
        .where(and(eq(swarmGenerationsTable.m, mission), eq(swarmGenerationsTable.member, parentRow.id)))
        .run();

      // 1. Stale expectedRev MUST reject WITHOUT invoking session.fork
      await expect(
        host.call(swarmAdd, {
          mission,
          key: "add-stale",
          expectedRev: 9999,
          name: "child-stale",
          brief: "Should fail CAS",
          fork: "parent",
        }),
      ).rejects.toThrow(/revision mismatch/i);
      expect(forkCalls).toHaveLength(0);

      // 2. Invalid fork source MUST reject WITHOUT invoking session.fork
      await expect(
        host.call(swarmAdd, {
          mission,
          key: "add-invalid",
          name: "child-bad",
          brief: "Bad fork",
          fork: "no-such-member",
        }),
      ).rejects.toThrow(/does not exist/i);
      expect(forkCalls).toHaveLength(0);

      // 3. Valid sharded fork of 2 children STILL does NOT call session.fork during swarm.add
      const addRes = await host.call(swarmAdd, {
        mission,
        key: "add-children",
        name: "kid",
        brief: "Forked sibling",
        fork: "parent",
        n: 2,
      });
      expect(addRes.members).toHaveLength(2);
      expect(forkCalls).toHaveLength(0);

      // 4. Replaying identical swarm.add key creates ZERO extra calls or orphans
      const replayRes = await host.call(swarmAdd, {
        mission,
        key: "add-children",
        name: "kid",
        brief: "Forked sibling",
        fork: "parent",
        n: 2,
      });
      expect(replayRes.briefSeqs).toEqual(addRes.briefSeqs);
      expect(forkCalls).toHaveLength(0);

      // 5. Claim commands via swarm.drain and call fenced swarm.provision-session
      const drained = await host.call(swarmDrain, { mission, epoch: 1, limit: 16 });
      expect(drained.missionKind).toBe("build");
      const kidCmds = drained.commands.filter((c) => c.member === "kid-1" || c.member === "kid-2");
      expect(kidCmds).toHaveLength(2);

      // Stale fence rejected with zero fork call
      await expect(
        host.call(swarmProvisionSession, {
          mission,
          epoch: 1,
          id: kidCmds[0]!.id,
          fence: kidCmds[0]!.fence + 9,
        }),
      ).rejects.toThrow(/Inactive Swarm provision command/i);
      expect(forkCalls).toHaveLength(0);

      // Provision kid-1 twice -> idempotent, exactly 1 native fork call with child restrictions
      const first1 = await host.call(swarmProvisionSession, {
        mission,
        epoch: 1,
        id: kidCmds[0]!.id,
        fence: kidCmds[0]!.fence,
      });
      const first1Repeat = await host.call(swarmProvisionSession, {
        mission,
        epoch: 1,
        id: kidCmds[0]!.id,
        fence: kidCmds[0]!.fence,
      });
      expect(first1.mode).toBe("native");
      expect(first1.session).toBe("s-child-1");
      expect(first1Repeat).toEqual(first1);
      expect(forkCalls).toHaveLength(1);
      expect(forkCalls[0]!.operation).toBe(`${mission}:${kidCmds[0]!.id}:f${kidCmds[0]!.fence}:fork`);
      expect(forkCalls[0]!.visible?.actions).not.toContain("swarm.land");
      expect(forkCalls[0]!.visible?.actions).not.toContain("swarm.artifact.import");
      expect(forkCalls[0]!.visible?.actions).not.toContain("swarm.snapshot");

      // Provision kid-2 when provider wrongly returns parent session id -> rejected & safely falls back to bundle
      returnParentSession = true;
      const second = await host.call(swarmProvisionSession, {
        mission,
        epoch: 1,
        id: kidCmds[1]!.id,
        fence: kidCmds[1]!.fence,
      });
      expect(second.mode).toBe("replayed");
      expect(second.session).toBeNull();
      expect(second.bundleRef).not.toBeNull();
      expect(forkCalls).toHaveLength(2);
      expect(forkCalls[1]!.operation).not.toBe(forkCalls[0]!.operation);
      const kid2Cmd = db.client
        .select({ resultJson: swarmCommandsTable.resultJson })
        .from(swarmCommandsTable)
        .where(and(eq(swarmCommandsTable.m, mission), eq(swarmCommandsTable.id, kidCmds[1]!.id)))
        .get();
      expect(kid2Cmd?.resultJson).toContain('"replayed"');
    } finally {
      host.close();
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("fresh branch workspace native fork refuses root/unestablished paths and uses verified worktree cwd", async () => {
    const repo = makeTempDir("swarm-bfork-repo");
    const wt = makeTempDir("swarm-bfork-wt");
    const homeDir = makeTempDir("swarm-bfork-home");
    const forkCalls: Array<{ session: string; operation?: string; cwd?: string }> = [];
    const fakeForkRef = actionRef("session.fork", {
      description: "Test native fork",
      input: z.strictObject({
        session: z.string(),
        operation: z.string().optional(),
        cwd: z.string().optional(),
        visible: z.strictObject({ actions: z.array(z.string()) }).optional(),
      }),
      output: z.strictObject({ session: z.string(), mark: z.string().optional() }),
    });

    const host = createNiwa({ home: homeDir, clock: testClock(START) });
    host.use(
      plugin("test-bfork", (api) => {
        api.declare(WorktreeCreated, WorktreePinned);
        api.action(
          action(fakeForkRef, {
            effect: "write",
            recovery: "repeat-with-key",
            run(input) {
              forkCalls.push(input);
              return { session: `s-bfork-${forkCalls.length}`, mark: `m-bfork-${forkCalls.length}` };
            },
          }),
        );
        api.action(
          action(
            actionRef("test.emit-wt", {
              description: "Emit worktree created and pinned records",
              input: z.strictObject({ id: z.string(), path: z.string(), repo: z.string(), holder: z.string(), baseSha: z.string() }),
              output: z.strictObject({ ok: z.literal(true) }),
            }),
            {
              effect: "record",
              recovery: "repeat",
              run(input) {
                api.db.transaction((tx) => {
                  const wtId = WorktreeId.parse(input.id);
                  tx.emit(WorktreeCreated, {
                    id: wtId,
                    description: "branch wt",
                    repo: input.repo,
                    path: input.path,
                    branch: input.id,
                    base: "main",
                    baseSha: input.baseSha,
                  });
                  tx.emit(WorktreePinned, {
                    id: wtId,
                    holder: input.holder,
                    owner: "swarm",
                  });
                });
                return { ok: true as const };
              },
            },
          ),
        );
      }),
    );
    host.use(
      swarm({
        autoStartSupervisor: false,
        registerBuiltinWorkflow: false,
        catalog: [
          {
            harness: "claude",
            model: "sonnet-test",
            displayName: "Sonnet Test",
            efforts: ["low"],
            supportsMcp: true,
            supportsResume: true,
            supportsLiveSteer: false,
            recommendedRoles: ["coordinator", "worker", "verifier"],
            vendor: "vendor-a",
          },
        ],
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "bfork-repo",
          local: repo,
          base: git(repo, "rev-parse", "HEAD"),
        }),
        presets: [
          {
            id: "bfork-preset",
            title: "Branch Fork Test",
            description: "Branch fork test",
            workspaceMode: "branch",
            requireIndependentReview: true,
            maxLiveMembers: 8,
            maxDepth: 2,
            coordinatorModel: { harness: "claude", model: "sonnet-test" },
            policy: { defaultWorkspaceMode: "branch", requireIndependentReview: true },
          },
        ],
      }),
    );
    try {
      const { baseSha } = initRepo(repo);
      addWorktree(repo, wt, "wt-bf01ab");
      await host.serve();
      const launched = await host.call(swarmLaunch, {
        rootPin: { id: "root_bfork", rev: 1 },
        profile: "bfork-preset",
        goal: "Fresh branch fork test",
        key: "launch-bfork",
      });
      const mission = launched.mission;
      await host.call(swarmAdd, { mission, key: "add-parent", name: "parent", brief: "Parent worker" });
      const db = host.db;
      const parentRow = db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "parent")))
        .get()!;
      db.client.update(swarmMembersTable).set({ state: "waiting" }).where(eq(swarmMembersTable.id, parentRow.id)).run();
      db.client
        .update(swarmGenerationsTable)
        .set({ session: "s-bparent", mark: "m-bparent", status: "bound" })
        .where(eq(swarmGenerationsTable.member, parentRow.id))
        .run();

      // Add two branch children forked from parent
      await host.call(swarmAdd, { mission, key: "add-b1", name: "b1", brief: "Child 1", fork: "parent", workspace: "branch" });
      await host.call(swarmAdd, { mission, key: "add-b2", name: "b2", brief: "Child 2", fork: "parent", workspace: "branch" });
      await host.call(swarmAdd, { mission, key: "add-b3", name: "b3", brief: "Child 3", fork: "parent", workspace: "branch" });
      const drained = await host.call(swarmDrain, { mission, epoch: 1, limit: 16 });
      const cmdB1 = drained.commands.find((c) => c.member === "b1")!;
      const cmdB2 = drained.commands.find((c) => c.member === "b2")!;
      const cmdB3 = drained.commands.find((c) => c.member === "b3")!;

      // 1. Missing treeId/cwd (stale root pathRef) -> falls back cleanly, zero session.fork call
      const r1 = await host.call(swarmProvisionSession, { mission, epoch: 1, id: cmdB1.id, fence: cmdB1.fence });
      expect(r1.mode).toBe("replayed");
      expect(r1.fallbackReason).toBe("worktree-not-established");
      expect(forkCalls).toHaveLength(0);

      // 2. Worktree cwd pointing at root checkout -> falls back cleanly, zero session.fork call
      const r2 = await host.call(swarmProvisionSession, {
        mission,
        epoch: 1,
        id: cmdB2.id,
        fence: cmdB2.fence,
        treeId: "wt-root-spoof",
        cwd: repo,
      });
      expect(r2.mode).toBe("replayed");
      expect(r2.fallbackReason).toBe("worktree-matches-root");
      expect(forkCalls).toHaveLength(0);

      // 3. Verified fresh branch worktree matching workspace holder -> calls session.fork with NEW wt cwd
      const b3Member = db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "b3")))
        .get()!;
      const b3Ws = db.client
        .select()
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, b3Member.workspace)))
        .get()!;
      await host.call(
        actionRef("test.emit-wt", {
          description: "Emit worktree created and pinned records",
          input: z.strictObject({ id: z.string(), path: z.string(), repo: z.string(), holder: z.string(), baseSha: z.string() }),
          output: z.strictObject({ ok: z.literal(true) }),
        }),
        { id: "wt-bf01ab", path: wt, repo, holder: b3Ws.holder!, baseSha },
      );

      const r3 = await host.call(swarmProvisionSession, {
        mission,
        epoch: 1,
        id: cmdB3.id,
        fence: cmdB3.fence,
        treeId: "wt-bf01ab",
        cwd: wt,
      });
      expect(r3.mode).toBe("native");
      expect(r3.session).toBe("s-bfork-1");
      expect(forkCalls).toHaveLength(1);
      expect(forkCalls[0]!.cwd).toBe(wt);
      expect(forkCalls[0]!.operation).toBe(`${mission}:${cmdB3.id}:f${cmdB3.fence}:fork`);
    } finally {
      host.close();
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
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
        "swarm.provision-session": "internal",
        "swarm.land-exec": "internal",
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
      const registeredRaw = desc.actions.map((a) => String(a.name)).filter((a) => a.startsWith("swarm."));
      const refNamesRaw = SWARM_ACTION_REFS.map((r) => String(r.name));
      // Enforce zero duplicates across registered actions, exported refs, and category map.
      expect(new Set(registeredRaw).size).toBe(registeredRaw.length);
      expect(new Set(refNamesRaw).size).toBe(refNamesRaw.length);
      const registered = [...registeredRaw].sort();
      const refNames = [...refNamesRaw].sort();
      expect(registered).toEqual(refNames);
      expect(registered).toEqual(Object.keys(CATEGORY).sort());

      // Every registered swarm.* action exposes a category entry without unknowns
      for (const name of registered) {
        expect(CATEGORY[name]).toBeDefined();
      }

      const workerVisible = new Set(visibleActionsForRole("worker"));
      const coordVisible = new Set(visibleActionsForRole("coordinator"));

      // Strict invariant: roster visibleActionsForRole intersects acl.ts with zero exceptions.
      for (const name of workerVisible) {
        const cat = CATEGORY[name];
        expect(cat === "worker" || cat === "shared").toBe(true);
      }

      for (const name of coordVisible) {
        const cat = CATEGORY[name];
        expect(cat === "coordinator" || cat === "worker" || cat === "shared").toBe(true);
      }

      expect(workerVisible.has("swarm.snapshot")).toBe(false);
      expect(workerVisible.has("swarm.artifact.import")).toBe(false);
      expect(workerVisible.has("swarm.land")).toBe(false);
      expect(coordVisible.has("swarm.snapshot")).toBe(false);
      expect(coordVisible.has("swarm.artifact.import")).toBe(false);
      expect(coordVisible.has("swarm.land")).toBe(false);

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

describe("Unmocked real swarm-supervisor pending land intent recovery", () => {
  test("real supervisor drains pending land intent, recovers interrupted MERGE_HEAD, and lands on pinned branch", async () => {
    const repo = makeTempDir("swarm-sup-land-repo");
    const wt = makeTempDir("swarm-sup-land-wt");
    const homeDir = makeTempDir("swarm-sup-land-home");
    const fake = fakeHarness();
    const stack = baseStack();
    const host = createNiwa({ home: homeDir, clock: testClock(START) });
    host.use(
      ...stack.plugins.filter((p) => p.name !== "sessions"),
      sessions({
        harnesses: [fake.binding],
        sandbox: openBoxes(),
        niwaMcp: { command: "echo", args: [] },
      }),
      gitPlugin({ cleanup: false }),
      swarm({
        registerBuiltinWorkflow: true,
        autoStartSupervisor: true,
        catalog: [
          {
            harness: String(fake.instance.id),
            model: "default",
            displayName: "Fake Harness",
            efforts: [],
            supportsMcp: true,
            supportsResume: true,
            supportsLiveSteer: false,
            recommendedRoles: ["coordinator", "worker", "verifier"],
            vendor: "fake",
          },
        ],
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "sup-land-repo",
          local: repo,
          base: "main",
        }),
        presets: [
          {
            id: "sup-land-preset",
            title: "Supervisor Land Preset",
            description: "Tests real supervisor land-exec",
            workspaceMode: "inherit",
            requireIndependentReview: true,
            maxLiveMembers: 4,
            maxDepth: 2,
            coordinatorModel: { harness: String(fake.instance.id), model: "default" },
            policy: {
              defaultWorkspaceMode: "inherit",
              requireIndependentReview: true,
            },
          },
        ],
      }),
      workflow({ scheduledPrompts: false }),
    );
    try {
      const { baseSha } = initRepo(repo);
      addWorktree(repo, wt, "feat-sup-land");
      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 321;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Alpha 321");
      const sourceSha = git(wt, "rev-parse", "HEAD");

      // Advance main on disjoint src/beta.ts
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 654;\n");
      git(repo, "add", "src/beta.ts");
      git(repo, "commit", "-m", "Beta 654 on main");
      const preMergeHead = git(repo, "rev-parse", "HEAD");

      // Leave an interrupted 3-way merge BEFORE commit for THIS exact sourceSha!
      git(repo, "merge", "--no-commit", "--no-ff", sourceSha);
      expect(git(repo, "rev-parse", "MERGE_HEAD")).toBe(sourceSha);

      await host.serve();
      await eventually(async () => {
        const { items } = await host.call(workflowList, {});
        return items.some((i) => i.builtin?.plugin === "swarm");
      }, 60_000, "Swarm supervisor was not registered");

      const launched = await host.call(swarmLaunch, {
        rootPin: { id: "root_sup_land", rev: 1 },
        profile: "sup-land-preset",
        goal: "Recover pending land via real supervisor",
        key: "launch-sup-land",
      });
      const mission = launched.mission;

      // Wait for supervisor to bind to mission
      await eventually(
        () => {
          const row = host.db.client
            .select({ run: swarmMissionsTable.run })
            .from(swarmMissionsTable)
            .where(eq(swarmMissionsTable.id, mission))
            .get();
          return Boolean(row?.run);
        },
        20_000,
        "Supervisor did not bind to mission",
      );

      // Register branch workspace and insert a durable pending `land` intent (simulating host crash
      // after Phase 1 committed intent and mid-3-way-merge before commit).
      const db = host.db;
      db.client
        .insert(swarmWorkspacesTable)
        .values({
          m: mission,
          id: "ws_sup_feat",
          physicalKey: `${repo}:ws_sup_feat`,
          mode: "branch",
          rootPin: JSON.stringify({ id: "root_sup_land", rev: 1 }),
          base: baseSha,
          treeId: "wt-sup1ab",
          pathRef: wt,
          cacheId: null,
          holder: null,
          initialManifest: "{}",
          state: "active",
          landedRef: null,
        })
        .run();

      const intentPayload = {
        workspace: "ws_sup_feat",
        base: baseSha,
        digest: sourceSha,
        approval: "owner-sup-ok",
      };
      const intentDigest = canonicalDigest({
        kind: "land",
        member: null,
        gen: null,
        payload: intentPayload,
      });
      db.client
        .insert(swarmCommandsTable)
        .values({
          m: mission,
          id: "cmd_pending_land_1",
          actor: "owner",
          key: "sup-land-key-1",
          digest: intentDigest,
          kind: "land",
          payloadRef: "art_intent_placeholder",
          payloadJson: JSON.stringify(intentPayload),
          member: null,
          gen: null,
          expectedRev: null,
          state: "pending",
          epoch: 1,
          fence: 0,
          claimBatch: null,
          due: START,
          resultRef: null,
          resultJson: JSON.stringify({
            phase: "intent",
            intentTargetSha: preMergeHead,
            pinnedTargetRef: "main",
          }),
          reason: null,
        })
        .run();

      // Wake supervisor via an actionable board post / plan patch so it drains `cmd_pending_land_1`.
      await host.call(swarmPost, {
        mission,
        key: "wake-sup-for-land",
        channel: "main",
        body: "Trigger supervisor drain for pending land recovery",
      });

      // Real supervisor must invoke `swarm.land-exec`, abort partial MERGE_HEAD, apply clean 3-way
      // merge onto `main`, ack command, and mark workspace `landed`.
      await eventually(
        () => {
          const cmdRow = db.client
            .select({ state: swarmCommandsTable.state, resultJson: swarmCommandsTable.resultJson })
            .from(swarmCommandsTable)
            .where(and(eq(swarmCommandsTable.m, mission), eq(swarmCommandsTable.id, "cmd_pending_land_1")))
            .get();
          return cmdRow?.state === "acknowledged";
        },
        30_000,
        "Real supervisor did not drain and acknowledge pending land intent",
      );

      const finalCmd = db.client
        .select({
          state: swarmCommandsTable.state,
          fence: swarmCommandsTable.fence,
          resultJson: swarmCommandsTable.resultJson,
        })
        .from(swarmCommandsTable)
        .where(and(eq(swarmCommandsTable.m, mission), eq(swarmCommandsTable.id, "cmd_pending_land_1")))
        .get()!;
      expect(finalCmd.state).toBe("acknowledged");
      const receipt = JSON.parse(finalCmd.resultJson ?? "{}") as {
        mode?: string;
        applied?: boolean;
        toSha?: string;
        landed?: boolean;
      };
      expect(receipt.mode).toBe("3-way");
      expect(receipt.applied).toBe(true);
      expect(receipt.landed).toBe(true);

      const landedHead = git(repo, "rev-parse", "HEAD");
      expect(landedHead).not.toBe(preMergeHead);
      expect(receipt.toSha).toBe(landedHead);
      expect(readFileSync(join(repo, "src", "alpha.ts"), "utf8")).toContain("321");
      expect(readFileSync(join(repo, "src", "beta.ts"), "utf8")).toContain("654");
      expect(git(repo, "status", "--porcelain")).toBe("");

      const finalWs = db.client
        .select({ state: swarmWorkspacesTable.state, landedRef: swarmWorkspacesTable.landedRef })
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_sup_feat")))
        .get()!;
      expect(finalWs.state).toBe("landed");
      expect(finalWs.landedRef).toBe(landedHead);

      // Re-invoking fenced `swarm.land-exec` after ack is rejected (zero double writes).
      await expect(
        host.call(swarmLandExec, {
          mission,
          epoch: 1,
          id: "cmd_pending_land_1",
          fence: finalCmd.fence,
        }),
      ).rejects.toThrow(/Inactive Swarm land command/i);
    } finally {
      host.close();
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("End-to-end host-verified rebase chain (A -> B -> C) and pinned target branch (#114)", () => {
  test("public actions verify A -> B -> C clean rebases, reject altered/unreviewed/broken chains, and block wrong descendant checkout", async () => {
    const repo = makeTempDir("swarm-e2e-chain-repo");
    const wt = makeTempDir("swarm-e2e-chain-wt");
    const { baseSha } = initRepo(repo);
    addWorktree(repo, wt, "feat-chain");
    const { host, rootPin, cleanup } = await makeTestHost(repo);
    try {
      const launched = await host.call(swarmLaunch, {
        rootPin,
        profile: "land-preset",
        goal: "End-to-end clean rebase chain",
        key: "launch-chain",
      });
      const mission = launched.mission;
      const db = host.db;

      await host.call(swarmAdd, {
        mission,
        key: "add-chain-w",
        name: "writer",
        brief: "Implement alpha",
        ownedPaths: ["src/alpha.ts"],
      });
      db.client
        .insert(swarmWorkspacesTable)
        .values({
          m: mission,
          id: "ws_chain",
          physicalKey: `${repo}:ws_chain`,
          mode: "branch",
          rootPin: JSON.stringify(rootPin),
          base: baseSha,
          treeId: "wt-ch01ab",
          pathRef: wt,
          cacheId: null,
          holder: null,
          initialManifest: "{}",
          state: "active",
          landedRef: null,
        })
        .run();
      db.client
        .update(swarmMembersTable)
        .set({ workspace: "ws_chain" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "writer")))
        .run();

      await host.call(swarmPlanPatch, {
        mission,
        key: "plan-chain",
        baseRev: 0,
        reason: "Add alpha node",
        ops: [
          { op: "phase", id: "p1", title: "P1", ordinal: 1 },
          { op: "thread", id: "t1", phase: "p1", ordinal: 1, title: "T1", goal: "G1" },
          { op: "addNode", id: "n-chain", thread: "t1", title: "Alpha", owner: "writer", paths: ["src/alpha.ts"] },
        ],
      });

      // --- Commit A: submit & accept via public actions (NO injected waiver evidence!) ---
      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 500;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Alpha 500");
      const shaA = git(wt, "rev-parse", "HEAD");

      await host.call(swarmWorkReport, {
        mission,
        key: "sub-a",
        node: "n-chain",
        state: "submitted",
        digest: shaA,
        refs: ["commit:a"],
      });
      await host.call(swarmWorkReport, {
        mission,
        key: "acc-a",
        node: "n-chain",
        state: "accepted",
        digest: shaA,
        refs: ["review:a"],
      });

      // --- First clean rebase A -> B after disjoint main advance ---
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 20;\n");
      git(repo, "add", "src/beta.ts");
      git(repo, "commit", "-m", "Beta 20 on main");
      git(wt, "rebase", "main");
      const shaB = git(wt, "rev-parse", "HEAD");
      expect(shaB).not.toBe(shaA);

      await host.call(swarmWorkReport, {
        mission,
        key: "sub-b",
        node: "n-chain",
        state: "submitted",
        digest: shaB,
        refs: ["commit:b"],
      });

      // --- Second clean rebase B -> C after another disjoint main advance ---
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 30;\n");
      git(repo, "add", "src/beta.ts");
      git(repo, "commit", "-m", "Beta 30 on main");
      const mainAfterBeta30 = git(repo, "rev-parse", "HEAD");
      git(wt, "rebase", "main");
      const shaC = git(wt, "rev-parse", "HEAD");
      expect(shaC).not.toBe(shaB);

      await host.call(swarmWorkReport, {
        mission,
        key: "sub-c",
        node: "n-chain",
        state: "submitted",
        digest: shaC,
        refs: ["commit:c"],
      });

      // Host must have recorded A -> B and B -> C rebase-waiver edges automatically!
      const evAfterC = JSON.parse(
        db.client
          .select({ evidence: swarmNodesTable.evidence })
          .from(swarmNodesTable)
          .where(and(eq(swarmNodesTable.m, mission), eq(swarmNodesTable.id, "n-chain")))
          .get()!.evidence,
      ) as EvidenceEntry[];
      const waiverHops = evAfterC.filter((e) => e.kind === "rebase-waiver");
      expect(waiverHops.some((h) => h.fromSha === shaA && h.toSha === shaB)).toBe(true);
      expect(waiverHops.some((h) => h.fromSha === shaB && h.toSha === shaC)).toBe(true);

      // Prior review A survives BOTH clean rebases A -> B -> C on public accept!
      const accCViaA = await host.call(swarmWorkReport, {
        mission,
        key: "acc-c-via-a",
        node: "n-chain",
        state: "accepted",
        digest: shaA,
        refs: ["review:a-survives-abc"],
      });
      expect(accCViaA.node.state).toBe("accepted");

      // Unreviewed digest MUST fail closed on public land!
      const revBeforeUnrev = db.client
        .select({ rev: swarmMissionsTable.rev })
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, mission))
        .get()!.rev;
      await expect(
        host.call(swarmLand, {
          mission,
          key: "land-unreviewed",
          expectedRev: revBeforeUnrev,
          workspace: "ws_chain",
          base: baseSha,
          digest: "9".repeat(40),
          approval: "owner-ok",
        }),
      ).rejects.toThrow(/does not match source/i);

      // Wrong descendant checkout: switch repo to a NEW branch descending from baseSha -> MUST fail closed!
      git(repo, "checkout", "-b", "wrong-descendant");
      const wrongDescHead = git(repo, "rev-parse", "HEAD");
      const revBeforeWrong = db.client
        .select({ rev: swarmMissionsTable.rev })
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, mission))
        .get()!.rev;
      await expect(
        host.call(swarmLand, {
          mission,
          key: "land-wrong-desc",
          expectedRev: revBeforeWrong,
          workspace: "ws_chain",
          base: baseSha,
          digest: shaA,
          approval: "owner-ok",
        }),
      ).rejects.toThrow(/expected branch "main"/i);
      expect(git(repo, "rev-parse", "HEAD")).toBe(wrongDescHead);
      git(repo, "checkout", "main");

      // Real public swarm.land with PRIOR review digest A succeeds against rebased C on pinned `main`!
      const revBeforeLand = db.client
        .select({ rev: swarmMissionsTable.rev })
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, mission))
        .get()!.rev;
      const landOk = await host.call(swarmLand, {
        mission,
        key: "land-chain-ok",
        expectedRev: revBeforeLand,
        workspace: "ws_chain",
        base: baseSha,
        digest: shaA,
        approval: "owner-ok",
      });
      expect(landOk.state).toBe("acknowledged");
      const landedHead = git(repo, "rev-parse", "HEAD");
      expect(git(repo, "merge-base", shaC, landedHead)).toBe(shaC);
      expect(git(repo, "diff", "--name-only", `${mainAfterBeta30}..${landedHead}`)).toBe("src/alpha.ts");
      expect(readFileSync(join(repo, "src", "alpha.ts"), "utf8")).toContain("500");
      expect(readFileSync(join(repo, "src", "beta.ts"), "utf8")).toContain("30");

      const cmdReceipt = JSON.parse(
        db.client
          .select({ resultJson: swarmCommandsTable.resultJson })
          .from(swarmCommandsTable)
          .where(and(eq(swarmCommandsTable.m, mission), eq(swarmCommandsTable.key, "land-chain-ok")))
          .get()!.resultJson ?? "{}",
      ) as { waivedRebase?: boolean; toSha?: string };
      expect(cmdReceipt.waivedRebase).toBe(true);
      expect(cmdReceipt.toSha).toBe(landedHead);

      // --- Altered patch negative test: modify 1 byte -> NO rebase-waiver hop, prior review A fails closed! ---
      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 501;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "--amend", "--no-edit");
      const shaAltered = git(wt, "rev-parse", "HEAD");

      await host.call(swarmWorkReport, {
        mission,
        key: "sub-altered",
        node: "n-chain",
        state: "submitted",
        digest: shaAltered,
        refs: ["commit:altered"],
      });
      await expect(
        host.call(swarmWorkReport, {
          mission,
          key: "acc-altered-via-a",
          node: "n-chain",
          state: "accepted",
          digest: shaA,
          refs: ["review:should-fail"],
        }),
      ).rejects.toThrow(/without a valid clean-rebase chain/i);

      // --- Unpinned SHA-only mission (no launch targetBranch) fails closed without explicit targetRef! ---
      const revBeforeUnpinned = db.client
        .select({ rev: swarmMissionsTable.rev })
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, mission))
        .get()!.rev;
      db.client
        .update(swarmMissionsTable)
        .set({ policy: JSON.stringify({ defaultWorkspaceMode: "branch", requireIndependentReview: true }) })
        .where(eq(swarmMissionsTable.id, mission))
        .run();
      await expect(
        host.call(swarmLand, {
          mission,
          key: "land-no-pin",
          expectedRev: revBeforeUnpinned,
          workspace: "ws_chain",
          base: baseSha,
          digest: shaAltered,
          approval: "owner-ok",
        }),
      ).rejects.toThrow(/explicit pinned target branch/i);
    } finally {
      cleanup();
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });

  test("verifyGitScope without targetBranchRef excludes upstream commits advanced on baseRef (#125)", () => {
    const repo = makeTempDir("swarm-scope-no-pin-repo");
    const wtBuild = makeTempDir("swarm-scope-no-pin-build");
    const wtSurvey = makeTempDir("swarm-scope-no-pin-survey");
    try {
      initRepo(repo);
      addWorktree(repo, wtBuild, "feat-build");
      addWorktree(repo, wtSurvey, "feat-survey");

      // Build worktree edits only its owned path src/alpha.ts.
      writeFileSync(join(wtBuild, "src", "alpha.ts"), "export const alpha = 42;\n");
      git(wtBuild, "add", "src/alpha.ts");
      git(wtBuild, "commit", "-m", "Alpha 42");

      // Meanwhile main advances unrelated src/beta.ts after both worktrees branched.
      writeFileSync(join(repo, "src", "beta.ts"), "export const beta = 99;\n");
      git(repo, "add", "src/beta.ts");
      git(repo, "commit", "-m", "Upstream beta 99");

      // Build worktree with baseRef: "main" and no targetBranchRef must see only src/alpha.ts.
      const buildScope = verifyGitScope({
        worktreePath: wtBuild,
        baseRef: "main",
        ownedPaths: ["src/alpha.ts"],
        missionKind: "build",
      });
      expect(buildScope.files).toEqual(["src/alpha.ts"]);
      expect(buildScope.violations).toEqual([]);
      expect(buildScope.patchId).not.toBeNull();

      // Zero-change survey worktree with baseRef: "main" and no targetBranchRef must see 0 diff.
      const surveyScope = verifyGitScope({
        worktreePath: wtSurvey,
        baseRef: "main",
        missionKind: "survey",
      });
      expect(surveyScope.files).toEqual([]);
      expect(surveyScope.patchId).toBeNull();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(wtBuild, { recursive: true, force: true });
      rmSync(wtSurvey, { recursive: true, force: true });
    }
  });

  test("executeLandCommand propagates intent persistence failure and unmatched update before mutating Git (#124/#127)", async () => {
    const repo = makeTempDir("swarm-intent-fail-repo");
    const wt = makeTempDir("swarm-intent-fail-wt");
    const { baseSha } = initRepo(repo);
    addWorktree(repo, wt, "feat-intent-fail");
    const { host, rootPin, cleanup } = await makeTestHost(repo);
    try {
      const launched = await host.call(swarmLaunch, {
        rootPin,
        profile: "land-preset",
        goal: "Verify pre-mutation intent persistence failure",
        key: "launch-intent-fail",
      });
      const mission = launched.mission;
      const db = host.db;

      await host.call(swarmAdd, {
        mission,
        key: "add-intent-fail-w",
        name: "writer",
        brief: "Implement alpha",
        ownedPaths: ["src/alpha.ts"],
      });
      db.client
        .insert(swarmWorkspacesTable)
        .values({
          m: mission,
          id: "ws_intent_fail",
          physicalKey: `${repo}:ws_intent_fail`,
          mode: "branch",
          rootPin: JSON.stringify(rootPin),
          base: baseSha,
          treeId: "wt-if01ab",
          pathRef: wt,
          cacheId: null,
          holder: null,
          initialManifest: "{}",
          state: "active",
          landedRef: null,
        })
        .run();
      db.client
        .update(swarmMembersTable)
        .set({ workspace: "ws_intent_fail" })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "writer")))
        .run();

      writeFileSync(join(wt, "src", "alpha.ts"), "export const alpha = 777;\n");
      git(wt, "add", "src/alpha.ts");
      git(wt, "commit", "-m", "Alpha 777");
      const sourceSha = git(wt, "rev-parse", "HEAD");
      const preLandHead = git(repo, "rev-parse", "HEAD");
      const preLandAlpha = readFileSync(join(repo, "src", "alpha.ts"), "utf8");

      // Insert a claimed land command with pinnedTargetRef but NO intentTargetSha yet so
      // `swarm.land-exec` hits `executeLandCommand`'s pre-mutation intent persistence path directly.
      const intentPayload = {
        workspace: "ws_intent_fail",
        base: baseSha,
        digest: sourceSha,
        approval: "owner-ok",
        targetRef: "main",
      };
      const intentDigest = canonicalDigest({
        kind: "land",
        member: null,
        gen: null,
        payload: intentPayload,
      });
      db.client
        .insert(swarmCommandsTable)
        .values({
          m: mission,
          id: "cmd_intent_persist_1",
          actor: "owner",
          key: "intent-persist-key-1",
          digest: intentDigest,
          kind: "land",
          payloadRef: "art_intent_persist_1",
          payloadJson: JSON.stringify(intentPayload),
          member: null,
          gen: null,
          expectedRev: null,
          state: "claimed",
          epoch: 1,
          fence: 1,
          claimBatch: null,
          due: START,
          resultRef: null,
          resultJson: JSON.stringify({ phase: "intent", pinnedTargetRef: "main" }),
          reason: null,
        })
        .run();

      // Case 1: DB write error (RAISE(ABORT)) must propagate BEFORE Git mutates target or workspace.
      db.client.run(
        "CREATE TRIGGER fail_intent_abort BEFORE UPDATE ON swarm_commands WHEN NEW.kind = 'land' AND NEW.result_json LIKE '%\"intentTargetSha\"%' BEGIN SELECT RAISE(ABORT, 'simulated-intent-persist-failure'); END",
      );
      await expect(
        host.call(swarmLandExec, {
          mission,
          epoch: 1,
          id: "cmd_intent_persist_1",
          fence: 1,
        }),
      ).rejects.toThrow(/simulated-intent-persist-failure/i);
      expect(git(repo, "rev-parse", "HEAD")).toBe(preLandHead);
      expect(readFileSync(join(repo, "src", "alpha.ts"), "utf8")).toBe(preLandAlpha);
      const wsAfterAbort = db.client
        .select({ state: swarmWorkspacesTable.state, landedRef: swarmWorkspacesTable.landedRef })
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_intent_fail")))
        .get()!;
      expect(wsAfterAbort.state).toBe("active");
      expect(wsAfterAbort.landedRef).toBeNull();
      db.client.run("DROP TRIGGER fail_intent_abort");

      // Case 2: Update matching 0 rows (RAISE(IGNORE)) must throw stale-land BEFORE Git mutates target or workspace.
      db.client.run(
        "CREATE TRIGGER fail_intent_ignore BEFORE UPDATE ON swarm_commands WHEN NEW.kind = 'land' AND NEW.result_json LIKE '%\"intentTargetSha\"%' BEGIN SELECT RAISE(IGNORE); END",
      );
      await expect(
        host.call(swarmLandExec, {
          mission,
          epoch: 1,
          id: "cmd_intent_persist_1",
          fence: 1,
        }),
      ).rejects.toThrow(/command no longer matches/i);
      expect(git(repo, "rev-parse", "HEAD")).toBe(preLandHead);
      expect(readFileSync(join(repo, "src", "alpha.ts"), "utf8")).toBe(preLandAlpha);
      const wsAfterIgnore = db.client
        .select({ state: swarmWorkspacesTable.state, landedRef: swarmWorkspacesTable.landedRef })
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_intent_fail")))
        .get()!;
      expect(wsAfterIgnore.state).toBe("active");
      expect(wsAfterIgnore.landedRef).toBeNull();
      db.client.run("DROP TRIGGER fail_intent_ignore");

      // Once persistence succeeds again, `swarm.land-exec` persists intent and lands cleanly.
      const execOk = await host.call(swarmLandExec, {
        mission,
        epoch: 1,
        id: "cmd_intent_persist_1",
        fence: 1,
      });
      expect(execOk.landed).toBe(true);
      expect(execOk.toSha).toBe(sourceSha);
      expect(git(repo, "rev-parse", "HEAD")).toBe(sourceSha);
      const wsAfterOk = db.client
        .select({ state: swarmWorkspacesTable.state, landedRef: swarmWorkspacesTable.landedRef })
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, "ws_intent_fail")))
        .get()!;
      expect(wsAfterOk.state).toBe("landed");
      expect(wsAfterOk.landedRef).toBe(sourceSha);
    } finally {
      cleanup();
      rmSync(repo, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    }
  });
});
