import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { and, eq, inArray } from "drizzle-orm";
import type { SwarmTx } from "./artifacts.ts";
import { SwarmDomainError } from "./contracts.ts";
import type { EvidenceEntry, MissionKind } from "./contracts.ts";
import { swarmCommandsTable, swarmInboxTable, swarmJobsTable } from "./db.ts";
import { normalizeOwnedPath, pathCoveredByPrefix, prefixesOverlap } from "./workspace.ts";

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export interface GitCommandResult {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function runGit(
  cwd: string,
  args: readonly string[],
  opts?: { input?: string; allowFailure?: boolean; timeoutMs?: number },
): GitCommandResult {
  try {
    const stdout = execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      input: opts?.input,
      timeout: opts?.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { exit: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const exit = typeof e.status === "number" ? e.status : 1;
    const stdout = typeof e.stdout === "string" ? e.stdout : e.stdout ? e.stdout.toString("utf8") : "";
    const stderr = typeof e.stderr === "string" ? e.stderr : e.stderr ? e.stderr.toString("utf8") : (e.message ?? "");
    if (opts?.allowFailure) {
      return { exit, stdout, stderr };
    }
    throw new SwarmDomainError({
      status: "unavailable",
      code: "git-command-failed",
      message: `git ${args.join(" ")} failed (exit ${exit}): ${stderr.trim() || stdout.trim() || "unknown error"}`.slice(0, 500),
    });
  }
}

export function isGitWorktree(dir: string): boolean {
  if (!dir || !existsSync(dir)) return false;
  const res = runGit(dir, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
  return res.exit === 0 && res.stdout.trim() === "true";
}

export function resolveGitCommit(cwd: string, ref: string): string {
  const res = runGit(cwd, ["rev-parse", "--verify", `${ref}^{commit}`], { allowFailure: true });
  if (res.exit !== 0 || res.stdout.trim().length === 0) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "git-ref-not-found",
      message: `Git commit ref "${ref}" could not be resolved`,
    });
  }
  return res.stdout.trim();
}

export function resolveGitMergeBase(cwd: string, a: string, b: string): string {
  const res = runGit(cwd, ["merge-base", a, b], { allowFailure: true });
  if (res.exit !== 0 || res.stdout.trim().length === 0) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "git-merge-base-missing",
      message: `No common merge base between ${a} and ${b}`,
    });
  }
  return res.stdout.trim();
}

export function isGitWorktreeClean(cwd: string): boolean {
  const res = runGit(cwd, ["status", "--porcelain", "-z"]);
  return res.stdout.length === 0;
}

/** Parse NUL-delimited `git diff --name-status -M -z` output, including BOTH old and new rename/copy paths. */
function parseNameStatusZ(output: string): string[] {
  if (output.length === 0) return [];
  const tokens = output.split("\0");
  const files: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) continue;
    const code = status[0];
    if (code === "R" || code === "C") {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath) files.push(normalizeOwnedPath(oldPath).path);
      if (newPath) files.push(normalizeOwnedPath(newPath).path);
    } else {
      const path = tokens[i++];
      if (path) files.push(normalizeOwnedPath(path).path);
    }
  }
  return files;
}

/** Parse NUL-delimited `git diff --name-only -z` / `git ls-files -z` output. */
function parseNameOnlyZ(output: string): string[] {
  if (output.length === 0) return [];
  const out: string[] = [];
  for (const raw of output.split("\0")) {
    if (!raw) continue;
    out.push(normalizeOwnedPath(raw).path);
  }
  return out;
}

function dedupeSortedPaths(paths: readonly string[]): string[] {
  const byKey = new Map<string, string>();
  for (const raw of paths) {
    const n = normalizeOwnedPath(raw);
    if (!byKey.has(n.compareKey)) {
      byKey.set(n.compareKey, n.path);
    }
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, p]) => p);
}

/**
 * Collect changed paths using host `git diff --name-only` (plus rename detection so moving an
 * out-of-scope file into an owned path is caught, plus staged/unstaged/untracked working tree changes).
 */
