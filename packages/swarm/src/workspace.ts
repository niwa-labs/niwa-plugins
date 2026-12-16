import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import { sha256Hex } from "./artifacts.ts";
import type { SwarmTx } from "./artifacts.ts";
import { SwarmDomainError } from "./contracts.ts";
import type { RootPin, WorkspaceMode } from "./contracts.ts";
import { swarmClaimsTable, swarmMembersTable, swarmMissionsTable, swarmWorkspacesTable } from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { SwarmClaimChanged, SwarmWorkspaceChanged } from "./records.ts";

const GLOB_CHARS_RE = /[*?[\]{}]/;
const SKIP_DIRS = new Set([".git", "node_modules", "target", ".niwa", ".cache"]);
const MAX_MANIFEST_FILES = 5_000;

/**
 * Normalize a root-relative area ownership path (Section 3.4):
 * - Rejects absolute paths, `..` traversal, null bytes, wildcard globs, and empty strings.
 * - Produces canonical POSIX relative path + casefolded comparison key.
 */
export function normalizeOwnedPath(raw: string): { path: string; compareKey: string } {
  if (typeof raw !== "string" || raw.includes("\0")) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "invalid-owned-path",
      message: `Invalid ownership path: ${JSON.stringify(raw)}`,
    });
  }
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (trimmed.length === 0 || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "absolute-path-forbidden",
      message: `Ownership path must be root-relative: "${raw}"`,
    });
  }
  if (GLOB_CHARS_RE.test(trimmed)) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "glob-forbidden",
      message: `Ambiguous glob patterns are forbidden in ownership claims: "${raw}"`,
    });
  }
  const rawSegments = trimmed.split("/");
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      throw new SwarmDomainError({
        status: "invalid",
        code: "path-traversal-forbidden",
        message: `Path traversal ("..") is forbidden in ownership claims: "${raw}"`,
      });
    }
    segments.push(seg);
  }
  if (segments.length === 0) {
    return { path: ".", compareKey: "." };
  }
  const normalized = segments.join("/");
  return {
    path: normalized,
    compareKey: normalized.toLowerCase(),
  };
}

/**
 * Verify a candidate relative path resolves inside `rootDir` with zero symlink escape (Section 3.4).
 * Checks every existing ancestor prefix as well as the final target.
 */
export function assertNoSymlinkEscape(rootDir: string, relPath: string): string {
  const { path: cleanRel } = normalizeOwnedPath(relPath);
  const canonicalRoot = realpathSync(rootDir);
  const target = cleanRel === "." ? canonicalRoot : resolve(canonicalRoot, cleanRel);
  if (target !== canonicalRoot && !target.startsWith(canonicalRoot + sep)) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "path-escape",
      message: `Path "${relPath}" escapes workspace root`,
    });
  }

  // Walk each component from root to catch symlinks pointing outside canonicalRoot
  const parts = cleanRel === "." ? [] : cleanRel.split("/");
  let current = canonicalRoot;
  for (const part of parts) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        const real = realpathSync(current);
        if (real !== canonicalRoot && !real.startsWith(canonicalRoot + sep)) {
          throw new SwarmDomainError({
            status: "invalid",
            code: "symlink-escape",
            message: `Symlink "${relPath}" points outside workspace root`,
          });
        }
      }
    } catch (err) {
      if (err instanceof SwarmDomainError) throw err;
      // Component does not yet exist on disk (new file/dir creation) — parent is already verified
      break;
    }
  }
  return target;
}

