import { and, asc, eq, inArray } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import type { SwarmActor } from "./acl.ts";
import { makeSwarmId } from "./artifacts.ts";
import type { SwarmArtifactRegistry, SwarmTx } from "./artifacts.ts";
import {
  SwarmDeniedError,
  SwarmDomainError,
  WAKE_BUNDLE_MAX_BYTES,
  WAKE_BUNDLE_MAX_POSTS,
} from "./contracts.ts";
import type { CommandState } from "./contracts.ts";
import type { SupervisorCommand } from "./actions.ts";
import {
  swarmCommandsTable,
  swarmGenerationsTable,
  swarmInboxTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { canonicalDigest } from "./external.ts";
import {
  WAKE_CIRCUIT_BREAKER_LIMIT,
  computeMemberProgressFingerprintInTx,
  isMemberStoppedByUser,
  readGitHead,
  tripWakeCircuitBreakerInTx,
} from "./forensics.ts";
import { SwarmCommandChanged, SwarmWakeQueued } from "./records.ts";

export interface EnqueueCommandResult {
  readonly mission: string;
  readonly command: string;
  readonly state: CommandState;
  readonly rev: number;
  readonly duplicate: boolean;
}

/**
 * Enqueue a durable supervisor command with strict idempotency deduplication BEFORE revision CAS (Section 3.9).
 * Same (mission, actor, key, digest) returns original command without error; different digest returns `conflict`.
 */
export function enqueueCommandInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  actor: SwarmActor;
  key: string;
  expectedRev?: number;
  kind: string;
  payload: Record<string, unknown>;
  member?: string | null;
  gen?: number | null;
  now: number;
  due?: number;
  sections?: string[];
  entityIds?: string[];
}): EnqueueCommandResult {
  const { tx, artifacts, missionId, actor, key, kind, payload, now } = params;
  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) {
    throw new SwarmDeniedError("mission-not-found", "Access denied");
  }

  const digest = canonicalDigest({
    kind,
    member: params.member ?? null,
    gen: params.gen ?? null,
    payload,
  });

  // Deduplicate authenticated principal + mission + key BEFORE checking expectedRev!
  const existing = tx
    .select()
    .from(swarmCommandsTable)
    .where(
      and(
        eq(swarmCommandsTable.m, missionId),
        eq(swarmCommandsTable.actor, actor.principalId),
        eq(swarmCommandsTable.key, key),
      ),
    )
    .get();
  if (existing !== undefined) {
    if (existing.digest !== digest) {
      throw new SwarmDomainError({
        status: "conflict",
        code: "idempotency-conflict",
        message: `Command key "${key}" already used with a different payload`,
        currentRev: mission.rev,
      });
    }
    return {
      mission: missionId,
      command: existing.id,
      state: existing.state as CommandState,
      rev: mission.rev,
      duplicate: true,
    };
  }

  // Control revision CAS check
  if (params.expectedRev !== undefined && mission.rev !== params.expectedRev) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "revision-mismatch",
      message: `Control revision mismatch: expected ${params.expectedRev}, current is ${mission.rev}`,
      currentRev: mission.rev,
    });
  }

  const commandId = makeSwarmId("cmd");
  const payloadJson = JSON.stringify(payload);
  const stored = artifacts.storeTextInTx(tx, {
    mission: missionId,
    owner: actor.principalId,
    rootId: mission.rootId,
    purpose: "handoff",
    text: payloadJson,
    mime: "application/json",
    now,
  });

  const nextRev = mission.rev + 1;
  tx.insert(swarmCommandsTable)
    .values({
      m: missionId,
      id: commandId,
      actor: actor.principalId,
      key,
      digest,
      kind,
      payloadRef: stored.ref,
      payloadJson,
      member: params.member ?? null,
      gen: params.gen ?? null,
      expectedRev: params.expectedRev ?? null,
      state: "pending",
      epoch: mission.epoch,
      fence: 0,
      due: params.due ?? now,
      resultRef: null,
      resultJson: null,
      reason: null,
    })
    .run();

  tx.update(swarmMissionsTable)
    .set({ rev: nextRev, updated: now, lastActivityAt: now })
    .where(eq(swarmMissionsTable.id, missionId))
    .run();

  emitSwarmRecord(
    tx,
    SwarmCommandChanged,
    {
      v: 1,
      mission: missionId,
      rev: nextRev,
      at: now,
      actorId: actor.principalId,
      commandId,
      epoch: mission.epoch,
      id: commandId,
      kind,
      state: "pending",
      fence: 0,
    },
    {
      mission: missionId,
      rev: nextRev,
      at: now,
      actorId: actor.principalId,
      commandId,
      epoch: mission.epoch,
      sections: params.sections ?? ["overview", "roster"],
      entityIds: params.entityIds ?? [`command:${commandId}`],
      actionable: true,
    },
  );

  return {
    mission: missionId,
    command: commandId,
    state: "pending",
    rev: nextRev,
    duplicate: false,
  };
}