export function listGitDiffPaths(
  worktreePath: string,
  baseRef: string,
  opts?: { includeWorkingTree?: boolean; rangeSpec?: "dotdot" | "triple"; headRef?: string },
): string[] {
  const head = opts?.headRef ?? "HEAD";
  const range = opts?.rangeSpec === "dotdot" ? `${baseRef}..${head}` : `${baseRef}...${head}`;
  const collected: string[] = [];

  // Primary `--name-only` check against range.
  const nameOnly = runGit(worktreePath, ["diff", "--name-only", "-M", "-z", range]);
  collected.push(...parseNameOnlyZ(nameOnly.stdout));

  // Rename/copy old+new path coverage so renames cannot smuggle out-of-scope edits or hide overlaps.
  const nameStatus = runGit(worktreePath, ["diff", "--name-status", "-M", "-z", range]);
  collected.push(...parseNameStatusZ(nameStatus.stdout));

  if (opts?.includeWorkingTree !== false) {
    const unstaged = runGit(worktreePath, ["diff", "--name-status", "-M", "-z"]);
    collected.push(...parseNameStatusZ(unstaged.stdout));

    const staged = runGit(worktreePath, ["diff", "--cached", "--name-status", "-M", "-z"]);
    collected.push(...parseNameStatusZ(staged.stdout));

    const untracked = runGit(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"]);
    collected.push(...parseNameOnlyZ(untracked.stdout));
  }

  return dedupeSortedPaths(collected);
}

/** Compute stable `git patch-id --stable` for the diff between `baseRef` and `headRef`. Returns null for empty diff. */
export function computeGitPatchId(
  worktreePath: string,
  baseRef: string,
  headRef = "HEAD",
): string | null {
  const diff = runGit(worktreePath, ["diff", "--no-color", "--no-ext-diff", `${baseRef}...${headRef}`]);
  if (diff.stdout.trim().length === 0) return null;
  const patchIdRes = runGit(worktreePath, ["patch-id", "--stable"], {
    input: diff.stdout,
    allowFailure: true,
  });
  if (patchIdRes.exit !== 0) return null;
  const firstToken = patchIdRes.stdout.trim().split(/\s+/)[0];
  return firstToken && firstToken.length > 0 ? firstToken : null;
}

export interface GitScopeCheckResult {
  readonly baseSha: string;
  readonly headSha: string;
  readonly files: string[];
  readonly patchId: string | null;
  readonly violations: string[];
}

/**
 * Enforce host `git diff --name-only` against `ownedPaths` / `nodePaths` and `missionKind`.
 * - For `missionKind === "survey"`, ANY diff (committed, staged, unstaged, or untracked) fails closed.
 * - When both `ownedPaths` and `nodePaths` are non-empty, every changed file must satisfy BOTH (strictest containment).
 * - Fails closed with `SwarmDomainError` on any violation.
 */
export function verifyGitScope(params: {
  worktreePath: string;
  baseRef: string;
  ownedPaths?: readonly string[];
  nodePaths?: readonly string[];
  missionKind?: MissionKind;
  includeWorkingTree?: boolean;
}): GitScopeCheckResult {
  const { worktreePath, baseRef, ownedPaths = [], nodePaths = [], missionKind = "build" } = params;
  const baseSha = resolveGitCommit(worktreePath, baseRef);
  const headSha = resolveGitCommit(worktreePath, "HEAD");
  const files = listGitDiffPaths(worktreePath, baseSha, {
    includeWorkingTree: params.includeWorkingTree ?? true,
    rangeSpec: "triple",
    headRef: headSha,
  });
  const patchId = computeGitPatchId(worktreePath, baseSha, headSha);

  if (missionKind === "survey") {
    if (files.length > 0) {
      throw new SwarmDomainError({
        status: "blocked",
        code: "survey-diff-forbidden",
        message: `Survey mission requires 0 diff, found ${files.length} changed file(s): ${files.slice(0, 8).join(", ")}`,
        evidenceRefs: files.slice(0, 32),
      });
    }
    return { baseSha, headSha, files, patchId, violations: [] };
  }

  const violations: string[] = [];
  const checkOwned = ownedPaths.length > 0;
  const checkNode = nodePaths.length > 0;

  if (checkOwned || checkNode) {
    for (const file of files) {
      const okOwned = !checkOwned || ownedPaths.some((p) => pathCoveredByPrefix(file, p));
      const okNode = !checkNode || nodePaths.some((p) => pathCoveredByPrefix(file, p));
      if (!okOwned || !okNode) {
        violations.push(file);
      }
    }
  }

  if (violations.length > 0) {
    throw new SwarmDomainError({
      status: "blocked",
      code: "out-of-scope-diff",
      message: `Git diff touches ${violations.length} out-of-scope path(s): ${violations.slice(0, 8).join(", ")}`,
      evidenceRefs: violations.slice(0, 32),
    });
  }

  return { baseSha, headSha, files, patchId, violations: [] };
}

export interface CleanRebaseWaiverResult {
  readonly matched: boolean;
  readonly viaWaiver: boolean;
  readonly patchId: string | null;
  readonly originSha: string | null;
  readonly chainLength: number;
}

/**
 * Verify either an exact digest match OR a chained clean-rebase waiver preserving the exact same
 * non-empty `git patch-id --stable` across every step `C1 -> C2 -> ... -> Ck`.
 * Fails closed if patch-id is missing, empty, mismatched, or the chain has any broken link.
 */
export function verifyCleanRebaseWaiver(params: {
  evidence: readonly EvidenceEntry[];
  candidateDigest: string;
  reviewedDigest: string;
  nodeDigest: string | null;
  currentPatchId?: string | null;
}): CleanRebaseWaiverResult {
  const { evidence, candidateDigest, reviewedDigest, nodeDigest, currentPatchId } = params;

  // Exact match fast path
  if (candidateDigest === reviewedDigest && (nodeDigest === null || nodeDigest === candidateDigest)) {
    return {
      matched: true,
      viaWaiver: false,
      patchId: currentPatchId ?? null,
      originSha: candidateDigest,
      chainLength: 0,
    };
  }

  // Waiver path requires a concrete non-empty patch-id on the candidate.
  if (!currentPatchId || currentPatchId.trim().length === 0) {
    return { matched: false, viaWaiver: false, patchId: null, originSha: null, chainLength: 0 };
  }
  const targetPatchId = currentPatchId.trim();

  // Gather anchor patch-ids from acceptance/submitted/patch-id evidence entries.
  const anchors = new Map<string, string>(); // digest -> patchId
  const links = new Map<string, Array<{ fromSha: string; patchId: string }>>(); // toSha -> list of incoming edges

  for (const entry of evidence) {
    if (!entry.patchId || entry.patchId.trim().length === 0) continue;
    const pid = entry.patchId.trim();
    if (entry.kind === "rebase-waiver" && entry.fromSha && entry.toSha) {
      const list = links.get(entry.toSha) ?? [];
      list.push({ fromSha: entry.fromSha, patchId: pid });
      links.set(entry.toSha, list);
    } else if (entry.digest) {
      anchors.set(entry.digest, pid);
    }
  }

  // Target anchor we must prove equivalence to.
  const expectedAnchor = nodeDigest ?? reviewedDigest;
  const expectedAnchorPatchId = anchors.get(expectedAnchor);

  // Direct match: both anchor and candidate share the exact same verified non-empty patch-id.
  if (
    expectedAnchorPatchId !== undefined &&
    expectedAnchorPatchId === targetPatchId &&
    (candidateDigest === reviewedDigest || anchors.get(reviewedDigest) === undefined || anchors.get(reviewedDigest) === targetPatchId)
  ) {
    // Check if there is an explicit chain reaching candidateDigest/reviewedDigest; if not, direct single-hop clean rebase.
    const chainLen = findWaiverChainLength(links, expectedAnchor, candidateDigest, targetPatchId);
    return {
      matched: true,
      viaWaiver: true,
      patchId: targetPatchId,
      originSha: expectedAnchor,
      chainLength: chainLen ?? 1,
    };
  }

  // Multi-hop chained clean rebase: walk backwards from reviewedDigest or candidateDigest to an anchor
  // where EVERY hop preserves the exact same `targetPatchId`.
  for (const startSha of [reviewedDigest, candidateDigest]) {
    const visited = new Set<string>();
    const queue: Array<{ sha: string; depth: number }> = [{ sha: startSha, depth: 0 }];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur.sha)) continue;
      visited.add(cur.sha);
      const anchorPid = anchors.get(cur.sha);
      if (anchorPid !== undefined && anchorPid === targetPatchId && cur.sha === expectedAnchor) {
        return {
          matched: true,
          viaWaiver: true,
          patchId: targetPatchId,
          originSha: cur.sha,
          chainLength: Math.max(1, cur.depth),
        };
      }
      for (const edge of links.get(cur.sha) ?? []) {
        if (edge.patchId === targetPatchId) {
          queue.push({ sha: edge.fromSha, depth: cur.depth + 1 });
        }
      }
    }
  }

  return { matched: false, viaWaiver: false, patchId: targetPatchId, originSha: null, chainLength: 0 };
}