/** Component-boundary prefix overlap check (case-insensitive to block macOS/Windows case aliases). */
export function prefixesOverlap(a: string, b: string): boolean {
  const na = normalizeOwnedPath(a).compareKey;
  const nb = normalizeOwnedPath(b).compareKey;
  if (na === "." || nb === ".") return true;
  if (na === nb) return true;
  return na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/** Check if candidate file path `filePath` is covered by owned prefix `prefix`. */
export function pathCoveredByPrefix(filePath: string, prefix: string): boolean {
  const nf = normalizeOwnedPath(filePath).compareKey;
  const np = normalizeOwnedPath(prefix).compareKey;
  if (np === ".") return true;
  return nf === np || nf.startsWith(`${np}/`);
}

/**
 * Atomically reserve all sorted ownership paths across ALL missions sharing `resource` (physical checkout key).
 * Conflicts block BEFORE work starts (Section 3.4 & 3.1).
 */
export function reserveOwnershipClaimsInTx(params: {
  tx: SwarmTx;
  resource: string;
  missionId: string;
  nodeId: string;
  memberName: string;
  paths: readonly string[];
  mode: "write" | "read";
  actorId: string;
  now: number;
  rootDirForSymlinkCheck?: string;
}): { fence: number; paths: string[] } {
  const { tx, resource, missionId, nodeId, memberName, mode, actorId, now } = params;
  const normalized = params.paths
    .map((p) => {
      const n = normalizeOwnedPath(p);
      if (params.rootDirForSymlinkCheck !== undefined) {
        assertNoSymlinkEscape(params.rootDirForSymlinkCheck, n.path);
      }
      return n;
    })
    .sort((a, b) => a.compareKey.localeCompare(b.compareKey));

  // Dedupe identical normalized paths within same reservation
  const deduped: { path: string; compareKey: string }[] = [];
  for (const item of normalized) {
    if (deduped.length === 0 || deduped[deduped.length - 1]!.compareKey !== item.compareKey) {
      deduped.push(item);
    }
  }
  if (deduped.length === 0) {
    return { fence: 0, paths: [] };
  }

  // Check active claims across ALL missions on the same physical resource!
  const active = tx
    .select()
    .from(swarmClaimsTable)
    .where(and(eq(swarmClaimsTable.resource, resource), isNull(swarmClaimsTable.released)))
    .all();

  const conflicts: string[] = [];
  for (const req of deduped) {
    for (const held of active) {
      // Same mission + same member may refine its own node or member-level area reservation
      if (
        held.m === missionId &&
        held.member === memberName &&
        (held.node === nodeId || held.node === `__member:${memberName}`)
      ) {
        continue;
      }
      const eitherWrite = mode === "write" || held.mode === "write";
      if (eitherWrite && prefixesOverlap(req.path, held.prefix)) {
        const ownerDesc =
          held.m === missionId ? `${held.member} (${held.node})` : `another active mission`;
        conflicts.push(`"${req.path}" overlaps "${held.prefix}" held by ${ownerDesc}`);
      }
    }
  }

  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  const epoch = mission?.epoch ?? 1;
  const rev = mission?.rev ?? 0;

  if (conflicts.length > 0) {
    throw new SwarmDomainError({
      status: "blocked",
      code: "ownership-conflict",
      message: `Area ownership conflict: ${conflicts.join("; ")}`,
      retryable: true,
      retryCondition: "Wait until conflicting ownership claims are released or isolate in a branch worktree",
    });
  }

  const maxFenceRow = tx
    .select({ maxFence: sql<number>`coalesce(max(${swarmClaimsTable.fence}), 0)` })
    .from(swarmClaimsTable)
    .where(eq(swarmClaimsTable.resource, resource))
    .get();
  const fence = (maxFenceRow?.maxFence ?? 0) + 1;

  for (const item of deduped) {
    tx.insert(swarmClaimsTable)
      .values({
        resource,
        prefix: item.path,
        m: missionId,
        node: nodeId,
        member: memberName,
        mode,
        fence,
        acquired: now,
        released: null,
      })
      .run();
  }

  if (mission !== undefined) {
    emitSwarmRecord(
      tx,
      SwarmClaimChanged,
      {
        v: 1,
        mission: missionId,
        rev,
        at: now,
        actorId,
        epoch,
        resourceDigest: sha256Hex(`${resource}:${deduped.map((d) => d.path).join(",")}`),
        node: nodeId,
        fence,
        state: "acquired",
      },
      {
        mission: missionId,
        rev,
        at: now,
        actorId,
        epoch,
        sections: ["plan", "roster"],
        entityIds: [`node:${nodeId}`],
        actionable: false,
      },
    );
  }

  return { fence, paths: deduped.map((d) => d.path) };
}

/** Release ONLY this mission's matching claims (NEVER touches another mission's claims!). */
export function releaseOwnershipClaimsInTx(params: {
  tx: SwarmTx;
  missionId: string;
  nodeId?: string;
  memberName?: string;
  resource?: string;
  actorId: string;
  now: number;
}): number {
  const { tx, missionId, nodeId, memberName, resource, actorId, now } = params;
  const conditions = [eq(swarmClaimsTable.m, missionId), isNull(swarmClaimsTable.released)];
  if (nodeId !== undefined) conditions.push(eq(swarmClaimsTable.node, nodeId));
  if (memberName !== undefined) conditions.push(eq(swarmClaimsTable.member, memberName));
  if (resource !== undefined) conditions.push(eq(swarmClaimsTable.resource, resource));

  const held = tx
    .select()
    .from(swarmClaimsTable)
    .where(and(...conditions))
    .all();
  if (held.length === 0) return 0;

  tx.update(swarmClaimsTable)
    .set({ released: now })
    .where(and(...conditions))
    .run();

  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission !== undefined) {
    const byNode = new Map<string, { resource: string; fence: number }>();
    for (const h of held) {
      byNode.set(h.node, { resource: h.resource, fence: h.fence });
    }
    for (const [node, meta] of byNode) {
      tx.emit(SwarmClaimChanged, {
        v: 1,
        mission: missionId,
        rev: mission.rev,
        at: now,
        actorId,
        epoch: mission.epoch,
        resourceDigest: sha256Hex(meta.resource),
        node,
        fence: meta.fence,
        state: "released",
      });
    }
  }
  return held.length;
}

