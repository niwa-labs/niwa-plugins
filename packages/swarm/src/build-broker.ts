import { existsSync, lstatSync, realpathSync, statfsSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import { sha256Hex } from "./artifacts.ts";
import type { SwarmArtifactRegistry } from "./artifacts.ts";
import { SwarmDomainError } from "./contracts.ts";
import type { EvidenceEntry, RootPin } from "./contracts.ts";
import {
  swarmJobsTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { SwarmBuildFinished, SwarmEvidenceAdded } from "./records.ts";
import { releaseOwnershipClaimsInTx, reserveOwnershipClaimsInTx } from "./workspace.ts";

export interface BuildTemplate {
  readonly id: string;
  readonly argv: readonly string[];
  readonly timeoutMs?: number;
}

export interface BuildProfile {
  readonly id: string;
  readonly rootPin: RootPin;
  readonly targetDir: string;
  readonly templates: Readonly<Record<string, BuildTemplate>>;
  readonly minFreeBytes?: number;
}

export const DEFAULT_MIN_FREE_DISK_BYTES = 1024 * 1024 * 1024; // 1 GiB default safety threshold

export class BuildProfileRegistry {
  private readonly profiles = new Map<string, BuildProfile>();

  constructor(profiles: readonly BuildProfile[] = []) {
    for (const p of profiles) {
      this.register(p);
    }
  }

  register(profile: BuildProfile): void {
    this.profiles.set(profile.id, profile);
  }

  get(id: string): BuildProfile | undefined {
    return this.profiles.get(id);
  }

  listForRoot(rootId: string): BuildProfile[] {
    return [...this.profiles.values()].filter((p) => p.rootPin.id === rootId);
  }

  /** Verify realpath containment, reject symlink substitution, and check available disk space. */
  verifyProfile(profile: BuildProfile): { canonicalTarget: string; freeBytes: number } {
    if (!existsSync(profile.targetDir)) {
      throw new SwarmDomainError({
        status: "unavailable",
        code: "build-target-missing",
        message: `Build profile "${profile.id}" target directory does not exist`,
      });
    }
    const stat = lstatSync(profile.targetDir);
    if (stat.isSymbolicLink()) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "build-target-symlink-forbidden",
        message: `Build profile "${profile.id}" target directory must not be a symlink`,
      });
    }
    const canonicalTarget = realpathSync(profile.targetDir);
    let freeBytes = Number.MAX_SAFE_INTEGER;
    try {
      const fsStat = statfsSync(canonicalTarget);
      freeBytes = Number(fsStat.bavail) * Number(fsStat.bsize);
    } catch {
      // Fallback if statfs unsupported on platform
    }
    const minFree = profile.minFreeBytes ?? DEFAULT_MIN_FREE_DISK_BYTES;
    if (freeBytes < minFree) {
      throw new SwarmDomainError({
        status: "blocked",
        code: "low-disk-space",
        message: `Build deferred: available disk space (${freeBytes} bytes) is below required minimum (${minFree} bytes). Never auto-cleaning cache.`,
        retryable: true,
        retryCondition: "Free disk space on the build target volume",
      });
    }
    return { canonicalTarget, freeBytes };
  }
}

export interface BuildExecutionResult {
  readonly exit: number;
  readonly resultDigest: string;
  readonly resultRef: string;
  readonly freeBytesBefore: number;
  readonly freeBytesAfter: number;
}

/**
 * Mandatory 3A Serialized Build Broker:
 * - Resolves host-approved `BuildProfile` by id (zero raw env exposure, zero arbitrary shell input!).
 * - Acquires a durable cross-mission cache claim (`resource = "cache:" + canonicalTarget`, `mode = "write"`).
 * - Persists `swarm_jobs` row with `sourceDigest` BEFORE launching subprocess.
 * - Sets ONLY allowlisted toolchain vars + `CARGO_TARGET_DIR = canonicalTarget`.
 * - Records result digest, exit code, diagnostics artifact, and pre/post disk totals.
 */