function findWaiverChainLength(
  links: ReadonlyMap<string, readonly { fromSha: string; patchId: string }[]>,
  originSha: string,
  targetSha: string,
  patchId: string,
): number | null {
  const visited = new Set<string>();
  const queue: Array<{ sha: string; depth: number }> = [{ sha: targetSha, depth: 0 }];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.sha === originSha) return cur.depth;
    if (visited.has(cur.sha)) continue;
    visited.add(cur.sha);
    for (const edge of links.get(cur.sha) ?? []) {
      if (edge.patchId === patchId) {
        queue.push({ sha: edge.fromSha, depth: cur.depth + 1 });
      }
    }
  }
  return null;
}

export interface ExecuteLandParams {
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly baseRef: string;
  readonly expectedBase?: string;
  readonly expectedDigest?: string;
  readonly evidence?: readonly EvidenceEntry[];
  readonly ownedPaths?: readonly string[];
  readonly nodePaths?: readonly string[];
  readonly missionKind?: MissionKind;
}

export interface ExecuteLandResult {
  readonly mode: "ff-only" | "3-way";
  readonly applied: boolean;
  readonly fromSha: string;
  readonly toSha: string;
  readonly baseSha: string;
  readonly sourceSha: string;
  readonly mergeBase: string;
  readonly files: string[];
  readonly baseDeltaFiles: string[];
  readonly patchId: string | null;
  readonly waivedRebase: boolean;
}

