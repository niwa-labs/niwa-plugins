import { and, eq, inArray, isNull } from "drizzle-orm";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { gitWorktreeCleanup, gitWorktreeGet, gitWorktreeUnpin } from "@niwa-labs/niwa/git/records";
import type { WorktreeCleanupPolicy, WorktreeCleanupResult } from "@niwa-labs/niwa/git/records";
import { sessionEnd, sessionInterrupt, sessionOperationCancel } from "@niwa-labs/niwa/sessions/records";
import { workflowCancel } from "@niwa-labs/niwa/workflow/records";
import type { SwarmArtifactRegistry } from "./artifacts.ts";
import { cancelPendingCommandsInTx } from "./commands.ts";
import { TERMINAL_MISSION_STATES } from "./contracts.ts";
import type { MissionState } from "./contracts.ts";
import {
  swarmAssignmentsTable,
  swarmCommandsTable,
  swarmGenerationsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmReverseRequestsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { emitMissionRollupInTx } from "./projector.ts";
import { SwarmClosed, SwarmStateChanged } from "./records.ts";
import { missionCleanupPolicy } from "./roster.ts";
import { releaseOwnershipClaimsInTx } from "./workspace.ts";

export interface CleanupResult {
  readonly mission: string;
  readonly finalState: "completed" | "cancelled" | "failed" | "closing";
  readonly endedSessions: string[];
  readonly releasedClaims: number;
  readonly removedWorktrees: string[];
  readonly unpinnedWorktrees: string[];
  readonly retainedAssets: string[];
  readonly debt: string[];
}

const DIRTY_RETAINED_REASONS: ReadonlySet<string> = new Set([
  "dirty",
  "unlanded",
  "head-mismatch",
  "unverifiable",
  "detached-head",
]);

function isUnregisteredActionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /unknown action|not registered|no action/i.test(msg);
}

/**
 * Idempotent mission cleanup handler (Section 3.1):
 * 1. Closes admission (`closing`).
 * 2. Cancels pending commands & queued host operations, interrupts active turns, ends every owned physical generation.
 * 3. Ends every owned session before touching managed worktrees.
 * 4. Cleans managed worktrees via `git.worktree.cleanup` according to policy (`"on-land" | "always" | "keep"`),
 *    NEVER touching `"inherit"` checkouts, and retaining dirty/unlanded/mismatched trees as `dirty-retained`.
 * 5. Releases this mission's ownership on success. On uncertainty, retains claims and cleanup debt for retry.
 */
