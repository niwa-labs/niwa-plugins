import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import type { SwarmActor } from "./acl.ts";
import { sha256Hex } from "./artifacts.ts";
import type { SwarmArtifactRegistry } from "./artifacts.ts";
import { SwarmDeniedError, SwarmDomainError } from "./contracts.ts";
import type { EvidenceEntry } from "./contracts.ts";
import {
  swarmClaimsTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { SwarmEvidenceAdded, SwarmNodeChanged } from "./records.ts";
import { assertNoSymlinkEscape, normalizeOwnedPath, pathCoveredByPrefix } from "./workspace.ts";

export const EMPTY_FILE_DIGEST = sha256Hex("");

/**
 * Mandatory 3A Restricted Edit Broker (`swarm.edit`):
 * - Validates caller is a bound active member generation assigned to `node` (never owner).
 * - Validates live write claim matching `(mission, node, member, fence)` covering `path`.
 * - Rejects absolute paths, `..`, globs, and symlink escapes (fail closed!).
 * - Verifies expected file digest on disk BEFORE applying the edit atomically.
 * - Records evidence artifact + invalidates stale acceptances if a previously accepted/submitted node is edited.
 */
export async function executeRestrictedEdit(params: {
  db: PluginDb;
  artifacts: SwarmArtifactRegistry;
  actor: SwarmActor;
  nodeId: string;
  path: string;
  fence: number;
  expectedDigest: string;
  patchRef?: string;
  content?: string;
  now: number;
}): Promise<{ mission: string; rev: number; digest: string; evidenceRef: string }> {
  const { db, artifacts, actor, nodeId, fence, expectedDigest, now } = params;
  if (actor.kind !== "member") {
    throw new SwarmDeniedError("edit-member-only", "Only assigned Swarm members may invoke swarm.edit");
  }

  const missionId = actor.mission;
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const node = db.client
    .select()
    .from(swarmNodesTable)
    .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, nodeId)))
    .get();
  if (node === undefined) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "node-not-found",
      message: `Work node "${nodeId}" does not exist`,
    });
  }
  if (node.owner !== actor.memberName) {
    throw new SwarmDeniedError("not-node-owner", `Member "${actor.memberName}" is not assigned to node "${nodeId}"`);
  }

  const workspace = db.client
    .select()
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, actor.workspaceId)))
    .get();
  if (workspace === undefined) {
    throw new SwarmDomainError({
      status: "unavailable",
      code: "workspace-missing",
      message: "Member workspace is not bound",
    });
  }

  const { path: cleanRel } = normalizeOwnedPath(params.path);
  // Check live write claim fence for this node & member on this physical resource
  const activeClaims = db.client
    .select()
    .from(swarmClaimsTable)
    .where(
      and(
        eq(swarmClaimsTable.resource, workspace.physicalKey),
        eq(swarmClaimsTable.m, missionId),
        eq(swarmClaimsTable.node, nodeId),
        eq(swarmClaimsTable.member, actor.memberName),
        eq(swarmClaimsTable.mode, "write"),
        eq(swarmClaimsTable.fence, fence),
        isNull(swarmClaimsTable.released),
      ),
    )
    .all();

  if (activeClaims.length === 0) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "stale-claim-fence",
      message: `No active write claim at fence ${fence} for member "${actor.memberName}" on node "${nodeId}"`,
      currentRev: mission.rev,
    });
  }
  const covered = activeClaims.some((c) => pathCoveredByPrefix(cleanRel, c.prefix));
  if (!covered) {
    throw new SwarmDeniedError(
      "path-outside-claim",
      `Path "${cleanRel}" is outside owned write claims for node "${nodeId}"`,
    );
  }

  // Resolve content from inline content or scoped patchRef
  let nextContent: string;
  if (params.content !== undefined) {
    nextContent = params.content;
  } else if (params.patchRef !== undefined) {
    const chunk = await artifacts.readTextChunk(db, {
      ref: params.patchRef,
      mission: missionId,
      rootId: mission.rootId,
      offset: 0,
      maxBytes: 24 * 1024,
    });
    nextContent = chunk.text;
  } else {
    throw new SwarmDomainError({
      status: "invalid",
      code: "missing-edit-content",
      message: "Either content or patchRef must be provided",
    });
  }

  // Enforce no symlink escape & containment inside workspace root
  const workspaceRoot = workspace.pathRef;
  const fullTargetPath = assertNoSymlinkEscape(workspaceRoot, cleanRel);

  // Verify expectedDigest against live file on disk
  const currentBytes = existsSync(fullTargetPath) ? readFileSync(fullTargetPath) : new Uint8Array(0);
  const actualDigest = sha256Hex(currentBytes);
  if (actualDigest !== expectedDigest && !(currentBytes.byteLength === 0 && expectedDigest === "EMPTY")) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "stale-file-digest",
      message: `Expected digest ${expectedDigest} for "${cleanRel}", found ${actualDigest}`,
      currentRev: mission.rev,
    });
  }

  // Re-verify parent directory containment before creating directories / atomic write
  mkdirSync(dirname(fullTargetPath), { recursive: true });
  assertNoSymlinkEscape(workspaceRoot, cleanRel);

  const nextBytes = new TextEncoder().encode(nextContent);
  const nextDigest = sha256Hex(nextBytes);
  const tmpPath = `${fullTargetPath}.swarm-tmp-${fence}-${now}`;
  writeFileSync(tmpPath, nextBytes);
  renameSync(tmpPath, fullTargetPath);

  // Record evidence + invalidate prior acceptance if node was submitted/accepted (Section 3.6)
  return db.transaction((tx) => {
    const curMission = tx
      .select()
      .from(swarmMissionsTable)
      .where(eq(swarmMissionsTable.id, missionId))
      .get()!;
    const curNode = tx
      .select()
      .from(swarmNodesTable)
      .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, nodeId)))
      .get()!;

    const receiptText = JSON.stringify(
      {
        node: nodeId,
        member: actor.memberName,
        generation: actor.generation,
        path: cleanRel,
        fence,
        beforeDigest: actualDigest,
        afterDigest: nextDigest,
        at: now,
      },
      null,
      2,
    );
    const art = artifacts.storeTextInTx(tx, {
      mission: missionId,
      owner: actor.principalId,
      rootId: curMission.rootId,
      purpose: "evidence",
      text: receiptText,
      mime: "application/json",
      now,
    });

    const evidence = JSON.parse(curNode.evidence) as EvidenceEntry[];
    evidence.push({
      kind: "edit",
      ref: art.ref,
      digest: nextDigest,
      by: actor.memberName,
      note: cleanRel,
      at: now,
    });

    const invalidated = curNode.state === "accepted" || curNode.state === "submitted";
    const nextNodeState = invalidated ? "running" : curNode.state;
    const nextNodeRev = curNode.rev + 1;
    const nextRev = curMission.rev + 1;

    tx.update(swarmNodesTable)
      .set({
        state: nextNodeState,
        digest: nextDigest,
        evidence: JSON.stringify(evidence),
        rev: nextNodeRev,
      })
      .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, nodeId)))
      .run();

    tx.update(swarmMissionsTable)
      .set({ rev: nextRev, updated: now, lastActivityAt: now })
      .where(eq(swarmMissionsTable.id, missionId))
      .run();

    emitSwarmRecord(
      tx,
      SwarmEvidenceAdded,
      {
        v: 1,
        mission: missionId,
        rev: nextRev,
        at: now,
        actorId: actor.principalId,
        epoch: curMission.epoch,
        node: nodeId,
        digest: nextDigest,
        ref: art.ref,
      },
      {
        mission: missionId,
        rev: nextRev,
        at: now,
        actorId: actor.principalId,
        epoch: curMission.epoch,
        sections: ["plan", "overview"],
        entityIds: [`node:${nodeId}`],
        actionable: false,
      },
    );

    if (invalidated) {
      tx.emit(SwarmNodeChanged, {
        v: 1,
        mission: missionId,
        rev: nextRev,
        at: now,
        actorId: actor.principalId,
        epoch: curMission.epoch,
        node: nodeId,
        nodeRev: nextNodeRev,
        state: "running",
        member: actor.memberName,
      });
    }

    return {
      mission: missionId,
      rev: nextRev,
      digest: nextDigest,
      evidenceRef: art.ref,
    };
  });
}