/**
 * Execute a real Git landing:
 * - Verifies clean source worktree and clean target checkout (never clobbers uncommitted edits).
 * - Selects `ff-only` when base is unchanged (`targetSha === baseSha` and `mergeBase === targetSha`).
 * - Applies `3-way` merge ONLY when the base delta is strictly path-disjoint from the candidate diff
 *   and `git merge-tree --write-tree` reports zero conflicts; fails closed otherwise.
 * - Enforces `missionKind === "survey"` (0 diff) and `ownedPaths` / `nodePaths` scope.
 * - Supports chained clean-rebase waivers when `patch-id` matches accepted evidence.
 */
export function executeRealGitLand(params: ExecuteLandParams): ExecuteLandResult {
  const {
    repoPath,
    worktreePath,
    baseRef,
    expectedBase,
    expectedDigest,
    evidence = [],
    ownedPaths = [],
    nodePaths = [],
    missionKind = "build",
  } = params;

  if (!isGitWorktree(repoPath)) {
    throw new SwarmDomainError({
      status: "unavailable",
      code: "repo-not-git",
      message: "Landing target repository is not a valid git checkout",
    });
  }
  if (!isGitWorktree(worktreePath)) {
    throw new SwarmDomainError({
      status: "unavailable",
      code: "workspace-not-git",
      message: "Landing source workspace is not a valid git checkout",
    });
  }

  if (!isGitWorktreeClean(worktreePath)) {
    throw new SwarmDomainError({
      status: "blocked",
      code: "source-worktree-dirty",
      message: "Source worktree has uncommitted or untracked changes; commit or clean before landing",
    });
  }

  const baseSha = resolveGitCommit(repoPath, baseRef);
  const targetSha = resolveGitCommit(repoPath, "HEAD");
  const sourceSha = resolveGitCommit(worktreePath, "HEAD");
  const mergeBase = resolveGitMergeBase(repoPath, targetSha, sourceSha);

  if (expectedBase !== undefined) {
    const resolvedExpected = runGit(repoPath, ["rev-parse", "--verify", `${expectedBase}^{commit}`], {
      allowFailure: true,
    });
    const expectedSha = resolvedExpected.exit === 0 ? resolvedExpected.stdout.trim() : expectedBase;
    if (expectedSha !== baseSha && expectedBase !== baseRef) {
      throw new SwarmDomainError({
        status: "conflict",
        code: "base-mismatch",
        message: `Expected base "${expectedBase}", resolved base is ${baseSha}`,
      });
    }
  }

  // Enforce host git diff scope (and 0-diff for survey missions)
  const candidateFiles = listGitDiffPaths(worktreePath, mergeBase, {
    includeWorkingTree: true,
    rangeSpec: "dotdot",
    headRef: sourceSha,
  });
  const patchId = computeGitPatchId(worktreePath, mergeBase, sourceSha);

  if (missionKind === "survey") {
    if (candidateFiles.length > 0) {
      throw new SwarmDomainError({
        status: "blocked",
        code: "survey-diff-forbidden",
        message: `Survey mission requires 0 diff before landing, found ${candidateFiles.length} changed file(s)`,
        evidenceRefs: candidateFiles.slice(0, 32),
      });
    }
    return {
      mode: "ff-only",
      applied: false,
      fromSha: targetSha,
      toSha: targetSha,
      baseSha,
      sourceSha,
      mergeBase,
      files: [],
      baseDeltaFiles: [],
      patchId: null,
      waivedRebase: false,
    };
  }

  const checkOwned = ownedPaths.length > 0;
  const checkNode = nodePaths.length > 0;
  if (checkOwned || checkNode) {
    const violations = candidateFiles.filter(
      (f) =>
        (checkOwned && !ownedPaths.some((p) => pathCoveredByPrefix(f, p))) ||
        (checkNode && !nodePaths.some((p) => pathCoveredByPrefix(f, p))),
    );
    if (violations.length > 0) {
      throw new SwarmDomainError({
        status: "blocked",
        code: "out-of-scope-diff",
        message: `Cannot land out-of-scope path(s): ${violations.slice(0, 8).join(", ")}`,
        evidenceRefs: violations.slice(0, 32),
      });
    }
  }

  // Verify expectedDigest (exact commit SHA, exact patch-id, or chained clean-rebase waiver via matching patch-id)
  let waivedRebase = false;
  if (expectedDigest !== undefined) {
    const directMatch =
      expectedDigest === sourceSha || (patchId !== null && expectedDigest === patchId);
    if (!directMatch) {
      const waiver = verifyCleanRebaseWaiver({
        evidence,
        candidateDigest: sourceSha,
        reviewedDigest: expectedDigest,
        nodeDigest: expectedDigest,
        currentPatchId: patchId,
      });
      if (!waiver.matched) {
        throw new SwarmDomainError({
          status: "conflict",
          code: "land-digest-mismatch",
          message: `Landing digest "${expectedDigest}" does not match source ${sourceSha}${patchId ? ` (patch-id ${patchId})` : ""}`,
        });
      }
      waivedRebase = waiver.viaWaiver;
    }
  }

  if (!isGitWorktreeClean(repoPath)) {
    throw new SwarmDomainError({
      status: "blocked",
      code: "target-repo-dirty",
      message: "Target repository checkout has uncommitted changes; refusing to land",
    });
  }

  // Case A: Base unchanged -> strict ff-only!
  if (targetSha === baseSha && mergeBase === targetSha) {
    if (sourceSha === targetSha) {
      return {
        mode: "ff-only",
        applied: false,
        fromSha: targetSha,
        toSha: targetSha,
        baseSha,
        sourceSha,
        mergeBase,
        files: [],
        baseDeltaFiles: [],
        patchId,
        waivedRebase,
      };
    }
    const ff = runGit(repoPath, ["merge", "--ff-only", sourceSha], { allowFailure: true });
    if (ff.exit !== 0) {
      throw new SwarmDomainError({
        status: "conflict",
        code: "ff-only-failed",
        message: `Fast-forward merge failed: ${(ff.stderr || ff.stdout).trim()}`.slice(0, 400),
      });
    }
    const toSha = resolveGitCommit(repoPath, "HEAD");
    return {
      mode: "ff-only",
      applied: true,
      fromSha: targetSha,
      toSha,
      baseSha,
      sourceSha,
      mergeBase,
      files: candidateFiles,
      baseDeltaFiles: [],
      patchId,
      waivedRebase,
    };
  }

  // Case B: Base moved -> allow 3-way merge ONLY if strictly path-disjoint base delta; fail closed otherwise.
  const baseDeltaFiles = listGitDiffPaths(repoPath, mergeBase, {
    includeWorkingTree: false,
    rangeSpec: "dotdot",
    headRef: targetSha,
  });

  const overlaps: string[] = [];
  for (const cf of candidateFiles) {
    for (const bf of baseDeltaFiles) {
      if (prefixesOverlap(cf, bf)) {
        overlaps.push(`${cf} <-> ${bf}`);
      }
    }
  }
  if (overlaps.length > 0) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "base-delta-overlap",
      message: `Base delta overlaps candidate paths (${overlaps.slice(0, 6).join("; ")}); rebase required`,
      evidenceRefs: overlaps.slice(0, 32),
    });
  }

  // Pre-verify clean 3-way tree without modifying target branch or working tree.
  const mergeTree = runGit(repoPath, ["merge-tree", "--write-tree", targetSha, sourceSha], {
    allowFailure: true,
  });
  if (mergeTree.exit !== 0) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "merge-conflict",
      message: `3-way merge dry run failed: ${(mergeTree.stderr || mergeTree.stdout).trim()}`.slice(0, 400),
    });
  }

  // Apply atomically with `--no-commit --no-ff` so we can verify resulting diff before committing.
  const mergeAttempt = runGit(repoPath, ["merge", "--no-commit", "--no-ff", sourceSha], {
    allowFailure: true,
  });
  if (mergeAttempt.exit !== 0) {
    runGit(repoPath, ["merge", "--abort"], { allowFailure: true });
    throw new SwarmDomainError({
      status: "conflict",
      code: "merge-conflict",
      message: `3-way merge failed: ${(mergeAttempt.stderr || mergeAttempt.stdout).trim()}`.slice(0, 400),
    });
  }

  const unmerged = runGit(repoPath, ["ls-files", "--unmerged"], { allowFailure: true });
  if (unmerged.stdout.trim().length > 0) {
    runGit(repoPath, ["merge", "--abort"], { allowFailure: true });
    throw new SwarmDomainError({
      status: "conflict",
      code: "merge-conflict",
      message: "3-way merge produced unmerged entries; aborted",
    });
  }

  // Verify the staged result against targetSha introduces ONLY candidateFiles.
  const stagedFiles = parseNameStatusZ(
    runGit(repoPath, ["diff", "--cached", "--name-status", "-M", "-z", targetSha]).stdout,
  );
  const candidateKeys = new Set(candidateFiles.map((f) => normalizeOwnedPath(f).compareKey));
  const unexpected = stagedFiles.filter((f) => !candidateKeys.has(normalizeOwnedPath(f).compareKey));
  if (unexpected.length > 0) {
    runGit(repoPath, ["merge", "--abort"], { allowFailure: true });
    throw new SwarmDomainError({
      status: "conflict",
      code: "merge-unexpected-paths",
      message: `3-way merge touched unexpected path(s): ${unexpected.slice(0, 8).join(", ")}`,
      evidenceRefs: unexpected.slice(0, 32),
    });
  }

  const commit = runGit(
    repoPath,
    ["commit", "--no-edit", "-m", `Land ${sourceSha.slice(0, 12)}`],
    { allowFailure: true },
  );
  if (commit.exit !== 0) {
    runGit(repoPath, ["merge", "--abort"], { allowFailure: true });
    throw new SwarmDomainError({
      status: "conflict",
      code: "merge-commit-failed",
      message: `3-way merge commit failed: ${(commit.stderr || commit.stdout).trim()}`.slice(0, 400),
    });
  }

  const toSha = resolveGitCommit(repoPath, "HEAD");
  return {
    mode: "3-way",
    applied: true,
    fromSha: targetSha,
    toSha,
    baseSha,
    sourceSha,
    mergeBase,
    files: candidateFiles,
    baseDeltaFiles,
    patchId,
    waivedRebase,
  };
}

