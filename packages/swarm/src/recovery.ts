import { existsSync } from "node:fs";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { SwarmActor } from "./acl.ts";
import { makeSwarmId } from "./artifacts.ts";
import type { SwarmArtifactRegistry, SwarmTx } from "./artifacts.ts";
import { enqueueCommandInTx } from "./commands.ts";
import { WAKE_BUNDLE_MAX_POSTS } from "./contracts.ts";
import type { Goal, MemberRole, MemberState, ModelSpec, WorkspaceMode } from "./contracts.ts";
import {
  swarmAssignmentsTable,
  swarmCommandsTable,
  swarmGenerationsTable,
  swarmInboxTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPostsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { isMemberStoppedByUser } from "./forensics.ts";
import { SwarmMemberChanged, SwarmWorkspaceChanged } from "./records.ts";

const WORKER_VISIBLE_ACTIONS: readonly string[] = [
  "swarm.status",
  "swarm.snapshot",
  "swarm.read",
  "swarm.post",
  "swarm.wait",
  "swarm.thread",
  "swarm.channel",
  "swarm.models",
  "swarm.plan.get",
  "swarm.work.report",
  "swarm.decision",
  "swarm.artifact.read",
  "swarm.artifact.import",
  "swarm.edit",
];

const COORDINATOR_EXTRA_ACTIONS: readonly string[] = [
  "swarm.add",
  "swarm.model",
  "swarm.kill",
  "swarm.plan.patch",
  "swarm.build",
  "swarm.reverse.answer",
  "swarm.land",
  "swarm.finish",
];

export function visibleActionsForRole(role: MemberRole): string[] {
  return role === "coordinator"
    ? [...WORKER_VISIBLE_ACTIONS, ...COORDINATOR_EXTRA_ACTIONS]
    : [...WORKER_VISIBLE_ACTIONS];
}

function findOriginalMemberBriefInTx(
  tx: SwarmTx,
  missionId: string,
  memberName: string,
): string | null {
  const prevProvisions = tx
    .select({ payloadJson: swarmCommandsTable.payloadJson, gen: swarmCommandsTable.gen })
    .from(swarmCommandsTable)
    .where(
      and(
        eq(swarmCommandsTable.m, missionId),
        eq(swarmCommandsTable.member, memberName),
        eq(swarmCommandsTable.kind, "provision"),
      ),
    )
    .orderBy(desc(swarmCommandsTable.gen))
    .all();

  for (const row of prevProvisions) {
    try {
      const payload = JSON.parse(row.payloadJson) as {
        briefText?: unknown;
        originalBriefText?: unknown;
      };
      if (typeof payload.originalBriefText === "string" && payload.originalBriefText.trim().length > 0) {
        return payload.originalBriefText;
      }
      if (typeof payload.briefText === "string" && payload.briefText.trim().length > 0) {
        return payload.briefText;
      }
    } catch {
      // Ignore malformed historical payload
    }
  }

  const briefPosts = tx
    .select({ inlineBody: swarmPostsTable.inlineBody, preview: swarmPostsTable.preview })
    .from(swarmPostsTable)
    .where(and(eq(swarmPostsTable.m, missionId), eq(swarmPostsTable.kind, "brief")))
    .orderBy(asc(swarmPostsTable.seq))
    .all();
  const prefix = `@${memberName}`;
  for (const post of briefPosts) {
    const text = post.inlineBody ?? post.preview;
    if (text === prefix || text.startsWith(`${prefix} `) || text.startsWith(`${prefix}\n`)) {
      const stripped = text.slice(prefix.length).trim();
      if (stripped.length > 0) return stripped;
    }
  }
  return null;
}

export function buildCoordinatorRecoveryNoteInTx(params: {
  tx: SwarmTx;
  missionId: string;
  previousState: string;
  previousReason?: string | null;
  resumeReason: string;
}): string {
  const { tx, missionId, previousState, previousReason, resumeReason } = params;
  const nodes = tx
    .select({
      id: swarmNodesTable.id,
      title: swarmNodesTable.title,
      state: swarmNodesTable.state,
      required: swarmNodesTable.required,
      kind: swarmNodesTable.kind,
      owner: swarmNodesTable.owner,
    })
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all()
    .filter((n) => n.kind !== "coordination");

  const requiredNodes = nodes.filter((n) => n.required === 1);
  const acceptedNodes = requiredNodes.filter((n) => n.state === "accepted");
  const openNodes = nodes.filter((n) => n.state !== "accepted" && n.state !== "cancelled");

  const members = tx
    .select()
    .from(swarmMembersTable)
    .where(eq(swarmMembersTable.m, missionId))
    .orderBy(asc(swarmMembersTable.name))
    .all()
    .filter((m) => m.name !== "coordinator" && m.state !== "killed" && m.state !== "retiring");

  const workspaces = tx
    .select()
    .from(swarmWorkspacesTable)
    .where(eq(swarmWorkspacesTable.m, missionId))
    .all();
  const wsById = new Map(workspaces.map((w) => [w.id, w]));

  const lines: string[] = [
    `Mission resumed from "${previousState}" state. Resume reason: ${resumeReason}`,
  ];
  if (previousReason && previousReason.trim().length > 0) {
    lines.push(`Previous stop reason: ${previousReason.trim()}`);
  }
  if (requiredNodes.length > 0) {
    lines.push(`Plan progress: ${acceptedNodes.length}/${requiredNodes.length} required nodes accepted (${openNodes.length} open).`);
  }
  if (members.length > 0) {
    const memberSummaries = members.map((m) => {
      const ws = wsById.get(m.workspace);
      const wsHint =
        ws && ws.mode !== "inherit" && ws.treeId
          ? `worktree ${ws.treeId} (${ws.state})`
          : ws?.mode ?? "inherit";
      const stopNote = isMemberStoppedByUser(m) ? ", stopped-by-user" : "";
      return `@${m.name} [${m.role}, ${m.state}${stopNote}, ${wsHint}]`;
    });
    lines.push(`Surviving members: ${memberSummaries.join("; ")}`);
    const hasUserStopped = members.some((m) => isMemberStoppedByUser(m));
    lines.push(
      hasUserStopped
        ? "Mention stopped members (@name) to revive them; members marked stopped-by-user require owner resume."
        : "Mention any stopped member (@name) in swarm.post to automatically revive them in their existing workspace.",
    );
  }
  return lines.join("\n");
}

/** Persist or clear `stoppedByUser` on one mission member. */
export function setMemberStoppedByUserInTx(params: {
  tx: SwarmTx;
  missionId: string;
  memberName: string;
  stoppedByUser: boolean;
  reason?: string;
  now: number;
}): boolean {
  const { tx, missionId, memberName, stoppedByUser, reason, now } = params;
  const member = tx
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, memberName)))
    .get();
  if (member === undefined || member.state === "killed") return false;
  let nextPolicyJson = member.policy;
  try {
    const parsed = JSON.parse(member.policy) as Record<string, unknown>;
    if (stoppedByUser) {
      parsed.stoppedByUser = true;
    } else {
      delete parsed.stoppedByUser;
    }
    nextPolicyJson = JSON.stringify(parsed);
  } catch {
    // Keep existing policy JSON if malformed
  }
  tx.update(swarmMembersTable)
    .set({
      stoppedByUser: stoppedByUser ? 1 : 0,
      policy: nextPolicyJson,
      ...(stoppedByUser ? { state: "stopped", wait: null } : {}),
      ...(reason !== undefined ? { reason: reason.slice(0, 460) } : {}),
      lastActive: now,
      rev: member.rev + 1,
    })
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, member.id)))
    .run();
  return true;
}

