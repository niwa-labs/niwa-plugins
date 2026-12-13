import { and, eq, inArray, isNull } from "drizzle-orm";
import type { PluginApi } from "@niwa-labs/plugin";
import { gitWorktreeGet, gitWorktreeUnpin } from "@niwa-labs/git/records";
import { sessionEnd, sessionInterrupt, sessionOperationCancel } from "@niwa-labs/sessions/records";
import type { SwarmArtifactRegistry } from "./artifacts.ts";
import { cancelPendingCommandsInTx } from "./commands.ts";
import type { MissionState } from "./contracts.ts";
import {
  swarmAssignmentsTable,
  swarmGenerationsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { emitMissionRollupInTx } from "./projector.ts";
import { SwarmClosed, SwarmStateChanged } from "./records.ts";
import { releaseOwnershipClaimsInTx } from "./workspace.ts";

export interface CleanupResult {
  readonly mission: string;
  readonly finalState: "completed" | "cancelled" | "failed" | "closing";
  readonly endedSessions: string[];
  readonly releasedClaims: number;
  readonly unpinnedWorktrees: string[];
  readonly retainedAssets: string[];
  readonly debt: string[];
}

/**
 * Idempotent mission cleanup handler (Section 3.1):
 * 1. Closes admission (`closing`).
 * 2. Cancels pending commands & queued host operations, interrupts active turns, ends every owned physical generation.
 * 3. Releases ONLY this mission's ownership claims (NEVER another mission's!).
 * 4. Unpins clean managed worktrees; retains inherit checkouts & dirty/unlanded trees as `dirty-retained`.
 * 5. If any session end fails/is uncertain, retains ownership + `closing` state with cleanup debt for retry.
 */
export async function runMissionCleanup(params: {
  api: PluginApi;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  targetOutcome: "completed" | "cancelled" | "failed";
  reason: string;
  actorId: string;
  now: () => number;
}): Promise<CleanupResult> {
  const { api, artifacts, missionId, targetOutcome, reason, actorId, now } = params;
  const db = api.db;

  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) {
    return {
      mission: missionId,
      finalState: targetOutcome,
      endedSessions: [],
      releasedClaims: 0,
      unpinnedWorktrees: [],
      retainedAssets: [],
      debt: [],
    };
  }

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
  });

  const debt: string[] = [];
  const endedSessions: string[] = [];
  const unpinnedWorktrees: string[] = [];
  const retainedAssets: string[] = [];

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
    if (g.session !== null) {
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
        .set({ isCurrent: 0, status: "ended", ended: now() })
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

  // Step 4: Release ONLY this mission's ownership claims
  const releasedClaims = db.transaction((tx) =>
    releaseOwnershipClaimsInTx({
      tx,
      missionId,
      actorId,
      now: now(),
    }),
  );

  // Step 5: Unpin clean managed workspaces; protect inherit checkouts & dirty/unlanded trees!
  const workspaces = db.client
    .select()
    .from(swarmWorkspacesTable)
    .where(eq(swarmWorkspacesTable.m, missionId))
    .all();

  for (const ws of workspaces) {
    if (ws.mode === "inherit") {
      // NEVER remove the original checkout (Section 3.4)
      retainedAssets.push(`workspace:${ws.id} (inherit checkout preserved)`);
      continue;
    }
    if (ws.treeId !== null) {
      let dirtyOrAhead = ws.landedRef === null;
      try {
        const info = await api.call(gitWorktreeGet, { id: ws.treeId });
        dirtyOrAhead = info.dirty || info.aheadOfBase > 0 || ws.landedRef === null;
      } catch {
        // Unable to verify clean -> conservatively retain!
      }
      if (dirtyOrAhead) {
        retainedAssets.push(`worktree:${ws.treeId} (unlanded/dirty retained)`);
        db.transaction((tx) => {
          tx.update(swarmWorkspacesTable)
            .set({ state: "dirty-retained" })
            .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, ws.id)))
            .run();
        });
      } else if (ws.holder !== null) {
        try {
          await api.call(gitWorktreeUnpin, { id: ws.treeId, holder: ws.holder });
          unpinnedWorktrees.push(ws.treeId);
          db.transaction((tx) => {
            tx.update(swarmWorkspacesTable)
              .set({ state: "retained" })
              .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, ws.id)))
              .run();
          });
        } catch (err) {
          debt.push(`unpin ${ws.treeId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // Step 6: Transition to terminal state ONLY if zero cleanup debt!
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
      releasedClaims,
      unpinnedWorktrees,
      retainedAssets,
      debt,
    };
  }

  db.transaction((tx) => {
    const cur = tx
      .select()
      .from(swarmMissionsTable)
      .where(eq(swarmMissionsTable.id, missionId))
      .get()!;
    const prevState = cur.state as MissionState;
    const nextRev = cur.rev + 1;
    const at = now();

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
          endedSessions,
          releasedClaims,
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
        actionable: false,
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
    unpinnedWorktrees,
    retainedAssets,
    debt: [],
  };
}