/** Capture a bounded SHA-256 manifest of tracked + untracked files in a checkout (Section 3.4 Mandatory 3A). */
export function captureDirectoryManifest(rootDir: string): Record<string, string> {
  const manifest: Record<string, string> = {};
  let count = 0;

  const walk = (dir: string) => {
    if (count >= MAX_MANIFEST_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (count >= MAX_MANIFEST_FILES) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const rel = relative(rootDir, full).replaceAll("\\", "/");
        manifest[rel] = `symlink:${sha256Hex(rel)}`;
        count += 1;
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          const bytes = readFileSync(full);
          const rel = relative(rootDir, full).replaceAll("\\", "/");
          manifest[rel] = sha256Hex(bytes);
          count += 1;
        } catch {
          // Skip unreadable files
        }
      }
    }
  };

  walk(rootDir);
  return manifest;
}

/** Compare pre-turn and post-turn manifests and verify every changed file lies inside owned prefixes. */
export function auditManifestDiff(params: {
  before: Readonly<Record<string, string>>;
  after: Readonly<Record<string, string>>;
  ownedPrefixes: readonly string[];
}): {
  readonly modified: string[];
  readonly added: string[];
  readonly removed: string[];
  readonly violations: string[];
  readonly candidateDigest: string;
} {
  const modified: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const violations: string[] = [];
  const allKeys = new Set([...Object.keys(params.before), ...Object.keys(params.after)]);

  const sorted = [...allKeys].sort();
  for (const key of sorted) {
    const b = params.before[key];
    const a = params.after[key];
    if (b === a) continue;
    if (b === undefined) added.push(key);
    else if (a === undefined) removed.push(key);
    else modified.push(key);

    const allowed = params.ownedPrefixes.some((prefix) => pathCoveredByPrefix(key, prefix));
    if (!allowed) {
      violations.push(key);
    }
  }

  const changedPairs = [...modified, ...added, ...removed]
    .sort()
    .map((k) => `${k}:${params.after[k] ?? "DELETED"}`)
    .join("\n");
  const candidateDigest = sha256Hex(changedPairs);
  return { modified, added, removed, violations, candidateDigest };
}

/** Create or register a mission workspace row cleanly. */
export function createWorkspaceInTx(params: {
  tx: SwarmTx;
  missionId: string;
  id: string;
  physicalKey: string;
  mode: WorkspaceMode;
  rootPin: RootPin;
  base: string;
  treeId: string | null;
  pathRef: string;
  cacheId: string | null;
  holder: string | null;
  initialManifest: Record<string, string>;
  actorId: string;
  epoch: number;
  rev: number;
  now: number;
}): void {
  params.tx
    .insert(swarmWorkspacesTable)
    .values({
      m: params.missionId,
      id: params.id,
      physicalKey: params.physicalKey,
      mode: params.mode,
      rootPin: JSON.stringify(params.rootPin),
      base: params.base,
      treeId: params.treeId,
      pathRef: params.pathRef,
      cacheId: params.cacheId,
      holder: params.holder,
      initialManifest: JSON.stringify(params.initialManifest),
      state: "active",
      landedRef: null,
    })
    .run();

  emitSwarmRecord(params.tx, SwarmWorkspaceChanged, {
    v: 1,
    mission: params.missionId,
    rev: params.rev,
    at: params.now,
    actorId: params.actorId,
    epoch: params.epoch,
    workspace: params.id,
    mode: params.mode,
    state: "active",
    ...(params.treeId === null ? {} : { treeId: params.treeId }),
  });
}

/** Count active member bindings referencing a workspace. */
export function workspaceRefCount(db: PluginDb | SwarmTx, missionId: string, workspaceId: string): number {
  const client = "client" in db ? db.client : db;
  const rows = client
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.workspace, workspaceId)))
    .all();
  return rows.filter((m) => m.state !== "killed").length;
}