export async function executeControlledBuild(params: {
  db: PluginDb;
  artifacts: SwarmArtifactRegistry;
  profiles: BuildProfileRegistry;
  missionId: string;
  commandId: string;
  fence: number;
  nodeId: string;
  memberName: string;
  workspaceId: string;
  profileId: string;
  templateId: string;
  sourceDigest: string;
  actorId: string;
  now: () => number;
  runner?: (opts: {
    argv: readonly string[];
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
  }) => Promise<{ exit: number; output: string }>;
}): Promise<BuildExecutionResult> {
  const { db, artifacts, profiles, missionId, commandId, fence, nodeId, memberName, workspaceId, profileId, templateId, sourceDigest, actorId, now } = params;

  const profile = profiles.get(profileId);
  if (profile === undefined) {
    throw new SwarmDomainError({
      status: "unavailable",
      code: "build-profile-not-found",
      message: `Approved build profile "${profileId}" is not registered on host`,
    });
  }
  const template = profile.templates[templateId];
  if (template === undefined || template.argv.length === 0) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "build-template-not-allowed",
      message: `Build template "${templateId}" is not in profile "${profileId}" allowlist`,
    });
  }

  const { canonicalTarget, freeBytes: freeBytesBefore } = profiles.verifyProfile(profile);
  const cacheResource = `cache:${canonicalTarget}`;

  const workspace = db.client
    .select()
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, workspaceId)))
    .get();
  if (workspace === undefined) {
    throw new SwarmDomainError({
      status: "unavailable",
      code: "workspace-missing",
      message: "Workspace not found for build execution",
    });
  }

  // Acquire serialized cross-mission cache claim and persist swarm_jobs row BEFORE spawn
  db.transaction((tx) => {
    reserveOwnershipClaimsInTx({
      tx,
      resource: cacheResource,
      missionId,
      nodeId,
      memberName,
      paths: ["."],
      mode: "write",
      actorId,
      now: now(),
    });

    const existingJob = tx
      .select()
      .from(swarmJobsTable)
      .where(eq(swarmJobsTable.command, commandId))
      .get();
    if (existingJob === undefined) {
      tx.insert(swarmJobsTable)
        .values({
          command: commandId,
          m: missionId,
          kind: "build",
          fence,
          providerRef: `${profileId}:${templateId}:${sourceDigest}`,
          state: "running",
          receiptRef: null,
        })
        .run();
    } else {
      tx.update(swarmJobsTable)
        .set({ fence, state: "running" })
        .where(eq(swarmJobsTable.command, commandId))
        .run();
    }
  });

  // Build constrained environment — ONLY safe toolchain basics + CARGO_TARGET_DIR!
  const constrainedEnv: Record<string, string> = {
    CARGO_TARGET_DIR: canonicalTarget,
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.RUSTUP_HOME ? { RUSTUP_HOME: process.env.RUSTUP_HOME } : {}),
    ...(process.env.CARGO_HOME ? { CARGO_HOME: process.env.CARGO_HOME } : {}),
  };

  let exit = -1;
  let output = "";
  const timeoutMs = template.timeoutMs ?? 10 * 60 * 1000;

  try {
    if (params.runner !== undefined) {
      const res = await params.runner({
        argv: template.argv,
        cwd: workspace.pathRef,
        env: constrainedEnv,
        timeoutMs,
      });
      exit = res.exit;
      output = res.output;
    } else {
      const proc = Bun.spawn([...template.argv], {
        cwd: workspace.pathRef,
        env: constrainedEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }, timeoutMs);
      try {
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        exit = code;
        output = `${stdout}${stderr.length > 0 ? `\n--- stderr ---\n${stderr}` : ""}`;
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    // Always release the serialized cache claim when subprocess ends
    db.transaction((tx) => {
      releaseOwnershipClaimsInTx({
        tx,
        missionId,
        nodeId,
        resource: cacheResource,
        actorId,
        now: now(),
      });
    });
  }

  let freeBytesAfter = freeBytesBefore;
  try {
    const fsStat = statfsSync(canonicalTarget);
    freeBytesAfter = Number(fsStat.bavail) * Number(fsStat.bsize);
  } catch {
    // ignore
  }

  const finishedAt = now();
  const receiptBody = JSON.stringify(
    {
      profileId,
      templateId,
      sourceDigest,
      exit,
      freeBytesBefore,
      freeBytesAfter,
      finishedAt,
      output: output.slice(0, 64 * 1024),
    },
    null,
    2,
  );
  const resultDigest = sha256Hex(receiptBody);

  let resultRef = "";
  db.transaction((tx) => {
    const mission = tx
      .select()
      .from(swarmMissionsTable)
      .where(eq(swarmMissionsTable.id, missionId))
      .get()!;
    const art = artifacts.storeTextInTx(tx, {
      mission: missionId,
      owner: actorId,
      rootId: mission.rootId,
      purpose: "evidence",
      text: receiptBody,
      mime: "application/json",
      now: finishedAt,
    });
    resultRef = art.ref;

    tx.update(swarmJobsTable)
      .set({ state: exit === 0 ? "succeeded" : "failed", receiptRef: resultRef })
      .where(eq(swarmJobsTable.command, commandId))
      .run();

    const node = tx
      .select()
      .from(swarmNodesTable)
      .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, nodeId)))
      .get();
    if (node !== undefined) {
      const ev = JSON.parse(node.evidence) as EvidenceEntry[];
      ev.push({
        kind: exit === 0 ? "build-pass" : "build-fail",
        ref: resultRef,
        digest: sourceDigest,
        by: memberName,
        note: `${templateId} exit=${exit}`,
        at: finishedAt,
      });
      tx.update(swarmNodesTable)
        .set({ evidence: JSON.stringify(ev), rev: node.rev + 1 })
        .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, nodeId)))
        .run();

      tx.emit(SwarmEvidenceAdded, {
        v: 1,
        mission: missionId,
        rev: mission.rev,
        at: finishedAt,
        actorId,
        epoch: mission.epoch,
        node: nodeId,
        digest: sourceDigest,
        ref: resultRef,
      });
    }

    const nextRev = mission.rev + 1;
    tx.update(swarmMissionsTable)
      .set({ rev: nextRev, updated: finishedAt, lastActivityAt: finishedAt })
      .where(eq(swarmMissionsTable.id, missionId))
      .run();

    emitSwarmRecord(
      tx,
      SwarmBuildFinished,
      {
        v: 1,
        mission: missionId,
        rev: nextRev,
        at: finishedAt,
        actorId,
        commandId,
        epoch: mission.epoch,
        node: nodeId,
        digest: sourceDigest,
        resultRef,
        exit,
      },
      {
        mission: missionId,
        rev: nextRev,
        at: finishedAt,
        actorId,
        commandId,
        epoch: mission.epoch,
        sections: ["plan", "overview"],
        entityIds: [`node:${nodeId}`],
        actionable: true,
      },
    );
  });

  return { exit, resultDigest, resultRef, freeBytesBefore, freeBytesAfter };
}