/** Clear `stoppedByUser` on one member (or all mission members when omitted) on owner resume. */
export function clearStoppedByUserInTx(
  tx: SwarmTx,
  missionId: string,
  memberName?: string,
): number {
  const rows = tx
    .select()
    .from(swarmMembersTable)
    .where(
      memberName === undefined
        ? and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.stoppedByUser, 1))
        : and(
            eq(swarmMembersTable.m, missionId),
            eq(swarmMembersTable.name, memberName),
            eq(swarmMembersTable.stoppedByUser, 1),
          ),
    )
    .all();
  for (const row of rows) {
    let nextPolicyJson = row.policy;
    try {
      const parsed = JSON.parse(row.policy) as Record<string, unknown>;
      delete parsed.stoppedByUser;
      nextPolicyJson = JSON.stringify(parsed);
    } catch {
      // Keep existing policy JSON
    }
    tx.update(swarmMembersTable)
      .set({ stoppedByUser: 0, policy: nextPolicyJson, rev: row.rev + 1 })
      .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, row.id)))
      .run();
  }
  return rows.length;
}

export interface ReviveMemberResult {
  readonly command: string;
  readonly rev: number;
  readonly gen: number;
  readonly reactivatedWorkspace: string | null;
}

/**
 * Re-provision a `stopped` or `blocked` non-killed member into generation `g + 1`,
 * reusing its retained workspace/worktree when present on disk.
 */