export async function runMissionCleanup(params: {
  api: PluginApi;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  targetOutcome: "completed" | "cancelled" | "failed";
  reason: string;
  actorId: string;
  cleanup?: WorktreeCleanupPolicy;
  pausedRun?: string;
  now: () => number;
}): Promise<CleanupResult> {
  const { api, artifacts, missionId, targetOutcome, reason, actorId, now } = params;
  const db = api.db;

  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (!mission || TERMINAL_MISSION_STATES.has(mission.state as MissionState)) {
    return {
      mission: missionId,
      finalState: (mission?.state ?? targetOutcome) as CleanupResult["finalState"],
      endedSessions: [],
      releasedClaims: 0,
      removedWorktrees: [],
      unpinnedWorktrees: [],
      retainedAssets: [],
      debt: [],
    };
  }

  const policy: WorktreeCleanupPolicy = params.cleanup ?? missionCleanupPolicy(mission);

  // Step 1: Close admission immediately
  db.transaction((tx) => {
    const cur = tx
      .select()
      .from(swarmMissionsTable)
      .where(eq(swarmMissionsTable.id, missionId))
      .get()!;
    const prevState = cur.state as MissionState;
    if (prevState !== "closing" && prevState !== "completed" && prevState !== "cancelled" && prevState !== "failed") {
      const nextRev = cur.rev + 1;
      tx.update(swarmMissionsTable)
        .set({ state: "closing", closingReason: reason, nextTick: null, rev: nextRev, updated: now() })
        .where(eq(swarmMissionsTable.id, missionId))
        .run();
      emitSwarmRecord(
        tx,
        SwarmStateChanged,
        {
          v: 1,
          mission: missionId,
          rev: nextRev,
          at: now(),
          actorId,
          epoch: cur.epoch,
          from: prevState,
          to: "closing",
          reason,
        },
        {
          mission: missionId,
          rev: nextRev,
          at: now(),
          actorId,
          epoch: cur.epoch,
          sections: ["overview"],
          entityIds: [missionId],
          actionable: false,
        },
      );
    }
    cancelPendingCommandsInTx(tx, missionId);
    tx.update(swarmReverseRequestsTable)
      .set({ state: "closed", resolved: now(), resolution: "mission-closed" })
      .where(and(eq(swarmReverseRequestsTable.m, missionId), eq(swarmReverseRequestsTable.state, "open")))
      .run();
  });

  const debt: string[] = [];
  const endedSessions: string[] = [];
  const removedWorktrees: string[] = [];
  const unpinnedWorktrees: string[] = [];
  const retainedAssets: string[] = [];

  if (params.pausedRun && mission.run === params.pausedRun) {
    // Includes a session the host may have opened just before losing its start receipt.
    // The engine owns those resources even when no generation binding reached Swarm.
    try {
      await api.call(workflowCancel, { run: params.pausedRun });
    } catch (error) {
      debt.push(`cancel interrupted supervisor ${params.pausedRun}: ${String(error)}`);
    }
  }

  // Step 2: Cancel queued/running host operations owned by this mission
  const openAssignments = db.client
    .select()
    .from(swarmAssignmentsTable)
    .where(
      and(
        eq(swarmAssignmentsTable.m, missionId),
        inArray(swarmAssignmentsTable.state, ["queued", "running"]),
      ),
    )
    .all();

  for (const a of openAssignments) {
    try {
      await api.call(sessionOperationCancel, { operation: a.op, reason });
    } catch {
      // Operation may already be terminal or unregistered in unit tests
    }
    db.transaction((tx) => {
      tx.update(swarmAssignmentsTable)
        .set({ state: "cancelled", ended: now() })
        .where(
          and(
            eq(swarmAssignmentsTable.m, missionId),
            eq(swarmAssignmentsTable.node, a.node),
            eq(swarmAssignmentsTable.attempt, a.attempt),
          ),
        )
        .run();
    });
  }

  // Step 3: Interrupt & end every owned non-ended physical session generation
  const liveGenerations = db.client
    .select()
    .from(swarmGenerationsTable)
    .where(and(eq(swarmGenerationsTable.m, missionId), isNull(swarmGenerationsTable.ended)))
    .all();

  for (const g of liveGenerations) {
    if (g.ownsSession && g.session !== null) {
      try {
        await api.call(sessionInterrupt, { session: g.session });
      } catch {
        // Ignore if already idle
      }
      try {
        await api.call(sessionEnd, { session: g.session, reason });
        endedSessions.push(g.session);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // If session does not exist / already ended, treat as clean; otherwise retain debt
        if (!/not found|already ended|unknown session|not registered/i.test(msg)) {
          debt.push(`session ${g.session}: ${msg}`);
          continue;
        }
      }
    }

    db.transaction((tx) => {
      tx.update(swarmGenerationsTable)
        .set({ isCurrent: 0, status: "ended", ended: now(),
          ...(g.ownsSession ? {} : { session: null, mark: null }),
        })
        .where(
          and(
            eq(swarmGenerationsTable.m, missionId),
            eq(swarmGenerationsTable.member, g.member),
            eq(swarmGenerationsTable.gen, g.gen),
          ),
        )
        .run();
    });
  }

  // An unconfirmed session end leaves a possible writer. Keep its ownership and checkout
  // intact until a subsequent cleanup can verify that the writer is gone.
  const sessionsEnded = debt.length === 0;
  // Step 4: Clean managed worktrees using shared git.worktree.cleanup policy; NEVER remove inherit checkouts!
  const workspaces = db.client
    .select()
    .from(swarmWorkspacesTable)
    .where(eq(swarmWorkspacesTable.m, missionId))
    .all();

  const updateWorkspaceState = (wsId: string, state: "retained" | "removed" | "dirty-retained") => {
    db.transaction((tx) => {
      tx.update(swarmWorkspacesTable)
        .set({ state })
        .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, wsId)))
        .run();
    });
  };

  const cleanupActionRegistered =
    typeof api.actionMeta === "function" ? api.actionMeta(gitWorktreeCleanup.name) !== undefined : true;

  for (const ws of sessionsEnded ? workspaces : []) {
    if (ws.mode === "inherit") {
      // NEVER remove the original checkout (Section 3.4)
      retainedAssets.push(`workspace:${ws.id} (inherit checkout preserved)`);
      continue;
    }
    if (ws.treeId === null) continue;

    let handledViaPolicy = false;
    if (cleanupActionRegistered) {
      try {
        const res: WorktreeCleanupResult = await api.call(gitWorktreeCleanup, {
          id: ws.treeId,
          policy,
          landed: ws.landedRef !== null,
          ...(ws.holder === null ? {} : { holder: ws.holder }),
          unpinOnRetain: false,
        });
        handledViaPolicy = true;

        if (res.unpinned === true) {
          unpinnedWorktrees.push(ws.treeId);
        }

        if (res.removed) {
          removedWorktrees.push(ws.treeId);
          updateWorkspaceState(ws.id, "removed");
        } else {
          const retainedReason = res.retainedReason ?? "unverifiable";
          if (retainedReason === "already-removed") {
            updateWorkspaceState(ws.id, "removed");
          } else if (retainedReason === "policy-keep") {
            updateWorkspaceState(ws.id, "retained");
            retainedAssets.push(`worktree:${ws.treeId} (retained by policy: keep)`);
          } else if (retainedReason === "pinned") {
            updateWorkspaceState(ws.id, "retained");
            retainedAssets.push(`worktree:${ws.treeId} (retained: pinned)`);
          } else if (DIRTY_RETAINED_REASONS.has(retainedReason)) {
            updateWorkspaceState(ws.id, "dirty-retained");
            retainedAssets.push(`worktree:${ws.treeId} (retained: ${retainedReason})`);
          } else {
            updateWorkspaceState(ws.id, "dirty-retained");
            retainedAssets.push(`worktree:${ws.treeId} (retained: ${retainedReason})`);
          }
        }
      } catch (err) {
        if (!isUnregisteredActionError(err)) {
          debt.push(`cleanup ${ws.treeId}: ${err instanceof Error ? err.message : String(err)}`);
          handledViaPolicy = true;
        }
      }
    }

    // Legacy fallback ONLY when `git.worktree.cleanup` is unregistered (e.g. minimal unit test mock)
    if (!handledViaPolicy) {
      let dirtyOrAhead = ws.landedRef === null;
      try {
        const info = await api.call(gitWorktreeGet, { id: ws.treeId });
        dirtyOrAhead = info.dirty || info.aheadOfBase > 0 || ws.landedRef === null;
      } catch {
        // Unable to verify clean -> conservatively retain!
      }
      if (dirtyOrAhead && policy !== "keep") {
        retainedAssets.push(`worktree:${ws.treeId} (unlanded/dirty retained)`);
        updateWorkspaceState(ws.id, "dirty-retained");
      } else if (ws.holder !== null) {
        try {
          await api.call(gitWorktreeUnpin, { id: ws.treeId, holder: ws.holder });
          unpinnedWorktrees.push(ws.treeId);
          updateWorkspaceState(ws.id, "retained");
          if (policy === "keep") {
            retainedAssets.push(`worktree:${ws.treeId} (retained by policy: keep)`);
          }
        } catch (err) {
          debt.push(`unpin ${ws.treeId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else if (policy === "keep") {
        updateWorkspaceState(ws.id, "retained");
        retainedAssets.push(`worktree:${ws.treeId} (retained by policy: keep)`);
      }
    }
  }

  // Step 5: Retain ownership on debt. Release claims atomically with the terminal receipt.
  if (debt.length > 0) {
    db.transaction((tx) => {
      tx.update(swarmMissionsTable)
        .set({ state: "closing", closingReason: debt.join("; "), updated: now() })
        .where(eq(swarmMissionsTable.id, missionId))
        .run();
    });
    return {
      mission: missionId,
      finalState: "closing",
      endedSessions,
      releasedClaims: 0,
      removedWorktrees,
      unpinnedWorktrees,
      retainedAssets,
      debt,
    };
  }

  let releasedClaims = 0;
  db.transaction((tx) => {
    const cur = tx
      .select()
      .from(swarmMissionsTable)
      .where(eq(swarmMissionsTable.id, missionId))
      .get()!;
    const prevState = cur.state as MissionState;
    if (TERMINAL_MISSION_STATES.has(prevState)) return;
    const at = now();
    releasedClaims = releaseOwnershipClaimsInTx({ tx, missionId, actorId, now: at });
    const nextRev = cur.rev + 1;

    // A non-repeatable interrupted startup has no future ACK. A late ACK from an already
    // running operation may observe cancellation but must never recreate a closed generation.
    tx.update(swarmCommandsTable).set({ state: "cancelled", reason: "Mission closed" })
      .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.state, "claimed"))).run();

    // Mark surviving non-killed members as stopped
    tx.update(swarmMembersTable)
      .set({ state: "stopped", wait: null })
      .where(
        and(
          eq(swarmMembersTable.m, missionId),
          inArray(swarmMembersTable.state, ["provisioning", "waiting", "queued", "working", "operation-wait", "blocked", "switching"]),
        ),
      )
      .run();

    tx.update(swarmReverseRequestsTable)
      .set({ state: "closed", resolved: at, resolution: "mission-closed" })
      .where(and(eq(swarmReverseRequestsTable.m, missionId), eq(swarmReverseRequestsTable.state, "open")))
      .run();

    const receiptArt = artifacts.storeTextInTx(tx, {
      mission: missionId,
      owner: actorId,
      rootId: cur.rootId,
      purpose: "summary",
      text: JSON.stringify(
        {
          mission: missionId,
          outcome: targetOutcome,
          reason,
          cleanupPolicy: policy,
          endedSessions,
          releasedClaims,
          removedWorktrees,
          unpinnedWorktrees,
          retainedAssets,
          closedAt: at,
        },
        null,
        2,
      ),
      mime: "application/json",
      now: at,
    });

    tx.update(swarmMissionsTable)
      .set({
        state: targetOutcome,
        closingReason: reason,
        nextTick: null,
        summaryRef: cur.summaryRef ?? receiptArt.ref,
        rev: nextRev,
        updated: at,
      })
      .where(eq(swarmMissionsTable.id, missionId))
      .run();

    emitSwarmRecord(
      tx,
      SwarmStateChanged,
      {
        v: 1,
        mission: missionId,
        rev: nextRev,
        at,
        actorId,
        epoch: cur.epoch,
        from: prevState,
        to: targetOutcome,
        reason,
      },
      {
        mission: missionId,
        rev: nextRev,
        at,
        actorId,
        epoch: cur.epoch,
        sections: ["overview", "roster"],
        entityIds: [missionId],
        actionable: true,
      },
    );

    tx.emit(SwarmClosed, {
      v: 1,
      mission: missionId,
      rev: nextRev,
      at,
      actorId,
      epoch: cur.epoch,
      outcome: targetOutcome,
      receiptRef: receiptArt.ref,
      retainedAssets,
    });

    emitMissionRollupInTx({ tx, db, missionId, actorId, now: at });
  });

  return {
    mission: missionId,
    finalState: targetOutcome,
    endedSessions,
    releasedClaims,
    removedWorktrees,
    unpinnedWorktrees,
    retainedAssets,
    debt: [],
  };
}