/** Find unread non-channel mentions (`pending`, `claimed`, or `delivered`) for a member in a mission. */
export function findUnreadNonChannelMentionsInTx(
  tx: SwarmTx,
  missionId: string,
  memberName: string,
): number[] {
  const rows = tx
    .select({ seq: swarmInboxTable.seq, reason: swarmInboxTable.reason })
    .from(swarmInboxTable)
    .where(
      and(
        eq(swarmInboxTable.m, missionId),
        eq(swarmInboxTable.member, memberName),
        inArray(swarmInboxTable.state, ["pending", "claimed", "delivered"]),
      ),
    )
    .all();
  return rows
    .filter((r) => !r.reason.startsWith("channel:"))
    .map((r) => r.seq)
    .sort((a, b) => a - b);
}

/** Find running `swarmJobsTable` jobs matching a mission, optionally scoped to a member or node. */
export function findRunningJobsInTx(
  tx: SwarmTx,
  missionId: string,
  filter?: { member?: string | null; nodeId?: string | null },
): string[] {
  const runningJobs = tx
    .select({ command: swarmJobsTable.command, kind: swarmJobsTable.kind })
    .from(swarmJobsTable)
    .where(and(eq(swarmJobsTable.m, missionId), eq(swarmJobsTable.state, "running")))
    .all();
  if (runningJobs.length === 0) return [];
  if (!filter || (!filter.member && !filter.nodeId)) {
    return runningJobs.map((j) => j.command);
  }

  const matched: string[] = [];
  for (const job of runningJobs) {
    const cmd = tx
      .select({ member: swarmCommandsTable.member, payloadJson: swarmCommandsTable.payloadJson })
      .from(swarmCommandsTable)
      .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, job.command)))
      .get();
    if (cmd === undefined) {
      // Fail closed on unattributable running job.
      matched.push(job.command);
      continue;
    }
    let payloadNode: string | undefined;
    try {
      const parsed = JSON.parse(cmd.payloadJson) as { node?: unknown };
      if (typeof parsed.node === "string") payloadNode = parsed.node;
    } catch {
      // Ignore malformed payload
    }
    if (
      (filter.member && cmd.member === filter.member) ||
      (filter.nodeId && payloadNode === filter.nodeId)
    ) {
      matched.push(job.command);
    }
  }
  return matched;
}

export interface SubagentJournalLike {
  find(query: { type: string; field?: string; equals?: unknown }): ReadonlyArray<{
    data?: unknown;
  }>;
}

/** Find currently running delegated subagents for a session from `session.subagent` journal records. */
export function findRunningSubagentsInJournal(
  journal: SubagentJournalLike | undefined,
  sessionId: string | null | undefined,
): string[] {
  if (!journal || !sessionId) return [];
  let records: ReadonlyArray<{ data?: unknown }>;
  try {
    records = journal.find({ type: "session.subagent", field: "session", equals: sessionId });
  } catch {
    return [];
  }
  const active = new Map<string, string>();
  for (const rec of records) {
    const raw = rec.data;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const data = raw as Record<string, unknown>;
    const childId = typeof data.childId === "string" ? data.childId : undefined;
    const phase = typeof data.phase === "string" ? data.phase : undefined;
    if (!childId || !phase) continue;
    if (phase === "finished") {
      active.delete(childId);
    } else {
      active.set(childId, phase);
    }
  }
  return [...active.keys()].sort();
}