export function reviveStoppedMemberInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  member: typeof swarmMembersTable.$inferSelect;
  actor: SwarmActor;
  key: string;
  now: number;
  modelOverride?: ModelSpec;
  recoveryNote?: string;
  allowStoppedByUser?: boolean;
}): ReviveMemberResult | null {
  const { tx, artifacts, missionId, member, actor, key, now } = params;

  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined || mission.state !== "running") return null;

  const prevState = member.state as MemberState;
  if (prevState !== "stopped" && prevState !== "blocked") return null;

  const allowUserStopped =
    params.allowStoppedByUser === true ||
    actor.kind === "owner" ||
    actor.principalId === "handler:swarm/resume";
  if (isMemberStoppedByUser(member) && !allowUserStopped) return null;

  // Deduplicate bursts: never enqueue a second provision/switch while a newer generation
  // lifecycle command is pending or in-flight. Stale commands for an already ended generation
  // (gen <= member.gen) must not block reviving gen + 1.
  const activeLifecycleCmds = tx
    .select({ id: swarmCommandsTable.id, gen: swarmCommandsTable.gen, state: swarmCommandsTable.state })
    .from(swarmCommandsTable)
    .where(
      and(
        eq(swarmCommandsTable.m, missionId),
        eq(swarmCommandsTable.member, member.name),
        inArray(swarmCommandsTable.kind, ["provision", "switch-model"]),
        inArray(swarmCommandsTable.state, ["pending", "claimed"]),
      ),
    )
    .all();
  if (activeLifecycleCmds.some((c) => (c.gen ?? 0) > member.gen)) return null;
  const stalePendingIds = activeLifecycleCmds
    .filter((c) => c.state === "pending" && (c.gen ?? 0) <= member.gen)
    .map((c) => c.id);
  if (stalePendingIds.length > 0) {
    tx.update(swarmCommandsTable)
      .set({ state: "cancelled", reason: "Superseded by member recovery" })
      .where(and(eq(swarmCommandsTable.m, missionId), inArray(swarmCommandsTable.id, stalePendingIds)))
      .run();
  }

  const rootWorkspace = tx
    .select()
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, "ws_root")))
    .get();
  const wsRow = tx
    .select()
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, member.workspace)))
    .get();
  if (rootWorkspace === undefined || wsRow === undefined) return null;

  const missionPolicy = JSON.parse(mission.policy) as { defaultWorkspaceMode?: string };
  const missionWorkspaceMode = missionPolicy.defaultWorkspaceMode ?? "inherit";

  let reuseWorkspace = true;
  let treeId: string | undefined;
  let cwd = wsRow.pathRef;
  let reactivatedWorkspace: string | null = null;

  if (wsRow.mode !== "inherit") {
    const hasRetainedTree =
      wsRow.state !== "removed" &&
      wsRow.treeId !== null &&
      wsRow.pathRef.length > 0 &&
      existsSync(wsRow.pathRef);
    if (hasRetainedTree) {
      reuseWorkspace = true;
      treeId = wsRow.treeId!;
      cwd = wsRow.pathRef;
      if (wsRow.state !== "active") {
        tx.update(swarmWorkspacesTable)
          .set({ state: "active" })
          .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, wsRow.id)))
          .run();
        emitSwarmRecord(
          tx,
          SwarmWorkspaceChanged,
          {
            v: 1,
            mission: missionId,
            rev: mission.rev,
            at: now,
            actorId: actor.principalId,
            epoch: mission.epoch,
            workspace: wsRow.id,
            mode: wsRow.mode as WorkspaceMode,
            state: "active",
            ...(wsRow.treeId ? { treeId: wsRow.treeId } : {}),
          },
          {
            mission: missionId,
            rev: mission.rev,
            at: now,
            actorId: actor.principalId,
            epoch: mission.epoch,
            sections: ["roster", "overview"],
            entityIds: [`workspace:${wsRow.id}`],
            actionable: false,
          },
        );
        reactivatedWorkspace = wsRow.treeId ?? wsRow.id;
      }
    } else {
      // Worktree was never created or was removed on disk: ask supervisor to provision a fresh one.
      reuseWorkspace = false;
      treeId = undefined;
      cwd = rootWorkspace.pathRef;
      if (wsRow.state !== "active" || wsRow.treeId !== null) {
        tx.update(swarmWorkspacesTable)
          .set({ state: "active", treeId: null, pathRef: rootWorkspace.pathRef })
          .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, wsRow.id)))
          .run();
      }
    }
  }

  // Close any lingering open assignments for this member so the new generation can bind cleanly.
  tx.update(swarmAssignmentsTable)
    .set({ state: "cancelled", ended: now })
    .where(
      and(
        eq(swarmAssignmentsTable.m, missionId),
        eq(swarmAssignmentsTable.member, member.name),
        inArray(swarmAssignmentsTable.state, ["queued", "running"]),
      ),
    )
    .run();

  // Retire any open current generation row and capture a live owned session for clean teardown.
  const currentGen = tx
    .select()
    .from(swarmGenerationsTable)
    .where(
      and(
        eq(swarmGenerationsTable.m, missionId),
        eq(swarmGenerationsTable.member, member.id),
        eq(swarmGenerationsTable.isCurrent, 1),
      ),
    )
    .get();
  const oldSession =
    currentGen !== undefined &&
    currentGen.ownsSession === 1 &&
    currentGen.session !== null &&
    currentGen.ended === null
      ? currentGen.session
      : undefined;

  if (currentGen !== undefined) {
    tx.update(swarmGenerationsTable)
      .set({ isCurrent: 0, status: "ended", ended: currentGen.ended ?? now })
      .where(
        and(
          eq(swarmGenerationsTable.m, missionId),
          eq(swarmGenerationsTable.member, member.id),
          eq(swarmGenerationsTable.gen, currentGen.gen),
        ),
      )
      .run();
  }

  const nextGen = member.gen + 1;
  const nextStartKey = `${missionId}:${member.id}:g${nextGen}`;
  const nextModel: ModelSpec = params.modelOverride ?? (JSON.parse(member.model) as ModelSpec);

  tx.insert(swarmGenerationsTable)
    .values({
      m: missionId,
      member: member.id,
      gen: nextGen,
      isCurrent: 1,
      startKey: nextStartKey,
      ownsSession: 1,
      session: null,
      mark: null,
      model: JSON.stringify(nextModel),
      status: "reserved",
      handoffMode: "replayed",
      bundleRef: null,
      previous: member.gen,
      launched: null,
      ended: null,
    })
    .run();

  let nextPolicyJson = member.policy;
  try {
    const parsed = JSON.parse(member.policy) as Record<string, unknown>;
    delete parsed.stoppedByUser;
    nextPolicyJson = JSON.stringify(parsed);
  } catch {
    // Keep existing policy JSON
  }

  tx.update(swarmMembersTable)
    .set({
      gen: nextGen,
      model: JSON.stringify(nextModel),
      state: "provisioning",
      wait: null,
      reason: null,
      stoppedByUser: 0,
      wakeStreak: 0,
      wakeFingerprint: null,
      wakeTripped: 0,
      policy: nextPolicyJson,
      lastActive: now,
      rev: member.rev + 1,
    })
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, member.id)))
    .run();

  // Claim any pending inbox items so the revived turn delivers them without duplicate follow-up wakes.
  const pendingInbox = tx
    .select({ seq: swarmInboxTable.seq })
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
  const wakeSeqs = pendingInbox.slice(0, WAKE_BUNDLE_MAX_POSTS).map((r) => r.seq);
  const wakeOp = wakeSeqs.length > 0 ? makeSwarmId("op_revive") : undefined;
  if (wakeSeqs.length > 0 && wakeOp !== undefined) {
    tx.update(swarmInboxTable)
      .set({ state: "claimed", op: wakeOp })
      .where(
        and(
          eq(swarmInboxTable.m, missionId),
          eq(swarmInboxTable.member, member.name),
          eq(swarmInboxTable.state, "pending"),
          inArray(swarmInboxTable.seq, wakeSeqs),
        ),
      )
      .run();
  }

  const seqHint =
    wakeSeqs.length > 0 ? ` Unread board messages waiting for you: ${wakeSeqs.map((s) => `#${s}`).join(", ")}.` : "";

  let originalBriefText: string;
  let briefText: string;
  if (member.role === "coordinator") {
    const goal = JSON.parse(mission.goal) as Goal;
    originalBriefText = [goal.title, goal.line, goal.details]
      .filter((part, index, parts) => part && parts.indexOf(part) === index)
      .join("\n");
    const parts = [
      params.recoveryNote,
      seqHint.trim(),
      "",
      "Original mission goal:",
      originalBriefText,
    ].filter((part): part is string => typeof part === "string" && part.length > 0);
    briefText = parts.join("\n");
  } else {
    originalBriefText =
      findOriginalMemberBriefInTx(tx, missionId, member.name) ??
      "Continue your assigned work in this mission.";
    const header = [
      `[Recovered session gen=${nextGen}]${params.recoveryNote ? ` ${params.recoveryNote}` : ""}${seqHint}`,
      "Original assignment:",
      originalBriefText,
    ];
    briefText = header.join("\n\n");
  }

  const role = member.role as MemberRole;
  const cmd = enqueueCommandInTx({
    tx,
    artifacts,
    missionId,
    actor,
    key,
    kind: "provision",
    member: member.name,
    gen: nextGen,
    payload: {
      memberId: member.id,
      memberName: member.name,
      role,
      model: nextModel,
      workspaceId: member.workspace,
      workspaceMode: wsRow.mode,
      missionWorkspaceMode,
      repo: rootWorkspace.pathRef,
      base: rootWorkspace.base,
      cwd,
      ...(reuseWorkspace ? { reuseWorkspace: true } : {}),
      ...(treeId !== undefined ? { treeId } : {}),
      ...(wsRow.holder ? { holder: wsRow.holder } : {}),
      ...(oldSession !== undefined ? { oldSession, oldSessionReason: "session-replaced" } : {}),
      ...(wakeSeqs.length > 0 && wakeOp !== undefined ? { wakeSeqs, wakeOp } : {}),
      recovered: true,
      originalBriefText,
      visibleActions: visibleActionsForRole(role),
      briefText,
      startKey: nextStartKey,
    },
    now,
    sections: ["roster", "overview"],
    entityIds: [`member:${member.name}`],
  });

  emitSwarmRecord(
    tx,
    SwarmMemberChanged,
    {
      v: 1,
      mission: missionId,
      rev: cmd.rev,
      at: now,
      actorId: actor.principalId,
      commandId: cmd.command,
      epoch: mission.epoch,
      member: member.name,
      gen: nextGen,
      from: prevState,
      to: "provisioning",
      reason: (params.recoveryNote ?? "Reviving stopped member").slice(0, 460),
    },
    {
      mission: missionId,
      rev: cmd.rev,
      at: now,
      actorId: actor.principalId,
      commandId: cmd.command,
      epoch: mission.epoch,
      sections: ["roster", "overview"],
      entityIds: [`member:${member.name}`],
      actionable: true,
    },
  );

  return {
    command: cmd.command,
    rev: cmd.rev,
    gen: nextGen,
    reactivatedWorkspace,
  };
}