/**
 * Claim up to `limit` pending commands across disjoint members (at most one active claim per member at a time).
 * Also reclaims stale claims from older epochs with an incremented fence (Section 3.1 & 3.8).
 */
export function claimCommandsInTx(params: {
  tx: SwarmTx;
  missionId: string;
  epoch: number;
  limit: number;
  batch?: string;
  now: number;
}): { commands: SupervisorCommand[]; more: boolean } {
  const { tx, missionId, epoch, limit, now } = params;
  const maxBatch = Math.min(32, Math.max(1, limit));

  // Find members currently holding an in-flight claim in the CURRENT epoch
  const activeClaimed = tx
    .select()
    .from(swarmCommandsTable)
    .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.state, "claimed")))
    .all();

  const command = (row: typeof swarmCommandsTable.$inferSelect, fence: number): SupervisorCommand => ({
    id: row.id,
    kind: row.kind,
    member: row.member,
    gen: row.gen,
    fence,
    payload: JSON.parse(row.payloadJson) as Record<string, unknown>,
    operationKey: `${missionId}:${row.id}:g${row.gen ?? 0}:${row.kind}`,
  });
  // A crash between committing a drain and persisting its workflow step must not strand the
  // coordinator. Only a retry of the original drain may see the same in-flight claims and fences.
  if (params.batch) {
    const replay = activeClaimed.filter((row) => row.epoch === epoch && row.claimBatch === params.batch);
    if (replay.length) return { commands: replay.map((row) => command(row, row.fence)), more: false };
  }

  const busyMembers = new Set<string>();
  const staleClaims: (typeof swarmCommandsTable.$inferSelect)[] = [];
  for (const row of activeClaimed) {
    if (row.epoch < epoch) {
      staleClaims.push(row);
    } else if (row.member !== null) {
      busyMembers.add(row.member);
    }
  }

  // Pending commands ordered by due ascending, id ascending
  const pending = tx
    .select()
    .from(swarmCommandsTable)
    .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.state, "pending")))
    .orderBy(asc(swarmCommandsTable.due), asc(swarmCommandsTable.id))
    .all();

  const candidates = [...staleClaims, ...pending.filter((p) => p.due <= now)];
  const claimed: SupervisorCommand[] = [];
  let more = false;

  for (const row of candidates) {
    if (row.member !== null && busyMembers.has(row.member)) {
      more = true;
      continue;
    }
    if (claimed.length >= maxBatch) {
      more = true;
      break;
    }
    const nextFence = row.fence + 1;
    tx.update(swarmCommandsTable)
      .set({ state: "claimed", epoch, fence: nextFence, claimBatch: params.batch ?? null })
      .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, row.id)))
      .run();

    if (row.member !== null) busyMembers.add(row.member);
    claimed.push(command(row, nextFence));
  }

  return { commands: claimed, more };
}

export function ackCommandInTx(params: {
  tx: SwarmTx;
  missionId: string;
  epoch: number;
  commandId: string;
  fence: number;
  status: "acknowledged" | "failed" | "uncertain" | "cancelled";
  outcomeRef?: string;
  result?: Record<string, unknown>;
  error?: string;
  actorId: string;
  now: number;
}): { rev: number; state: CommandState } {
  const { tx, missionId, epoch, commandId, fence, status, outcomeRef, result, error, actorId, now } = params;
  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");
  if (mission.epoch !== epoch) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "stale-epoch",
      message: `Stale supervisor epoch ${epoch}; active epoch is ${mission.epoch}`,
      currentRev: mission.rev,
    });
  }

  const cmd = tx
    .select()
    .from(swarmCommandsTable)
    .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, commandId)))
    .get();
  if (cmd === undefined) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "command-not-found",
      message: `Command "${commandId}" not found`,
    });
  }
  if (cmd.fence !== fence) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "stale-command-fence",
      message: `Command "${commandId}" fence mismatch: expected ${cmd.fence}, got ${fence}`,
      currentRev: mission.rev,
    });
  }

  const resultJson = result === undefined ? cmd.resultJson : JSON.stringify(result);
  const addedBytes =
    new TextEncoder().encode(cmd.payloadJson).byteLength +
    (resultJson ? new TextEncoder().encode(resultJson).byteLength : 0);

  tx.update(swarmCommandsTable)
    .set({
      state: status,
      resultRef: outcomeRef ?? cmd.resultRef,
      resultJson,
      reason: error ?? cmd.reason,
    })
    .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, commandId)))
    .run();

  const nextRev = mission.rev + 1;
  tx.update(swarmMissionsTable)
    .set({
      rev: nextRev,
      settledCommands: mission.settledCommands + 1,
      replayBytes: mission.replayBytes + addedBytes,
      updated: now,
    })
    .where(eq(swarmMissionsTable.id, missionId))
    .run();

  emitSwarmRecord(
    tx,
    SwarmCommandChanged,
    {
      v: 1,
      mission: missionId,
      rev: nextRev,
      at: now,
      actorId,
      commandId,
      epoch,
      id: commandId,
      kind: cmd.kind,
      state: status,
      fence,
      ...(outcomeRef === undefined ? {} : { resultRef: outcomeRef }),
    },
    {
      mission: missionId,
      rev: nextRev,
      at: now,
      actorId,
      commandId,
      epoch,
      sections: ["overview", "roster"],
      entityIds: [`command:${commandId}`],
      actionable: false,
    },
  );

  return { rev: nextRev, state: status };
}

