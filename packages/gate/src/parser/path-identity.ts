/**
 * Canonical filesystem path resolution and workspace boundary checks.
 *
 * Evaluates lexical paths, symlink hops, canonical real paths, and physical
 * `..` traversals so a symlink inside a worktree pointing outside it cannot
 * slip past containment checks.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_SYMLINK_HOPS = 40;
const MISSING_ENTRY_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error ? String(error.code) : "";
}

function realPathFallback(absolute: string): string | undefined {
  try {
    return fs.realpathSync(absolute);
  } catch {
    return undefined;
  }
}

/**
 * Resolve the canonical path of an existing path or of its nearest existing
 * ancestor joined with the remaining non-existent segments. Returns `undefined`
 * on symlink loops or unresolvable errors.
 */
export function resolveCanonicalPath(filePath: string): string | undefined {
  const absolute = path.resolve(filePath);
  try {
    return fs.realpathSync.native(absolute);
  } catch (error) {
    if (!MISSING_ENTRY_CODES.has(errorCode(error))) return realPathFallback(absolute);
  }
  const parent = path.dirname(absolute);
  if (parent === absolute) return absolute;
  const canonicalParent = resolveCanonicalPath(parent);
  return canonicalParent === undefined
    ? undefined
    : path.join(canonicalParent, path.basename(absolute));
}

/** Expand leading `~` or `~/` against `homeDir`. Leaves `~user` untouched. */
export function expandHomePath(target: string, homeDir: string = os.homedir()): string {
  if (target === "~") return homeDir;
  if (target.startsWith("~/")) return path.join(homeDir, target.slice(2));
  return target;
}

/** Resolve `inputPath` against `cwd` after expanding `~`. */
export function resolveAgainstCwd(
  inputPath: string,
  cwd: string,
  homeDir: string = os.homedir(),
): string {
  const expanded = expandHomePath(inputPath.trim(), homeDir);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
}

function unfoldedAbsolutePath(
  inputPath: string,
  cwd: string,
  homeDir: string,
): string | undefined {
  const raw = inputPath.trim();
  const segments = raw.split(/[\\/]/u);
  if (!segments.includes("..")) return undefined;
  const expanded = expandHomePath(raw, homeDir);
  return path.isAbsolute(expanded) ? expanded : `${cwd}${path.sep}${expanded}`;
}

function resolvePhysicalPath(unfolded: string): string | undefined {
  const { root } = path.parse(unfolded);
  let current = root;
  for (const segment of unfolded.slice(root.length).split(/[\\/]/u)) {
    if (!segment || segment === ".") continue;
    if (segment !== "..") {
      current = path.join(current, segment);
      continue;
    }
    const real = resolveCanonicalPath(current);
    if (real === undefined) return undefined;
    current = path.dirname(real);
  }
  return resolveCanonicalPath(current);
}

/**
 * Every concrete location a path can reach: the lexical resolved path, every
 * symlink hop on the final entry, its canonical real path, and (when `..` is
 * present) where physical traversal lands.
 */
export function resolvePathIdentities(
  inputPath: string,
  cwd: string,
  homeDir: string = os.homedir(),
): readonly string[] | undefined {
  const resolvedPath = resolveAgainstCwd(inputPath, cwd, homeDir);
  const identities = new Set<string>([resolvedPath]);
  let current = resolvedPath;

  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
    let linkTarget: string;
    try {
      linkTarget = fs.readlinkSync(current);
    } catch {
      break;
    }
    current = path.resolve(path.dirname(current), linkTarget);
    if (identities.has(current)) break;
    identities.add(current);
    const hopReal = resolveCanonicalPath(current);
    if (hopReal !== undefined) identities.add(hopReal);
  }

  const canonical = resolveCanonicalPath(resolvedPath);
  if (canonical === undefined) return undefined;
  identities.add(canonical);

  const unfolded = unfoldedAbsolutePath(inputPath, cwd, homeDir);
  if (unfolded !== undefined) {
    const physical = resolvePhysicalPath(unfolded);
    if (physical === undefined) return undefined;
    identities.add(physical);
  }

  return [...identities];
}

function isWithinSingleRoot(candidate: string, root: string): boolean {
  const normCandidate = path.resolve(candidate);
  const normRoot = path.resolve(root);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  if (normCandidate.startsWith(prefix)) return true;
  if (process.platform === "win32") {
    return normCandidate.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return false;
}

/**
 * Check whether `targetPath` (resolved from `cwd`) stays strictly inside at
 * least one of `roots`, accounting for symlinks and canonical real paths
 * (including macOS `/var` -> `/private/var` and `/tmp` -> `/private/tmp`).
 */
export function isPathInsideRoots(
  targetPath: string,
  cwd: string,
  roots: readonly string[],
  homeDir: string = os.homedir(),
): boolean {
  if (roots.length === 0) return false;
  const identities = resolvePathIdentities(targetPath, cwd, homeDir);
  if (identities === undefined || identities.length === 0) return false;

  const expandedRoots: string[] = [];
  for (const root of roots) {
    if (!root) continue;
    const resolvedRoot = path.resolve(expandHomePath(root, homeDir));
    expandedRoots.push(resolvedRoot);
    const canonicalRoot = resolveCanonicalPath(resolvedRoot);
    if (canonicalRoot !== undefined && canonicalRoot !== resolvedRoot) {
      expandedRoots.push(canonicalRoot);
    }
  }
  if (expandedRoots.length === 0) return false;

  // Every resolved identity (lexical, symlink hops, canonical, physical) must
  // sit inside an allowed root so a symlink cannot escape the worktree.
  return identities.every((identity) =>
    expandedRoots.some((root) => isWithinSingleRoot(identity, root)),
  );
}

/** True when `targetPath` resolves strictly inside `/tmp` (or `/private/tmp`), never `/tmp` itself. */
export function isPathInsideTmp(
  targetPath: string,
  cwd: string,
  homeDir: string = os.homedir(),
): boolean {
  const identities = resolvePathIdentities(targetPath, cwd, homeDir);
  if (identities === undefined || identities.length === 0) return false;
  const tmpRoots = ["/tmp", "/private/tmp"].map((r) => path.resolve(r));
  const canonicalTmpRoots = new Set<string>();
  for (const r of tmpRoots) {
    canonicalTmpRoots.add(r);
    const canon = resolveCanonicalPath(r);
    if (canon !== undefined) canonicalTmpRoots.add(canon);
  }
  const allRoots = [...canonicalTmpRoots];
  return identities.every((identity) => {
    const norm = path.resolve(identity);
    return allRoots.some((root) => {
      if (norm === root) return false; // Disallow targeting /tmp directory itself.
      const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
      return norm.startsWith(prefix);
    });
  });
}