export function getCommandView(params: {
  db: PluginDb;
  missionId: string;
  commandId: string;
  actor: SwarmActor;
}) {
  const { db, missionId, commandId, actor } = params;
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const cmd = db.client
    .select()
    .from(swarmCommandsTable)
    .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, commandId)))
    .get();
  if (cmd === undefined) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "command-not-found",
      message: `Command "${commandId}" not found`,
    });
  }

  // ACL: O and C see all; W/M/external see own unless owner/coordinator
  const canSeeAll =
    actor.kind === "owner" ||
    actor.kind === "internal" ||
    (actor.kind === "member" && actor.role === "coordinator");
  if (!canSeeAll && cmd.actor !== actor.principalId) {
    throw new SwarmDeniedError("command-access-denied", "Access denied");
  }

  return {
    mission: missionId,
    command: cmd.id,
    kind: cmd.kind,
    state: cmd.state as CommandState,
    ...(cmd.resultJson !== null ? { result: JSON.parse(cmd.resultJson) } : {}),
    resultRef: cmd.resultRef,
    reason: cmd.reason,
    fence: cmd.fence,
    rev: mission.rev,
  };
}

export function cancelPendingCommandsInTx(
  tx: SwarmTx,
  missionId: string,
  memberName?: string,
): number {
  const conds = [
    eq(swarmCommandsTable.m, missionId),
    inArray(swarmCommandsTable.state, ["pending"]),
  ];
  if (memberName !== undefined) {
    conds.push(eq(swarmCommandsTable.member, memberName));
  }
  const rows = tx
    .select()
    .from(swarmCommandsTable)
    .where(and(...conds))
    .all();
  if (rows.length === 0) return 0;
  tx.update(swarmCommandsTable)
    .set({ state: "cancelled", reason: "cancelled" })
    .where(and(...conds))
    .run();
  return rows.length;
}

export interface EnqueueWakeResult {
  readonly command: string;
  readonly rev: number;
  readonly wakeOp: string;
  readonly seqs: number[];
  readonly alreadyQueued: boolean;
}

/**
 * Atomically enqueue a single coalesced `wake` command for a bound Swarm member with unread
 * qualifying inbox rows. Deduplicates against any active (`pending`/`claimed`) wake for the same
 * `(mission, member, generation)` so bursts never spam duplicate wakes.
 */
export function enqueueWakeForMemberInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  member: typeof swarmMembersTable.$inferSelect;
  actorId: string;
  now: number;
  allowSettling?: boolean;
}): EnqueueWakeResult | null {
  const { tx, artifacts, missionId, member, actorId, now, allowSettling } = params;

  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined || mission.state !== "running") return null;

  if (!allowSettling && member.state !== "waiting") return null;
  if (
    member.state === "killed" ||
    member.state === "retiring" ||
    member.state === "switching" ||
    member.state === "blocked"
  ) {
    return null;
  }
  if (isMemberStoppedByUser(member)) return null;

  const generation = tx
    .select()
    .from(swarmGenerationsTable)
    .where(
      and(
        eq(swarmGenerationsTable.m, missionId),
        eq(swarmGenerationsTable.member, member.id),
        eq(swarmGenerationsTable.gen, member.gen),
        eq(swarmGenerationsTable.isCurrent, 1),
      ),
    )
    .get();
  if (
    generation === undefined ||
    generation.status !== "bound" ||
    generation.ended !== null ||
    generation.session === null
  ) {
    return null;
  }

  // Coalesce bursts: never enqueue a second wake while one is already pending or in-flight.
  const activeWake = tx
    .select({ id: swarmCommandsTable.id, payloadJson: swarmCommandsTable.payloadJson })
    .from(swarmCommandsTable)
    .where(
      and(
        eq(swarmCommandsTable.m, missionId),
        eq(swarmCommandsTable.member, member.name),
        eq(swarmCommandsTable.gen, member.gen),
        eq(swarmCommandsTable.kind, "wake"),
        inArray(swarmCommandsTable.state, ["pending", "claimed"]),
      ),
    )
    .get();
  if (activeWake !== undefined) {
    const existingPayload = JSON.parse(activeWake.payloadJson) as { wakeOp?: string; seqs?: number[] };
    return {
      command: activeWake.id,
      rev: mission.rev,
      wakeOp: existingPayload.wakeOp ?? "",
      seqs: Array.isArray(existingPayload.seqs) ? existingPayload.seqs : [],
      alreadyQueued: true,
    };
  }

  const pending = tx
    .select()
    .from(swarmInboxTable)
    .where(
      and(
        eq(swarmInboxTable.m, missionId),
        eq(swarmInboxTable.member, member.name),
        eq(swarmInboxTable.state, "pending"),
      ),
    )
    .orderBy(asc(swarmInboxTable.seq))
    .all();

  const mPolicy = JSON.parse(member.policy) as { waitMode?: "mentions" | "all" };
  const qualifying =
    mPolicy.waitMode === "all"
      ? pending
      : pending.filter((row) => !row.reason.startsWith("channel:"));
  if (qualifying.length === 0) return null;

  const wsRow = tx
    .select({ pathRef: swarmWorkspacesTable.pathRef })
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, member.workspace)))
    .get();
  const gitHead = readGitHead(wsRow?.pathRef);
  const progressFp = computeMemberProgressFingerprintInTx(tx, missionId, member, gitHead);

  if (member.wakeTripped === 1) {
    if (member.wakeFingerprint === null || progressFp === member.wakeFingerprint) {
      return null;
    }
  } else if (
    member.wakeFingerprint !== null &&
    progressFp === member.wakeFingerprint &&
    member.wakeStreak >= WAKE_CIRCUIT_BREAKER_LIMIT
  ) {
    tripWakeCircuitBreakerInTx({
      tx,
      artifacts,
      missionId,
      member,
      fingerprint: progressFp,
      now,
      actorId,
    });
    return null;
  }

  const nextWakeStreak =
    member.wakeTripped === 1 || member.wakeFingerprint === null || progressFp !== member.wakeFingerprint
      ? 1
      : member.wakeStreak + 1;

  const seqs = qualifying.slice(0, WAKE_BUNDLE_MAX_POSTS).map((p) => p.seq);
  const wakeOp = makeSwarmId("op_wake");
  const cmd = enqueueCommandInTx({
    tx,
    artifacts,
    missionId,
    actor: { kind: "internal", principalId: "handler:swarm/wake", badge: "system" },
    key: `wake:${member.name}:g${member.gen}:${seqs[0]}-${seqs[seqs.length - 1]}`,
    kind: "wake",
    member: member.name,
    gen: member.gen,
    payload: {
      memberId: member.id,
      memberName: member.name,
      session: generation.session,
      seqs,
      wakeOp,
      maxBytes: WAKE_BUNDLE_MAX_BYTES,
    },
    now,
    sections: ["roster", "board"],
    entityIds: [`member:${member.name}`],
  });

  tx.update(swarmInboxTable)
    .set({ state: "claimed", op: wakeOp })
    .where(
      and(
        eq(swarmInboxTable.m, missionId),
        eq(swarmInboxTable.member, member.name),
        eq(swarmInboxTable.state, "pending"),
        inArray(swarmInboxTable.seq, seqs),
      ),
    )
    .run();

  tx.update(swarmMembersTable)
    .set({
      state: "queued",
      wait: null,
      wakeStreak: nextWakeStreak,
      wakeFingerprint: progressFp,
      wakeTripped: 0,
      lastActive: now,
      rev: member.rev + 1,
    })
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, member.id)))
    .run();

  tx.emit(SwarmWakeQueued, {
    v: 1,
    mission: missionId,
    rev: cmd.rev,
    at: now,
    actorId,
    commandId: cmd.command,
    epoch: mission.epoch,
    member: member.name,
    gen: member.gen,
    op: wakeOp,
    seqs,
  });

  return {
    command: cmd.command,
    rev: cmd.rev,
    wakeOp,
    seqs,
    alreadyQueued: false,
  };
}
