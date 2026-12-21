import { and, asc, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { providerWrote } from "@niwa-labs/niwa/core";
import type { StoredRecord } from "@niwa-labs/niwa/core";
import { RequestCreated } from "@niwa-labs/niwa/requests/records";
import { SessionMarked, SessionMcpStatus, SessionStarted, SessionTurnStarted } from "@niwa-labs/niwa/sessions/records";
import { RunFinished, RunPaused, RunPauseRequested, RunSuperseded } from "@niwa-labs/niwa/workflow/records";
import type { PluginApi, PluginDb } from "@niwa-labs/niwa/plugin";
import type { SwarmArtifactRegistry, SwarmTx } from "./artifacts.ts";
import { makePostInTx } from "./board.ts";
import { enqueueCommandInTx, enqueueWakeForMemberInTx } from "./commands.ts";
import { TERMINAL_MISSION_STATES } from "./contracts.ts";
import type { GenericWait, Goal, MemberState, MissionState } from "./contracts.ts";
import {
  swarmAssignmentsTable,
  swarmCommandsTable,
  swarmDecisionsTable,
  swarmFactsTable,
  swarmGenerationsTable,
  swarmIncidentsTable,
  swarmLaunchKeysTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPostsTable,
  swarmProjectionTable,
  swarmRunsTable,
  swarmSegmentsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import type { SwarmSessionIndex } from "./events.ts";
import {
  WAKE_CIRCUIT_BREAKER_LIMIT,
  alertFingerprint,
  buildSessionReadDigestTail,
  classifyTurnFailure,
  collectGitStateHint,
  computeMemberProgressFingerprintInTx,
  findMemberCitationSeqsInTx,
  isMcpFailureStatus,
  isMemberStoppedByUser,
  isSwarmMcpServer,
  isUserStopRecord,
  readGitHead,
  recordDedupedIncidentInTx,
  redactPrivateText,
  tripWakeCircuitBreakerInTx,
} from "./forensics.ts";
import { deriveAttentionItems } from "./monitor.ts";
import {
  SwarmChanged,
  SwarmDecisionChanged,
  SwarmIncidentChanged,
  SwarmMemberChanged,
  SwarmRollup,
  SwarmStateChanged,
  SwarmTelemetry,
} from "./records.ts";
import {
  boundedSafeText,
  markReverseRequestResolvedInTx,
  recordReverseAlertInTx,
} from "./reverse.ts";

/** Emit a compact `SwarmRollup` for Continuity anchor upsert and Studio overview (Section 3.5 & 3.8). */
export function emitMissionRollupInTx(params: {
  tx: SwarmTx;
  db: PluginDb;
  missionId: string;
  actorId: string;
  now: number;
  parentRef?: string;
}): void {
  const { tx, db, missionId, actorId, now, parentRef } = params;
  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) return;

  const goal = JSON.parse(mission.goal) as Goal;
  const attention = deriveAttentionItems(db, missionId);
  const evidenceRefs: string[] = [];
  const nodes = tx
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all()
    .filter((n) => n.kind !== "coordination" && n.state === "accepted");
  for (const n of nodes) {
    const evs = JSON.parse(n.evidence) as Array<{ ref: string }>;
    for (const e of evs) {
      if (evidenceRefs.length < 16) evidenceRefs.push(e.ref);
    }
  }

  const title =
    Array.from(goal.title).length > 160
      ? `${Array.from(goal.title).slice(0, 159).join("")}…`
      : goal.title || "Swarm mission";
  const goalText =
    boundedSafeText(goal.line ?? goal.details ?? goal.title, 1000) ||
    boundedSafeText(title, 1000);

  tx.emit(SwarmRollup, {
    v: 1,
    mission: missionId,
    rev: mission.rev,
    at: now,
    actorId,
    epoch: mission.epoch,
    anchor: `swarm:${missionId}`,
    rootId: mission.rootId,
    rootLabel: mission.rootLabel,
    title,
    goal: goalText,
    attentionCount: attention.length,
    ...(parentRef === undefined ? {} : { parentRef }),
    ...(mission.summaryRef === null ? {} : { summaryRef: mission.summaryRef }),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    state: mission.state as MissionState,
  });
}

/**
 * Deterministic journal projector (Section 3.1 & 3.6):
 * - Maps every host session/operation/tool/request/run fact to its registered `(mission, member, generation)`
 *   BEFORE any attribution; rejects unbound or foreign facts.
 * - Persists `swarm_projection.journal_seq` atomically with state updates.
 * - Tool-only deltas emit `SwarmTelemetry` WITHOUT waking the supervisor (`actionable: false`).
 * - Settlements atomically rescan inbox and queue one coalesced wake (or mark waiting / pending switch).
 */
type LineageEnd = { missionId: string; reason: string; outcome: "failed" | "cancelled"; pausedRun?: string };
type LineageHandler = (missionId: string, reason: string, outcome: LineageEnd["outcome"], pausedRun?: string) => void;

interface FailureForensicsTask {
  readonly missionId: string;
  readonly rootId: string;
  readonly memberName: string;
  readonly gen: number;
  readonly session: string | null;
  readonly op?: string;
  readonly assignment?: { readonly node: string; readonly attempt: number };
  readonly failureKind: string;
  readonly how: string;
  readonly diagnostic: string;
  readonly gitStateHint: string;
  readonly incidentKey: string;
  readonly citedSeqs: readonly number[];
  readonly at: number;
}

export class SwarmProjector {
  private readonly api: PluginApi;
  private readonly artifacts: SwarmArtifactRegistry;
  private readonly now: () => number;
  private readonly sessionIndex?: SwarmSessionIndex;
  private readonly onTerminalLineage?: LineageHandler;
  private readonly pendingForensics = new Set<Promise<void>>();

  constructor(params: {
    api: PluginApi;
    artifacts: SwarmArtifactRegistry;
    now: () => number;
    sessionIndex?: SwarmSessionIndex;
    onTerminalLineage?: LineageHandler;
  }) {
    this.api = params.api;
    this.artifacts = params.artifacts;
    this.now = params.now;
    this.sessionIndex = params.sessionIndex;
    this.onTerminalLineage = params.onTerminalLineage;
  }

  /** Wait for any in-flight async worker failure forensics jobs to finish. */
  async flushForensics(): Promise<void> {
    while (this.pendingForensics.size > 0) {
      await Promise.allSettled([...this.pendingForensics]);
    }
  }

  private scheduleFailureForensics(task: FailureForensicsTask): void {
    const promise = this.runFailureForensics(task)
      .catch(() => {
        // Forensics must never crash host commit dispatch.
      })
      .finally(() => {
        this.pendingForensics.delete(promise);
      });
    this.pendingForensics.add(promise);
  }

  private async runFailureForensics(task: FailureForensicsTask): Promise<void> {
    const digestTail = await buildSessionReadDigestTail(this.api, task.session);
    if (!this.api.db.open) return;
    if (
      digestTail === "session unavailable" ||
      digestTail === "session.read unavailable" ||
      digestTail.startsWith("digest unavailable:")
    ) {
      return;
    }

    this.api.db.transaction((tx) => {
      const mission = tx
        .select()
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, task.missionId))
        .get();
      if (mission === undefined) return;
      const mState = mission.state as MissionState;
      if (TERMINAL_MISSION_STATES.has(mState) || mState === "closing") return;

      const payload = [
        `member: ${task.memberName} (gen ${task.gen})`,
        `failure.kind: ${task.failureKind}`,
        `how: ${task.how}`,
        `git_state_hint: ${task.gitStateHint}`,
        `diagnostic: ${task.diagnostic}`,
        ...(task.op ? [`op: ${task.op}`] : []),
        "",
        "--- session.read digest tail ---",
        digestTail,
      ].join("\n");

      const art = this.artifacts.storeTextInTx(tx, {
        mission: task.missionId,
        owner: "handler:swarm/projector",
        rootId: task.rootId,
        purpose: "evidence",
        text: payload,
        mime: "text/plain; charset=utf-8",
        now: task.at,
      });

      if (task.assignment !== undefined) {
        tx.update(swarmAssignmentsTable)
          .set({ resultRef: art.ref })
          .where(
            and(
              eq(swarmAssignmentsTable.m, task.missionId),
              eq(swarmAssignmentsTable.node, task.assignment.node),
              eq(swarmAssignmentsTable.attempt, task.assignment.attempt),
            ),
          )
          .run();
      } else {
        tx.update(swarmAssignmentsTable)
          .set({ resultRef: art.ref })
          .where(
            and(
              eq(swarmAssignmentsTable.m, task.missionId),
              eq(swarmAssignmentsTable.member, task.memberName),
              eq(swarmAssignmentsTable.gen, task.gen),
              eq(swarmAssignmentsTable.state, "failed"),
            ),
          )
          .run();
      }

      const inc = tx
        .select()
        .from(swarmIncidentsTable)
        .where(and(eq(swarmIncidentsTable.m, task.missionId), eq(swarmIncidentsTable.key, task.incidentKey)))
        .get();
      if (inc !== undefined) {
        const existingRefs = JSON.parse(inc.evidence) as string[];
        if (!existingRefs.includes(art.ref)) {
          existingRefs.push(art.ref);
          tx.update(swarmIncidentsTable)
            .set({ evidence: JSON.stringify(existingRefs) })
            .where(and(eq(swarmIncidentsTable.m, task.missionId), eq(swarmIncidentsTable.key, task.incidentKey)))
            .run();
        }
      }
    });
  }

  /** Project a batch of committed journal records atomically in ascending seq order. */
  projectRecords(records: readonly StoredRecord[]): void {
    if (!this.api.db.open || records.length === 0) return;

    const sorted = [...records].sort((a, b) => Number(a.seq) - Number(b.seq));
    const terminalMissions: LineageEnd[] = [];
    const forensicsTasks: FailureForensicsTask[] = [];

    this.api.db.transaction((tx) => {
      const cursorRow = tx
        .select()
        .from(swarmProjectionTable)
        .where(eq(swarmProjectionTable.source, "journal"))
        .get();
      let cursor = cursorRow?.journalSeq ?? 0;

      for (const rec of sorted) {
        const seq = Number(rec.seq);
        if (seq <= cursor) continue;

        // Ignore our own Swarm records to prevent recursive projection loops (Section 3.8)
        if (rec.type.startsWith("swarm.")) {
          cursor = seq;
          continue;
        }

        const at = Number(rec.at) || this.now();
        if ((rec.type === RunFinished.name || rec.type === RunSuperseded.name || rec.type === RunPauseRequested.name)
            && providerWrote(rec, "workflow")) {
          terminalMissions.push(...this.stoppedDevStart(tx, rec));
        }
        switch (rec.type) {
          case "session.admission.changed":
          case "session.operation.queued":
            this.handleAdmissionRecord(tx, rec.type, rec.data as Record<string, unknown>, at);
            break;
          case "session.turn-started":
            this.handleTurnStarted(tx, rec.data as Record<string, unknown>, at);
            break;
          case "session.tool.delta":
            this.handleToolDelta(tx, rec.data as Record<string, unknown>, at);
            break;
          case "session.turn.settled":
          case "session.turn-ended": {
            const term = this.handleTurnSettled(
              tx,
              rec.type,
              rec.data as Record<string, unknown>,
              at,
              rec.actor,
              forensicsTasks,
            );
            if (term) terminalMissions.push(term);
            break;
          }
          case SessionMcpStatus.name:
            this.handleMcpStatus(tx, rec.data as Record<string, unknown>, at);
            break;
          case "session.operation.uncertain":
            this.handleOperationUncertain(tx, rec.data as Record<string, unknown>, at);
            break;
          case "session.operation.cancelled":
            this.handleOperationCancelled(tx, rec.data as Record<string, unknown>, at);
            break;
          case "session.marked": {
            // A cold resume issues a fresh MCP mark for the same logical session. Never carry the
            // binding over to a different lifetime that happened to reuse a harness-native ref.
            const marked = SessionMarked.schema.parse(rec.data);
            const started = this.api.journal?.()?.find({
              type: SessionStarted.name, field: "session", equals: marked.session,
            }).at(-1);
            if (started && started.seq < rec.seq) {
              const { id } = SessionStarted.schema.parse(started.data);
              tx.update(swarmGenerationsTable).set({ mark: marked.mark })
                .where(and(eq(swarmGenerationsTable.session, id), eq(swarmGenerationsTable.isCurrent, 1),
                  eq(swarmGenerationsTable.status, "bound"), isNull(swarmGenerationsTable.ended))).run();
            }
            break;
          }
          case "session.ended": {
            const term = this.handleSessionEnded(tx, rec.data as Record<string, unknown>, at, rec.actor);
            if (term) terminalMissions.push(term);
            break;
          }
          case "request.answered":
          case "request.cancelled":
          case "request.expired":
            this.handleRequestOutcome(tx, rec.type, rec.data as Record<string, unknown>, at);
            break;
          case RequestCreated.name:
            recordReverseAlertInTx({
              tx,
              artifacts: this.artifacts,
              journal: this.api.journal?.(),
              sessionIndex: this.sessionIndex,
              rec,
              at,
            });
            break;
          case RunPaused.name: {
            // Interrupted session.start is explicitly non-repeatable. The workflow engine parks
            // this run for a choice instead of issuing a second start. Only an autonomous startup
            // still awaiting its first ACK should fail here. Owner pauses use a different event.
            if (!providerWrote(rec, "workflow")) break;
            const paused = RunPaused.schema.parse(rec.data);
            const mission = tx.select({ id: swarmMissionsTable.id }).from(swarmMissionsTable)
              .innerJoin(swarmCommandsTable, eq(swarmCommandsTable.m, swarmMissionsTable.id))
              .where(and(
                eq(swarmMissionsTable.run, paused.run), eq(swarmMissionsTable.state, "running"),
                eq(swarmCommandsTable.actor, "handler:swarm/startup"),
                eq(swarmCommandsTable.key, "coordinator:g1"),
                inArray(swarmCommandsTable.state, ["pending", "claimed"]),
              )).get();
            if (mission) terminalMissions.push({
              missionId: mission.id, outcome: "failed", pausedRun: paused.run,
              reason: `Coordinator startup stopped before confirmation: ${paused.reason}`.slice(0, 490),
            });
            break;
          }
          case "workflow.run.superseded":
            this.handleRunSuperseded(tx, rec.data as Record<string, unknown>);
            break;
          case "workflow.run.finished": {
            const term = this.handleRunFinished(tx, rec.data as Record<string, unknown>);
            if (term !== null) terminalMissions.push(term);
            break;
          }
        }
        cursor = seq;
      }

      // Persist the cleanup intent with the cursor, before attempting any external effects.
      for (const { missionId, ...shutdown } of terminalMissions) {
        tx.update(swarmLaunchKeysTable).set({ shutdown }).where(and(
          eq(swarmLaunchKeysTable.m, missionId), isNull(swarmLaunchKeysTable.shutdown),
        )).run();
      }
      if (cursorRow === undefined) {
        tx.insert(swarmProjectionTable)
          .values({ source: "journal", journalSeq: cursor })
          .run();
      } else if (cursor > cursorRow.journalSeq) {
        tx.update(swarmProjectionTable)
          .set({ journalSeq: cursor })
          .where(eq(swarmProjectionTable.source, "journal"))
          .run();
      }
    });

    for (const t of terminalMissions) {
      this.onTerminalLineage?.(t.missionId, t.reason, t.outcome, t.pausedRun);
    }
    for (const task of forensicsTasks) {
      this.scheduleFailureForensics(task);
    }
  }

  /** Replay any missed journal pages on boot starting from persisted `swarm_projection.journal_seq`. */
  async replayMissed(): Promise<number> {
    if (!this.api.db.open) return 0;
    const reader = this.api.journal?.();
    if (reader === undefined) return 0;
    const cursorRow = this.api.db.client
      .select()
      .from(swarmProjectionTable)
      .where(eq(swarmProjectionTable.source, "journal"))
      .get();
    let from = cursorRow?.journalSeq ?? 0;
    let total = 0;

    for (;;) {
      const batch = reader.since(from as never, undefined, 200);
      if (batch.length === 0) break;
      this.projectRecords(batch);
      total += batch.length;
      const lastSeq = Number(batch[batch.length - 1]!.seq);
      if (lastSeq <= from) break;
      from = lastSeq;
      if (batch.length < 200) break;
    }
    return total;
  }

  private lookupBindingByOpOrSession(
    tx: SwarmTx,
    op?: string,
    sessionRef?: string,
  ): {
    mission: typeof swarmMissionsTable.$inferSelect;
    member: typeof swarmMembersTable.$inferSelect;
    generation: typeof swarmGenerationsTable.$inferSelect;
    assignment?: typeof swarmAssignmentsTable.$inferSelect;
  } | null {
    // Prefer operation correlation first (handles settlements even before ack or session binding!)
    if (op !== undefined) {
      const assignment = tx
        .select()
        .from(swarmAssignmentsTable)
        .where(eq(swarmAssignmentsTable.op, op))
        .get();
      if (assignment !== undefined) {
        const mission = tx
          .select()
          .from(swarmMissionsTable)
          .where(eq(swarmMissionsTable.id, assignment.m))
          .get();
        const member = tx
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, assignment.m), eq(swarmMembersTable.name, assignment.member)))
          .get();
        const generation = tx
          .select()
          .from(swarmGenerationsTable)
          .where(
            and(
              eq(swarmGenerationsTable.m, assignment.m),
              eq(swarmGenerationsTable.member, member?.id ?? ""),
              eq(swarmGenerationsTable.gen, assignment.gen),
            ),
          )
          .get();
        if (mission !== undefined && member !== undefined && generation !== undefined) {
          return { mission, member, generation, assignment };
        }
      }
    }

    const effectiveSession =
      sessionRef ?? (op !== undefined ? this.sessionIndex?.getSessionByOp(op, this.api.journal?.()) : undefined);

    if (effectiveSession !== undefined) {
      const candidates = this.sessionIndex
        ? this.sessionIndex.expandCandidates(effectiveSession, this.api.journal?.())
        : [effectiveSession];
      const generation = tx
        .select()
        .from(swarmGenerationsTable)
        .where(
          and(
            eq(swarmGenerationsTable.isCurrent, 1),
            or(
              inArray(swarmGenerationsTable.session, candidates),
              inArray(swarmGenerationsTable.mark, candidates),
            ),
          ),
        )
        .get();
      if (generation !== undefined) {
        const mission = tx
          .select()
          .from(swarmMissionsTable)
          .where(eq(swarmMissionsTable.id, generation.m))
          .get();
        const member = tx
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, generation.m), eq(swarmMembersTable.id, generation.member)))
          .get();
        if (mission !== undefined && member !== undefined) {
          return { mission, member, generation };
        }
      }
    }

    if (op !== undefined) {
      // Durable fallback when admission records carry only `op: "tsub:..."` without `session`:
      // match against the member's persisted operation-wait metadata.
      const waitingMembers = tx
        .select()
        .from(swarmMembersTable)
        .where(isNotNull(swarmMembersTable.wait))
        .all();
      for (const member of waitingMembers) {
        if (member.wait === null) continue;
        try {
          const parsedWait = JSON.parse(member.wait) as { operation?: unknown };
          if (parsedWait.operation !== op) continue;
        } catch {
          continue;
        }
        const mission = tx
          .select()
          .from(swarmMissionsTable)
          .where(eq(swarmMissionsTable.id, member.m))
          .get();
        const generation = tx
          .select()
          .from(swarmGenerationsTable)
          .where(
            and(
              eq(swarmGenerationsTable.m, member.m),
              eq(swarmGenerationsTable.member, member.id),
              eq(swarmGenerationsTable.gen, member.gen),
              eq(swarmGenerationsTable.isCurrent, 1),
            ),
          )
          .get();
        if (mission !== undefined && generation !== undefined) {
          return { mission, member, generation };
        }
      }
    }
    return null;
  }

  /**
   * Handle generic host admission transitions (`SessionAdmissionChanged` / `SessionOperationQueued`).
   * Surface ONLY opaque generic `operation-wait` to Swarm & Studio (ZERO pool/retry/countdown data!).
   */
  private handleAdmissionRecord(
    tx: SwarmTx,
    type: string,
    data: Record<string, unknown>,
    at: number,
  ): void {
    const op = typeof data.op === "string" ? data.op : undefined;
    const session = typeof data.session === "string" ? data.session : undefined;
    if (type === "session.operation.queued" && op !== undefined && session !== undefined) {
      this.sessionIndex?.recordOperation(op, session);
    }
    const bound = this.lookupBindingByOpOrSession(tx, op, session);
    if (bound === null) return; // Foreign / unbound fact — ignore cleanly!
    const { mission, member, generation } = bound;
    if (member.gen !== generation.gen || member.state === "killed" || isMemberStoppedByUser(member)) return;

    const rawState = type === "session.operation.queued" ? "queued" : String(data.state ?? "");
    const prevState = member.state as MemberState;
    if (prevState === "blocked" || member.wakeTripped === 1) {
      if (rawState === "failed" || rawState === "expired") {
        this.handleAdmissionFailed(tx, mission, member, generation, data, at);
      }
      return;
    }

    if (rawState === "queued" || rawState === "retry_due" || rawState === "reserved") {
      const genericWait: GenericWait = {
        waiting: true,
        kind: "operation-wait",
        ...(op === undefined ? {} : { operation: op }),
        since: at,
        label: "Waiting on host operation",
      };
      if (prevState !== "operation-wait") {
        tx.update(swarmMembersTable)
          .set({ state: "operation-wait", wait: JSON.stringify(genericWait), rev: member.rev + 1 })
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
          .run();
        emitSwarmRecord(
          tx,
          SwarmMemberChanged,
          {
            v: 1,
            mission: mission.id,
            rev: mission.rev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            member: member.name,
            gen: member.gen,
            from: prevState,
            to: "operation-wait",
          },
          {
            mission: mission.id,
            rev: mission.rev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            sections: ["roster", "overview"],
            entityIds: [`member:${member.name}`],
            actionable: false,
          },
        );
      } else if (op !== undefined) {
        tx.update(swarmMembersTable)
          .set({ wait: JSON.stringify(genericWait) })
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
          .run();
      }
    } else if (rawState === "dispatching" || rawState === "running") {
      if (
        prevState === "operation-wait" ||
        prevState === "queued" ||
        prevState === "provisioning" ||
        prevState === "waiting"
      ) {
        tx.update(swarmMembersTable)
          .set({ state: "working", wait: null, lastActive: at, rev: member.rev + 1 })
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
          .run();
        emitSwarmRecord(
          tx,
          SwarmMemberChanged,
          {
            v: 1,
            mission: mission.id,
            rev: mission.rev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            member: member.name,
            gen: member.gen,
            from: prevState,
            to: "working",
          },
          {
            mission: mission.id,
            rev: mission.rev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            sections: ["roster", "overview"],
            entityIds: [`member:${member.name}`],
            actionable: false,
          },
        );
      }
    } else if (rawState === "failed" || rawState === "expired") {
      this.handleAdmissionFailed(tx, mission, member, generation, data, at);
    }
  }

  /**
   * Recover an idle-evicted 0-turn session automatically by rotating to a fresh generation and
   * re-enqueuing `provision` (reusing its workspace and keeping `swarm.bind-session` scoping
   * intact). Falls back to marking the member `blocked` once a turn has run or retries are spent.
   */
  private handleAdmissionFailed(
    tx: SwarmTx,
    mission: typeof swarmMissionsTable.$inferSelect,
    member: typeof swarmMembersTable.$inferSelect,
    generation: typeof swarmGenerationsTable.$inferSelect,
    data: Record<string, unknown>,
    at: number,
  ): void {
    const mState = mission.state as MissionState;
    if (TERMINAL_MISSION_STATES.has(mState) || mState === "closing") return;
    if (member.state === "killed" || member.state === "retiring" || member.state === "switching") return;

    tx.update(swarmAssignmentsTable)
      .set({ state: "failed", ended: at })
      .where(
        and(
          eq(swarmAssignmentsTable.m, mission.id),
          eq(swarmAssignmentsTable.member, member.name),
          eq(swarmAssignmentsTable.gen, generation.gen),
          inArray(swarmAssignmentsTable.state, ["queued", "running"]),
        ),
      )
      .run();
    if (isMemberStoppedByUser(member) || member.state === "blocked" || member.wakeTripped === 1) return;

    const prevState = member.state as MemberState;
    const reason = (
      typeof data.reason === "string" && data.reason.trim().length > 0
        ? data.reason.trim()
        : "Host operation failed"
    ).slice(0, 460);

    const MAX_ZERO_TURN_RECOVERIES = 2;
    const mPolicy = JSON.parse(member.policy) as Record<string, unknown>;
    const prevRecoveries = typeof mPolicy.zeroTurnRecoveries === "number" ? mPolicy.zeroTurnRecoveries : 0;

    const hasSegments =
      tx
        .select({ id: swarmSegmentsTable.id })
        .from(swarmSegmentsTable)
        .where(
          and(
            eq(swarmSegmentsTable.m, mission.id),
            eq(swarmSegmentsTable.member, member.name),
            eq(swarmSegmentsTable.gen, generation.gen),
          ),
        )
        .get() !== undefined;

    let hasStartedTurn = false;
    const journal = this.api.journal?.();
    if (journal !== undefined && generation.session !== null) {
      const candidates = this.sessionIndex
        ? this.sessionIndex.expandCandidates(generation.session, journal)
        : [generation.session];
      for (const candidate of candidates) {
        if (journal.find({ type: SessionTurnStarted.name, field: "session", equals: candidate }).length > 0) {
          hasStartedTurn = true;
          break;
        }
      }
    }

    const origProvision =
      mission.state === "running" &&
      generation.ownsSession === 1 &&
      generation.isCurrent === 1 &&
      generation.status === "bound" &&
      member.lastPost === null &&
      !hasSegments &&
      !hasStartedTurn &&
      prevRecoveries < MAX_ZERO_TURN_RECOVERIES
        ? tx
            .select()
            .from(swarmCommandsTable)
            .where(
              and(
                eq(swarmCommandsTable.m, mission.id),
                eq(swarmCommandsTable.member, member.name),
                eq(swarmCommandsTable.gen, generation.gen),
                eq(swarmCommandsTable.kind, "provision"),
                eq(swarmCommandsTable.state, "acknowledged"),
              ),
            )
            .get()
        : undefined;

    if (origProvision !== undefined) {
      const nextGen = member.gen + 1;
      const nextStartKey = `${mission.id}:${member.id}:g${nextGen}`;
      const wsRow = tx
        .select()
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission.id), eq(swarmWorkspacesTable.id, member.workspace)))
        .get();

      tx.update(swarmGenerationsTable)
        .set({ isCurrent: 0, status: "ended", ended: at })
        .where(
          and(
            eq(swarmGenerationsTable.m, mission.id),
            eq(swarmGenerationsTable.member, member.id),
            eq(swarmGenerationsTable.gen, generation.gen),
          ),
        )
        .run();

      tx.insert(swarmGenerationsTable)
        .values({
          m: mission.id,
          member: member.id,
          gen: nextGen,
          isCurrent: 1,
          startKey: nextStartKey,
          ownsSession: 1,
          session: null,
          mark: null,
          model: generation.model,
          status: "reserved",
          handoffMode: generation.handoffMode,
          bundleRef: generation.bundleRef,
          previous: generation.gen,
          launched: null,
          ended: null,
        })
        .run();

      const nextPolicy = { ...mPolicy, zeroTurnRecoveries: prevRecoveries + 1 };
      tx.update(swarmMembersTable)
        .set({
          gen: nextGen,
          state: "provisioning",
          wait: null,
          reason: null,
          policy: JSON.stringify(nextPolicy),
          lastActive: at,
          rev: member.rev + 1,
        })
        .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
        .run();

      const origPayload = JSON.parse(origProvision.payloadJson) as Record<string, unknown>;
      const reuseWorkspace = wsRow !== undefined && wsRow.treeId !== null;
      const nextPayload: Record<string, unknown> = {
        ...origPayload,
        startKey: nextStartKey,
        ...(wsRow ? { cwd: wsRow.pathRef } : {}),
        ...(reuseWorkspace ? { reuseWorkspace: true, treeId: wsRow.treeId } : {}),
        ...(generation.session ? { oldSession: generation.session } : {}),
      };

      const cmd = enqueueCommandInTx({
        tx,
        artifacts: this.artifacts,
        missionId: mission.id,
        actor: { kind: "internal", principalId: "handler:swarm/projector", badge: "system" },
        key: `recover-0turn:${member.name}:g${nextGen}`,
        kind: "provision",
        member: member.name,
        gen: nextGen,
        payload: nextPayload,
        now: at,
        sections: ["roster", "overview"],
        entityIds: [`member:${member.name}`],
      });

      emitSwarmRecord(
        tx,
        SwarmMemberChanged,
        {
          v: 1,
          mission: mission.id,
          rev: cmd.rev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          member: member.name,
          gen: nextGen,
          from: prevState,
          to: "provisioning",
          reason: `Recovering 0-turn evicted session: ${reason}`.slice(0, 460),
        },
        {
          mission: mission.id,
          rev: cmd.rev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          sections: ["roster", "overview"],
          entityIds: [`member:${member.name}`],
          actionable: true,
        },
      );
      return;
    }

    tx.update(swarmMembersTable)
      .set({ state: "blocked", wait: null, reason, lastActive: at, rev: member.rev + 1 })
      .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
      .run();

    emitSwarmRecord(
      tx,
      SwarmMemberChanged,
      {
        v: 1,
        mission: mission.id,
        rev: mission.rev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        member: member.name,
        gen: member.gen,
        from: prevState,
        to: "blocked",
        reason,
      },
      {
        mission: mission.id,
        rev: mission.rev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        sections: ["roster", "overview"],
        entityIds: [`member:${member.name}`],
        actionable: true,
      },
    );
  }
  private handleTurnStarted(tx: SwarmTx, data: Record<string, unknown>, at: number): void {
    const session = typeof data.session === "string" ? data.session : undefined;
    if (session === undefined) return;
    const bound = this.lookupBindingByOpOrSession(tx, undefined, session);
    if (bound === null) return;
    const { mission, member, generation } = bound;
    if (
      member.gen !== generation.gen ||
      member.state === "killed" ||
      member.state === "retiring" ||
      member.state === "switching" ||
      member.state === "blocked" ||
      member.wakeTripped === 1 ||
      isMemberStoppedByUser(member)
    ) {
      return;
    }
    const prevState = member.state as MemberState;
    if (prevState !== "working") {
      tx.update(swarmMembersTable)
        .set({ state: "working", wait: null, lastActive: at, rev: member.rev + 1 })
        .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
        .run();
      emitSwarmRecord(
        tx,
        SwarmMemberChanged,
        {
          v: 1,
          mission: mission.id,
          rev: mission.rev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          member: member.name,
          gen: member.gen,
          from: prevState,
          to: "working",
        },
        {
          mission: mission.id,
          rev: mission.rev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          sections: ["roster", "overview"],
          entityIds: [`member:${member.name}`],
          actionable: false,
        },
      );
    } else if (member.wait !== null) {
      tx.update(swarmMembersTable)
        .set({ wait: null, lastActive: at })
        .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
        .run();
    }
  }

  /**
   * Project sanitized `SessionToolDelta` into `swarm_facts` + `swarm_segments` (Section 3.6).
   * Emits `SwarmTelemetry` only — NEVER spins the supervisor workflow (`actionable: false`).
   */
  private handleToolDelta(tx: SwarmTx, data: Record<string, unknown>, at: number): void {
    const op = typeof data.op === "string" ? data.op : undefined;
    const session = typeof data.session === "string" ? data.session : undefined;
    const bound = this.lookupBindingByOpOrSession(tx, op, session);
    if (bound === null) return;
    const { mission, member, generation, assignment } = bound;
    if (member.gen !== generation.gen || isMemberStoppedByUser(member)) return;

    const attempt = typeof data.attempt === "number" && data.attempt > 0 ? data.attempt : 1;
    const opKey = op ?? `sess:${session}:${at}`;
    const nodeId = assignment?.node ?? `__coord:${member.name}`;
    const segId = `seg:${opKey}:a${attempt}`;

    const rawCoverage = String(data.coverage ?? "none");
    const coverage =
      rawCoverage === "full"
        ? "exact"
        : rawCoverage === "turn-only"
          ? "turn-fallback"
          : rawCoverage === "partial"
            ? "turn-fallback"
            : "lower-bound";

    const rounds = Array.isArray(data.rounds) ? (data.rounds as Array<{ roundId: string; ordinal?: number; final?: boolean }>) : [];
    const entries = Array.isArray(data.entries) ? (data.entries as Array<{ callId: string; roundId?: string; tool: string; started: number; ended?: number; status: string }>) : [];

    // Ensure realized segment exists (linking sequential predecessor segment for same member!)
    let seg = tx
      .select()
      .from(swarmSegmentsTable)
      .where(and(eq(swarmSegmentsTable.m, mission.id), eq(swarmSegmentsTable.id, segId)))
      .get();

    if (seg === undefined) {
      const priorSegs = tx
        .select()
        .from(swarmSegmentsTable)
        .where(and(eq(swarmSegmentsTable.m, mission.id), eq(swarmSegmentsTable.member, member.name)))
        .orderBy(asc(swarmSegmentsTable.started))
        .all();
      const lastPred = priorSegs.at(-1)?.id;
      const preds = lastPred !== undefined ? [lastPred] : [];
      tx.insert(swarmSegmentsTable)
        .values({
          m: mission.id,
          id: segId,
          node: nodeId,
          op: opKey,
          attempt,
          member: member.name,
          gen: generation.gen,
          predecessors: JSON.stringify(preds),
          started: at,
          ended: null,
          rounds: 0,
          calls: 0,
          turns: 1,
          coverage,
        })
        .run();
      seg = tx
        .select()
        .from(swarmSegmentsTable)
        .where(and(eq(swarmSegmentsTable.m, mission.id), eq(swarmSegmentsTable.id, segId)))
        .get()!;
    }

    let addedRounds = 0;
    let addedCalls = 0;
    let updatedToolStatus = false;

    for (const r of rounds) {
      if (typeof r.roundId !== "string" || r.roundId.length === 0) continue;
      const existing = tx
        .select()
        .from(swarmFactsTable)
        .where(
          and(
            eq(swarmFactsTable.m, mission.id),
            eq(swarmFactsTable.op, opKey),
            eq(swarmFactsTable.attempt, attempt),
            eq(swarmFactsTable.kind, "round"),
            eq(swarmFactsTable.sourceKey, r.roundId),
          ),
        )
        .get();
      if (existing === undefined) {
        tx.insert(swarmFactsTable)
          .values({
            m: mission.id,
            op: opKey,
            attempt,
            kind: "round",
            sourceKey: r.roundId,
            segment: segId,
            payload: JSON.stringify({ ordinal: r.ordinal ?? 0, final: r.final === true }),
          })
          .run();
        addedRounds += 1;
      }
    }

    for (const e of entries) {
      if (typeof e.callId !== "string" || e.callId.length === 0) continue;
      const existing = tx
        .select()
        .from(swarmFactsTable)
        .where(
          and(
            eq(swarmFactsTable.m, mission.id),
            eq(swarmFactsTable.op, opKey),
            eq(swarmFactsTable.attempt, attempt),
            eq(swarmFactsTable.kind, "tool-call"),
            eq(swarmFactsTable.sourceKey, e.callId),
          ),
        )
        .get();
      const nextPayload = JSON.stringify({
        tool: e.tool,
        status: e.status,
        roundId: e.roundId ?? null,
        started: typeof e.started === "number" ? e.started : at,
        ended: typeof e.ended === "number" ? e.ended : null,
      });
      if (existing === undefined) {
        tx.insert(swarmFactsTable)
          .values({
            m: mission.id,
            op: opKey,
            attempt,
            kind: "tool-call",
            sourceKey: e.callId,
            segment: segId,
            payload: nextPayload,
          })
          .run();
        addedCalls += 1;
      } else if (existing.payload !== nextPayload) {
        tx.update(swarmFactsTable)
          .set({ payload: nextPayload })
          .where(
            and(
              eq(swarmFactsTable.m, mission.id),
              eq(swarmFactsTable.op, opKey),
              eq(swarmFactsTable.attempt, attempt),
              eq(swarmFactsTable.kind, "tool-call"),
              eq(swarmFactsTable.sourceKey, e.callId),
            ),
          )
          .run();
        updatedToolStatus = true;
      }
    }

    if (addedRounds > 0 || addedCalls > 0 || updatedToolStatus || seg.coverage !== coverage) {
      tx.update(swarmSegmentsTable)
        .set({
          rounds: seg.rounds + addedRounds,
          calls: seg.calls + addedCalls,
          coverage,
        })
        .where(and(eq(swarmSegmentsTable.m, mission.id), eq(swarmSegmentsTable.id, segId)))
        .run();

      const prevState = member.state as MemberState;
      if (prevState === "operation-wait" || prevState === "queued") {
        tx.update(swarmMembersTable)
          .set({ state: "working", wait: null, lastActive: at, rev: member.rev + 1 })
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
          .run();
        emitSwarmRecord(
          tx,
          SwarmMemberChanged,
          {
            v: 1,
            mission: mission.id,
            rev: mission.rev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            member: member.name,
            gen: member.gen,
            from: prevState,
            to: "working",
          },
          {
            mission: mission.id,
            rev: mission.rev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            sections: ["roster", "overview"],
            entityIds: [`member:${member.name}`],
            actionable: false,
          },
        );
      } else {
        tx.update(swarmMembersTable)
          .set({ lastActive: at })
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
          .run();
      }

      tx.emit(SwarmTelemetry, {
        v: 1,
        mission: mission.id,
        rev: mission.rev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        planRev: mission.planRev,
        throughSeq: mission.boardSeq,
        coverage: coverage as "exact" | "turn-fallback" | "lower-bound" | "none",
        dirtyIds: [nodeId, `member:${member.name}`],
      });
    }
  }

  /**
   * Handle `session.mcp-status`: immediately block member with `mcp-failed:<status>` when a
   * Swarm/Niwa MCP server reports `failed` or `needs-auth`, fail live assignments, and alert
   * `@coordinator` once per deduped `(member, gen, server, status)` fingerprint.
   */
  private handleMcpStatus(tx: SwarmTx, data: Record<string, unknown>, at: number): void {
    const session = typeof data.session === "string" ? data.session : undefined;
    const server = typeof data.server === "string" ? data.server.trim() : undefined;
    const status = typeof data.status === "string" ? data.status.trim() : undefined;
    if (session === undefined || server === undefined || status === undefined) return;
    if (!isSwarmMcpServer(server)) return;

    const bound = this.lookupBindingByOpOrSession(tx, undefined, session);
    if (bound === null) return;
    const { mission, member, generation } = bound;
    const mState = mission.state as MissionState;
    if (TERMINAL_MISSION_STATES.has(mState) || mState === "closing") return;
    if (
      member.gen !== generation.gen ||
      !generation.isCurrent ||
      generation.ended !== null ||
      member.state === "killed" ||
      member.state === "retiring" ||
      member.state === "switching" ||
      isMemberStoppedByUser(member)
    ) {
      return;
    }

    if (status === "connected") {
      for (const failStatus of ["failed", "needs-auth"] as const) {
        const fp = alertFingerprint({
          member: member.name,
          gen: generation.gen,
          server: server.toLowerCase(),
          status: failStatus,
          kind: "mcp-failure",
        });
        const key = `${mission.id}:mcp-failure:${fp}`;
        const openInc = tx
          .select()
          .from(swarmIncidentsTable)
          .where(
            and(
              eq(swarmIncidentsTable.m, mission.id),
              eq(swarmIncidentsTable.key, key),
              isNull(swarmIncidentsTable.resolved),
            ),
          )
          .get();
        if (openInc !== undefined) {
          tx.update(swarmIncidentsTable)
            .set({ resolved: at })
            .where(and(eq(swarmIncidentsTable.m, mission.id), eq(swarmIncidentsTable.key, key)))
            .run();
          tx.emit(SwarmIncidentChanged, {
            v: 1,
            mission: mission.id,
            rev: mission.rev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            key,
            kind: "mcp-failure",
            state: "resolved",
            refs: JSON.parse(openInc.evidence) as string[],
          });
        }
      }
      return;
    }

    if (!isMcpFailureStatus(status)) return;

    const reasonCode = `mcp-failed:${status}`;
    const detail = redactPrivateText(data.error ?? data.reason ?? "", 180);
    const ws = tx
      .select({ pathRef: swarmWorkspacesTable.pathRef })
      .from(swarmWorkspacesTable)
      .where(and(eq(swarmWorkspacesTable.m, mission.id), eq(swarmWorkspacesTable.id, member.workspace)))
      .get();
    const gitStateHint = collectGitStateHint(ws?.pathRef);
    const reason = (
      detail.length > 0
        ? `${reasonCode} (${server}): ${detail}`
        : `${reasonCode} (${server})`
    ).slice(0, 460);

    tx.update(swarmAssignmentsTable)
      .set({ state: "failed", ended: at })
      .where(
        and(
          eq(swarmAssignmentsTable.m, mission.id),
          eq(swarmAssignmentsTable.member, member.name),
          eq(swarmAssignmentsTable.gen, generation.gen),
          inArray(swarmAssignmentsTable.state, ["queued", "running"]),
        ),
      )
      .run();

    tx.update(swarmSegmentsTable)
      .set({ ended: at })
      .where(
        and(
          eq(swarmSegmentsTable.m, mission.id),
          eq(swarmSegmentsTable.member, member.name),
          eq(swarmSegmentsTable.gen, generation.gen),
          isNull(swarmSegmentsTable.ended),
        ),
      )
      .run();

    const prevState = member.state as MemberState;
    let curRev = mission.rev;
    tx.update(swarmMembersTable)
      .set({ state: "blocked", wait: null, reason, lastActive: at, rev: member.rev + 1 })
      .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
      .run();

    if (member.role === "coordinator" && mState === "running") {
      curRev += 1;
      tx.update(swarmMissionsTable)
        .set({ state: "paused", nextTick: null, rev: curRev, updated: at })
        .where(eq(swarmMissionsTable.id, mission.id))
        .run();
      emitSwarmRecord(
        tx,
        SwarmStateChanged,
        {
          v: 1,
          mission: mission.id,
          rev: curRev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          from: mState,
          to: "paused",
          reason,
        },
        {
          mission: mission.id,
          rev: curRev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          sections: ["overview", "roster"],
          entityIds: [mission.id],
          actionable: true,
        },
      );
      emitMissionRollupInTx({
        tx,
        db: this.api.db,
        missionId: mission.id,
        actorId: "handler:swarm/projector",
        now: at,
      });
    }

    emitSwarmRecord(
      tx,
      SwarmMemberChanged,
      {
        v: 1,
        mission: mission.id,
        rev: curRev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        member: member.name,
        gen: member.gen,
        from: prevState,
        to: "blocked",
        reason,
      },
      {
        mission: mission.id,
        rev: curRev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        sections: ["roster", "overview"],
        entityIds: [`member:${member.name}`],
        actionable: true,
      },
    );

    const citedSeqs = findMemberCitationSeqsInTx(tx, mission.id, member);
    const fp = alertFingerprint({
      member: member.name,
      gen: generation.gen,
      server: server.toLowerCase(),
      status,
      kind: "mcp-failure",
    });
    const refs = [...citedSeqs.map((s) => `#${s}`), `${reasonCode}:${server}`];
    const inc = recordDedupedIncidentInTx({
      tx,
      missionId: mission.id,
      epoch: mission.epoch,
      rev: curRev,
      category: "mcp-failure",
      fingerprint: fp,
      refs,
      actorId: "handler:swarm/projector",
      now: at,
      actionable: true,
    });

    if (inc.opened) {
      const seqList = citedSeqs.length > 0 ? ` refs: ${citedSeqs.map((s) => `#${s}`).join(", ")}.` : "";
      const body = [
        `@coordinator [mcp-failure] member=\`${member.name}\` reason=${reasonCode} server=${redactPrivateText(server, 64)} git_state_hint=${gitStateHint}`,
        ...(detail.length > 0 ? [`detail: ${detail}${seqList}`] : seqList ? [seqList.trim()] : []),
      ].join("\n");
      makePostInTx({
        tx,
        artifacts: this.artifacts,
        missionId: mission.id,
        actor: { kind: "internal", principalId: "handler:swarm/projector", badge: "system" },
        key: `mcp-failed:${member.name}:g${generation.gen}:${fp}:${inc.count}`,
        channel: "main",
        body,
        kind: "alert",
        refs: citedSeqs,
        now: at,
        bypassMemberCheck: true,
      });
    }
  }

  /**
   * Handle terminal turn settlement (`SessionTurnSettled` / `SessionTurnEnded`):
   * - Worker failed/unknown/zero-token turns fail active assignment, block member with safe
   *   `failure.kind` + compact `git_state_hint`, queue bounded `session.read` digest tail
   *   forensics artifact, and post one deduped cited `@coordinator` alert.
   * - Atomically rescans member inbox; if unread qualifying posts arrived during turn,
   *   queues one coalesced wake command (enforcing the 7-wake progress circuit breaker),
   *   otherwise transitions member to `waiting` (or `switching` if self-switch pending).
   */
  private handleTurnSettled(
    tx: SwarmTx,
    type: string,
    data: Record<string, unknown>,
    at: number,
    actor: unknown,
    forensicsTasks: FailureForensicsTask[],
  ): LineageEnd | undefined {
    const op = typeof data.operation === "string" ? data.operation : undefined;
    const session = typeof data.session === "string" ? data.session : undefined;
    const bound = this.lookupBindingByOpOrSession(tx, op, session);
    if (bound === null) return;
    const { mission, member, generation, assignment } = bound;
    if (member.gen !== generation.gen || member.state === "killed" || !generation.isCurrent ||
        generation.ended !== null || mission.state === "closing" || TERMINAL_MISSION_STATES.has(mission.state as MissionState)) return;
    if (isMemberStoppedByUser(member)) {
      if (assignment !== undefined && (assignment.state === "queued" || assignment.state === "running")) {
        tx.update(swarmAssignmentsTable)
          .set({ state: "cancelled", ended: at })
          .where(
            and(
              eq(swarmAssignmentsTable.m, mission.id),
              eq(swarmAssignmentsTable.node, assignment.node),
              eq(swarmAssignmentsTable.attempt, assignment.attempt),
            ),
          )
          .run();
      }
      if (op !== undefined) {
        tx.update(swarmSegmentsTable)
          .set({ ended: at })
          .where(and(eq(swarmSegmentsTable.m, mission.id), eq(swarmSegmentsTable.op, op), isNull(swarmSegmentsTable.ended)))
          .run();
      }
      if (member.state !== "stopped") {
        const prevState = member.state as MemberState;
        tx.update(swarmMembersTable)
          .set({ state: "stopped", wait: null, stoppedByUser: 1, lastActive: at, rev: member.rev + 1 })
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
          .run();
        emitSwarmRecord(
          tx,
          SwarmMemberChanged,
          {
            v: 1,
            mission: mission.id,
            rev: mission.rev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            member: member.name,
            gen: member.gen,
            from: prevState,
            to: "stopped",
            reason: member.reason ?? "Stopped by user",
          },
          {
            mission: mission.id,
            rev: mission.rev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            sections: ["roster", "overview"],
            entityIds: [`member:${member.name}`],
            actionable: true,
          },
        );
      }
      return;
    }
    const result = data.result as { status?: string; how?: string; diagnostic?: string } | undefined;
    const how =
      type === "session.turn.settled"
        ? result?.how
        : typeof data.how === "string"
          ? data.how
          : undefined;
    if (member.role === "coordinator" && generation.ownsSession && result?.status === "ended" &&
        (result.how === "failed" || result.how === "unknown")) {
      const reason = `Coordinator turn ${result.how}: ${result.diagnostic ?? "no result"}`.slice(0, 490);
      if (assignment !== undefined && (assignment.state === "queued" || assignment.state === "running")) {
        tx.update(swarmAssignmentsTable)
          .set({ state: "failed", ended: at })
          .where(
            and(
              eq(swarmAssignmentsTable.m, mission.id),
              eq(swarmAssignmentsTable.node, assignment.node),
              eq(swarmAssignmentsTable.attempt, assignment.attempt),
            ),
          )
          .run();
      }
      if (op !== undefined) {
        tx.update(swarmSegmentsTable)
          .set({ ended: at })
          .where(and(eq(swarmSegmentsTable.m, mission.id), eq(swarmSegmentsTable.op, op), isNull(swarmSegmentsTable.ended)))
          .run();
      }
      const prevState = member.state as MemberState;
      const prevMissionState = mission.state as MissionState;
      const nextRev = prevMissionState === "paused" ? mission.rev : mission.rev + 1;
      tx.update(swarmMembersTable)
        .set({ state: "blocked", wait: null, reason, lastActive: at, rev: member.rev + 1 })
        .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
        .run();
      emitSwarmRecord(
        tx,
        SwarmMemberChanged,
        {
          v: 1,
          mission: mission.id,
          rev: nextRev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          member: member.name,
          gen: member.gen,
          from: prevState,
          to: "blocked",
          reason,
        },
        {
          mission: mission.id,
          rev: nextRev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          sections: ["roster", "overview"],
          entityIds: [`member:${member.name}`],
          actionable: true,
        },
      );
      if (prevMissionState !== "paused") {
        tx.update(swarmMissionsTable)
          .set({ state: "paused", nextTick: null, rev: nextRev, updated: at })
          .where(eq(swarmMissionsTable.id, mission.id))
          .run();
        emitSwarmRecord(
          tx,
          SwarmStateChanged,
          {
            v: 1,
            mission: mission.id,
            rev: nextRev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            from: prevMissionState,
            to: "paused",
            reason,
          },
          {
            mission: mission.id,
            rev: nextRev,
            at,
            actorId: "handler:swarm/projector",
            epoch: mission.epoch,
            sections: ["overview", "roster"],
            entityIds: [mission.id],
            actionable: true,
          },
        );
        emitMissionRollupInTx({
          tx,
          db: this.api.db,
          missionId: mission.id,
          actorId: "handler:swarm/projector",
          now: at,
        });
      }
      return;
    }

    // Explicit user interrupt stops the member and prevents auto-revive until owner resumes.
    const hasOwnerInterruptCmd =
      how === "interrupted" &&
      tx
        .select({ id: swarmCommandsTable.id })
        .from(swarmCommandsTable)
        .where(
          and(
            eq(swarmCommandsTable.m, mission.id),
            eq(swarmCommandsTable.member, member.name),
            eq(swarmCommandsTable.gen, generation.gen),
            eq(swarmCommandsTable.kind, "interrupt"),
            eq(swarmCommandsTable.actor, "owner"),
          ),
        )
        .get() !== undefined;
    if (how === "interrupted" && (hasOwnerInterruptCmd || isUserStopRecord(data, actor))) {
      if (assignment !== undefined && (assignment.state === "queued" || assignment.state === "running")) {
        tx.update(swarmAssignmentsTable)
          .set({ state: "cancelled", ended: at })
          .where(
            and(
              eq(swarmAssignmentsTable.m, mission.id),
              eq(swarmAssignmentsTable.node, assignment.node),
              eq(swarmAssignmentsTable.attempt, assignment.attempt),
            ),
          )
          .run();
      }
      if (op !== undefined) {
        tx.update(swarmSegmentsTable)
          .set({ ended: at })
          .where(and(eq(swarmSegmentsTable.m, mission.id), eq(swarmSegmentsTable.op, op), isNull(swarmSegmentsTable.ended)))
          .run();
      }
      const prevState = member.state as MemberState;
      const reason = redactPrivateText(
        (type === "session.turn.settled" ? result?.diagnostic : data.diagnostic) ?? "Stopped by user",
        460,
      );
      let nextPolicyJson = member.policy;
      try {
        const parsed = JSON.parse(member.policy) as Record<string, unknown>;
        parsed.stoppedByUser = true;
        nextPolicyJson = JSON.stringify(parsed);
      } catch {
        // Keep existing policy JSON
      }
      tx.update(swarmMembersTable)
        .set({
          state: "stopped",
          wait: null,
          reason,
          stoppedByUser: 1,
          policy: nextPolicyJson,
          lastActive: at,
          rev: member.rev + 1,
        })
        .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
        .run();
      emitSwarmRecord(
        tx,
        SwarmMemberChanged,
        {
          v: 1,
          mission: mission.id,
          rev: mission.rev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          member: member.name,
          gen: member.gen,
          from: prevState,
          to: "stopped",
          reason,
        },
        {
          mission: mission.id,
          rev: mission.rev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          sections: ["roster", "overview"],
          entityIds: [`member:${member.name}`],
          actionable: true,
        },
      );
      return;
    }

    // Worker failed, unknown, or zero-token turn -> fail assignment, block member, attach safe forensics, alert once.
    const classified = member.role !== "coordinator" ? classifyTurnFailure(type, data) : null;
    if (classified !== null) {
      if (assignment !== undefined && (assignment.state === "queued" || assignment.state === "running")) {
        tx.update(swarmAssignmentsTable)
          .set({ state: "failed", ended: at })
          .where(
            and(
              eq(swarmAssignmentsTable.m, mission.id),
              eq(swarmAssignmentsTable.node, assignment.node),
              eq(swarmAssignmentsTable.attempt, assignment.attempt),
            ),
          )
          .run();
      }
      tx.update(swarmAssignmentsTable)
        .set({ state: "failed", ended: at })
        .where(
          and(
            eq(swarmAssignmentsTable.m, mission.id),
            eq(swarmAssignmentsTable.member, member.name),
            eq(swarmAssignmentsTable.gen, generation.gen),
            inArray(swarmAssignmentsTable.state, ["queued", "running"]),
          ),
        )
        .run();
      if (op !== undefined) {
        tx.update(swarmSegmentsTable)
          .set({ ended: at })
          .where(and(eq(swarmSegmentsTable.m, mission.id), eq(swarmSegmentsTable.op, op), isNull(swarmSegmentsTable.ended)))
          .run();
      } else {
        tx.update(swarmSegmentsTable)
          .set({ ended: at })
          .where(
            and(
              eq(swarmSegmentsTable.m, mission.id),
              eq(swarmSegmentsTable.member, member.name),
              eq(swarmSegmentsTable.gen, generation.gen),
              isNull(swarmSegmentsTable.ended),
            ),
          )
          .run();
      }

      const ws = tx
        .select({ pathRef: swarmWorkspacesTable.pathRef })
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, mission.id), eq(swarmWorkspacesTable.id, member.workspace)))
        .get();
      const gitStateHint = collectGitStateHint(ws?.pathRef);
      const prevState = member.state as MemberState;
      const reason = `Turn ${classified.kind}: ${classified.diagnostic} [git: ${gitStateHint}]`.slice(0, 460);

      tx.update(swarmMembersTable)
        .set({ state: "blocked", wait: null, reason, lastActive: at, rev: member.rev + 1 })
        .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
        .run();

      emitSwarmRecord(
        tx,
        SwarmMemberChanged,
        {
          v: 1,
          mission: mission.id,
          rev: mission.rev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          member: member.name,
          gen: member.gen,
          from: prevState,
          to: "blocked",
          reason,
        },
        {
          mission: mission.id,
          rev: mission.rev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          sections: ["roster", "overview"],
          entityIds: [`member:${member.name}`],
          actionable: true,
        },
      );

      const citedSeqs = findMemberCitationSeqsInTx(tx, mission.id, member);
      const fp = alertFingerprint({
        member: member.name,
        gen: generation.gen,
        kind: classified.kind,
        diagnostic: classified.diagnostic.slice(0, 120),
      });
      const inc = recordDedupedIncidentInTx({
        tx,
        missionId: mission.id,
        epoch: mission.epoch,
        rev: mission.rev,
        category: "worker-turn-failure",
        fingerprint: fp,
        refs: [...citedSeqs.map((s) => `#${s}`), `failure.kind:${classified.kind}`],
        actorId: "handler:swarm/projector",
        now: at,
        actionable: true,
      });

      if (inc.opened) {
        // Persist initial forensic evidence artifact and alert atomically with journal cursor
        // so a restart/interruption right after commit can never lose the alert.
        const initialPayload = [
          `member: ${member.name} (gen ${generation.gen})`,
          `failure.kind: ${classified.kind}`,
          `how: ${classified.how}`,
          `git_state_hint: ${gitStateHint}`,
          `diagnostic: ${classified.diagnostic}`,
          ...(op ? [`op: ${op}`] : []),
          "",
          "--- session.read digest tail ---",
          "pending async transcript digest",
        ].join("\n");
        const initialArt = this.artifacts.storeTextInTx(tx, {
          mission: mission.id,
          owner: "handler:swarm/projector",
          rootId: mission.rootId,
          purpose: "evidence",
          text: initialPayload,
          mime: "text/plain; charset=utf-8",
          now: at,
        });
        if (assignment !== undefined) {
          tx.update(swarmAssignmentsTable)
            .set({ resultRef: initialArt.ref })
            .where(
              and(
                eq(swarmAssignmentsTable.m, mission.id),
                eq(swarmAssignmentsTable.node, assignment.node),
                eq(swarmAssignmentsTable.attempt, assignment.attempt),
              ),
            )
            .run();
        } else {
          tx.update(swarmAssignmentsTable)
            .set({ resultRef: initialArt.ref })
            .where(
              and(
                eq(swarmAssignmentsTable.m, mission.id),
                eq(swarmAssignmentsTable.member, member.name),
                eq(swarmAssignmentsTable.gen, generation.gen),
                eq(swarmAssignmentsTable.state, "failed"),
                isNull(swarmAssignmentsTable.resultRef),
              ),
            )
            .run();
        }
        const incRow = tx
          .select({ evidence: swarmIncidentsTable.evidence })
          .from(swarmIncidentsTable)
          .where(and(eq(swarmIncidentsTable.m, mission.id), eq(swarmIncidentsTable.key, inc.key)))
          .get();
        if (incRow !== undefined) {
          const refsList = JSON.parse(incRow.evidence) as string[];
          if (!refsList.includes(initialArt.ref)) {
            refsList.push(initialArt.ref);
            tx.update(swarmIncidentsTable)
              .set({ evidence: JSON.stringify(refsList) })
              .where(and(eq(swarmIncidentsTable.m, mission.id), eq(swarmIncidentsTable.key, inc.key)))
              .run();
          }
        }
        const seqList = citedSeqs.length > 0 ? ` refs: ${citedSeqs.map((s) => `#${s}`).join(", ")}.` : "";
        const body = [
          `@coordinator [worker-failure] member=\`${member.name}\` failure.kind=${classified.kind} git_state_hint=${gitStateHint} artifact=${initialArt.ref}`,
          `detail: ${classified.diagnostic}${seqList}`,
        ].join("\n");
        makePostInTx({
          tx,
          artifacts: this.artifacts,
          missionId: mission.id,
          actor: { kind: "internal", principalId: "handler:swarm/projector", badge: "system" },
          key: `turn-failure:${inc.key}`,
          channel: "main",
          body,
          kind: "alert",
          refs: citedSeqs,
          now: at,
          bypassMemberCheck: true,
        });

        forensicsTasks.push({
          missionId: mission.id,
          rootId: mission.rootId,
          memberName: member.name,
          gen: generation.gen,
          session: generation.session ?? session ?? null,
          ...(op !== undefined ? { op } : {}),
          ...(assignment !== undefined
            ? { assignment: { node: assignment.node, attempt: assignment.attempt } }
            : {}),
          failureKind: classified.kind,
          how: classified.how,
          diagnostic: classified.diagnostic,
          gitStateHint,
          incidentKey: inc.key,
          citedSeqs,
          at,
        });
      }
      return;
    }

    // Close active assignment & realized segment
    if (assignment !== undefined && (assignment.state === "queued" || assignment.state === "running")) {
      tx.update(swarmAssignmentsTable)
        .set({ state: "settled", ended: at })
        .where(
          and(
            eq(swarmAssignmentsTable.m, mission.id),
            eq(swarmAssignmentsTable.node, assignment.node),
            eq(swarmAssignmentsTable.attempt, assignment.attempt),
          ),
        )
        .run();
    }

    if (op !== undefined) {
      tx.update(swarmSegmentsTable)
        .set({ ended: at })
        .where(and(eq(swarmSegmentsTable.m, mission.id), eq(swarmSegmentsTable.op, op), isNull(swarmSegmentsTable.ended)))
        .run();
    }

    const prevState = member.state as MemberState;
    if (isMemberStoppedByUser(member)) {
      return;
    }

    // Progress-gated wake circuit breaker: reset on post/node/git-head progress; pause and alert once at 7.
    const wsForProgress = tx
      .select({ pathRef: swarmWorkspacesTable.pathRef })
      .from(swarmWorkspacesTable)
      .where(and(eq(swarmWorkspacesTable.m, mission.id), eq(swarmWorkspacesTable.id, member.workspace)))
      .get();
    const progressFp = computeMemberProgressFingerprintInTx(
      tx,
      mission.id,
      member,
      readGitHead(wsForProgress?.pathRef),
    );
    let effectiveMember = member;
    if (member.wakeFingerprint !== null && progressFp !== member.wakeFingerprint) {
      // Only allow progress to lift a circuit-breaker block; MCP/failure/other blocks stay sticky.
      if (prevState === "blocked") {
        if (member.wakeTripped !== 1 || !member.reason?.startsWith("circuit-breaker:")) {
          tx.update(swarmMembersTable)
            .set({ wakeStreak: 0, wakeTripped: 0, wakeFingerprint: progressFp })
            .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
            .run();
          return;
        }
        tx.update(swarmMembersTable)
          .set({
            state: "waiting",
            reason: null,
            wakeStreak: 0,
            wakeTripped: 0,
            wakeFingerprint: progressFp,
          })
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
          .run();
        effectiveMember = {
          ...member,
          state: "waiting",
          reason: null,
          wakeStreak: 0,
          wakeTripped: 0,
          wakeFingerprint: progressFp,
        };
      } else {
        tx.update(swarmMembersTable)
          .set({ wakeStreak: 0, wakeTripped: 0, wakeFingerprint: progressFp })
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
          .run();
        effectiveMember = { ...member, wakeStreak: 0, wakeTripped: 0, wakeFingerprint: progressFp };
      }
    } else if (prevState === "blocked" || member.wakeTripped === 1) {
      // Never clear MCP/failure/circuit-breaker blocked state on late or paired settlements.
      return;
    } else if (
      member.wakeTripped === 0 &&
      member.wakeFingerprint !== null &&
      member.wakeStreak >= WAKE_CIRCUIT_BREAKER_LIMIT
    ) {
      tripWakeCircuitBreakerInTx({
        tx,
        artifacts: this.artifacts,
        missionId: mission.id,
        member,
        fingerprint: progressFp,
        now: at,
        actorId: "handler:swarm/projector",
      });
      return;
    }

    const mPolicy = JSON.parse(effectiveMember.policy) as {
      waitMode?: "mentions" | "all";
      pendingSwitchCommand?: string;
    };

    // Check if member requested a deferred self model-switch while working (Section 3.5)
    if (mPolicy.pendingSwitchCommand !== undefined) {
      tx.update(swarmMembersTable)
        .set({ state: "switching", wait: null, lastActive: at, rev: member.rev + 1 })
        .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
        .run();
      emitSwarmRecord(
        tx,
        SwarmMemberChanged,
        {
          v: 1,
          mission: mission.id,
          rev: mission.rev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          member: member.name,
          gen: member.gen,
          from: prevState,
          to: "switching",
          reason: "Executing deferred self model switch at settled boundary",
        },
        {
          mission: mission.id,
          rev: mission.rev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          sections: ["roster"],
          entityIds: [`member:${member.name}`],
          actionable: true,
        },
      );
      return;
    }

    // Atomically rescan pending inbox to close settlement-vs-post race (Section 3.3)
    const woke = enqueueWakeForMemberInTx({
      tx,
      artifacts: this.artifacts,
      missionId: mission.id,
      member: effectiveMember,
      actorId: "handler:swarm/projector",
      now: at,
      allowSettling: true,
    });
    if (woke !== null) {
      if (woke.alreadyQueued && member.state !== "queued") {
        tx.update(swarmMembersTable)
          .set({ state: "queued", wait: null, lastActive: at, rev: member.rev + 1 })
          .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
          .run();
      }
      return;
    }

    // No unread messages -> mark member cleanly waiting (0 tokens consumed!)
    tx.update(swarmMembersTable)
      .set({ state: "waiting", wait: null, lastActive: at, rev: member.rev + 1 })
      .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
      .run();

    emitSwarmRecord(
      tx,
      SwarmMemberChanged,
      {
        v: 1,
        mission: mission.id,
        rev: mission.rev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        member: member.name,
        gen: member.gen,
        from: prevState,
        to: "waiting",
      },
      {
        mission: mission.id,
        rev: mission.rev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        sections: ["roster", "overview"],
        entityIds: [`member:${member.name}`],
        actionable: false,
      },
    );
  }

  private handleOperationUncertain(tx: SwarmTx, data: Record<string, unknown>, at: number): void {
    const op = typeof data.op === "string" ? data.op : undefined;
    const session = typeof data.session === "string" ? data.session : undefined;
    const bound = this.lookupBindingByOpOrSession(tx, op, session);
    if (bound === null) return;
    const { mission, member, generation } = bound;
    if (member.gen !== generation.gen || member.state === "killed" || isMemberStoppedByUser(member)) return;

    const prevState = member.state as MemberState;
    const reason = typeof data.reason === "string" ? data.reason : "Uncertain operation delivery requires owner reconciliation";
    tx.update(swarmMembersTable)
      .set({ state: "blocked", reason, rev: member.rev + 1 })
      .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
      .run();
    emitSwarmRecord(
      tx,
      SwarmMemberChanged,
      {
        v: 1,
        mission: mission.id,
        rev: mission.rev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        member: member.name,
        gen: member.gen,
        from: prevState,
        to: "blocked",
        reason,
      },
      {
        mission: mission.id,
        rev: mission.rev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        sections: ["roster", "overview"],
        entityIds: [`member:${member.name}`],
        actionable: true,
      },
    );
  }

  private handleOperationCancelled(tx: SwarmTx, data: Record<string, unknown>, at: number): void {
    const op = typeof data.op === "string" ? data.op : undefined;
    const session = typeof data.session === "string" ? data.session : undefined;
    const bound = this.lookupBindingByOpOrSession(tx, op, session);
    if (bound === null) return;
    const { mission, member, generation, assignment } = bound;
    if (assignment !== undefined) {
      tx.update(swarmAssignmentsTable)
        .set({ state: "cancelled", ended: at })
        .where(
          and(
            eq(swarmAssignmentsTable.m, mission.id),
            eq(swarmAssignmentsTable.node, assignment.node),
            eq(swarmAssignmentsTable.attempt, assignment.attempt),
          ),
        )
        .run();
    }
    if (
      member.gen === generation.gen &&
      member.state !== "killed" &&
      member.state !== "retiring" &&
      member.state !== "blocked" &&
      !isMemberStoppedByUser(member)
    ) {
      tx.update(swarmMembersTable)
        .set({ state: "waiting", wait: null, rev: member.rev + 1 })
        .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
        .run();
    }
  }

  private handleSessionEnded(
    tx: SwarmTx,
    data: Record<string, unknown>,
    at: number,
    actor?: unknown,
  ): LineageEnd | undefined {
    const session = typeof data.session === "string" ? data.session : undefined;
    if (session === undefined) return;
    const bound = this.lookupBindingByOpOrSession(tx, undefined, session);
    if (bound === null) return;
    const { mission, member, generation } = bound;
    const mState = mission.state as MissionState;
    if (TERMINAL_MISSION_STATES.has(mState) || mState === "closing") return;
    if (
      member.gen !== generation.gen ||
      generation.status === "ended" ||
      member.state === "killed" ||
      member.state === "retiring" ||
      member.state === "switching"
    ) {
      return;
    }

    const prevState = member.state as MemberState;
    const incomingReason =
      typeof data.reason === "string" && data.reason.trim().length > 0
        ? data.reason.trim().slice(0, 450)
        : "Session ended unexpectedly";
    const alreadyStoppedByUser = isMemberStoppedByUser(member);
    const incomingUserStop = isUserStopRecord(data, actor);
    const stoppedByUser = alreadyStoppedByUser || incomingUserStop;
    const reason = alreadyStoppedByUser && !incomingUserStop && member.reason ? member.reason : incomingReason;
    let nextPolicyJson = member.policy;
    if (stoppedByUser) {
      try {
        const parsed = JSON.parse(member.policy) as Record<string, unknown>;
        parsed.stoppedByUser = true;
        nextPolicyJson = JSON.stringify(parsed);
      } catch {
        // Keep existing policy JSON
      }
    }

    tx.update(swarmAssignmentsTable)
      .set({ state: "failed", ended: at })
      .where(
        and(
          eq(swarmAssignmentsTable.m, mission.id),
          eq(swarmAssignmentsTable.member, member.name),
          eq(swarmAssignmentsTable.gen, generation.gen),
          inArray(swarmAssignmentsTable.state, ["queued", "running"]),
        ),
      )
      .run();

    tx.update(swarmGenerationsTable)
      .set({ isCurrent: 0, status: "ended", ended: at })
      .where(
        and(
          eq(swarmGenerationsTable.m, mission.id),
          eq(swarmGenerationsTable.member, member.id),
          eq(swarmGenerationsTable.gen, generation.gen),
        ),
      )
      .run();

    tx.update(swarmMembersTable)
      .set({
        state: "stopped",
        wait: null,
        reason,
        stoppedByUser: stoppedByUser ? 1 : 0,
        policy: nextPolicyJson,
        lastActive: at,
        rev: member.rev + 1,
      })
      .where(and(eq(swarmMembersTable.m, mission.id), eq(swarmMembersTable.id, member.id)))
      .run();

    emitSwarmRecord(
      tx,
      SwarmMemberChanged,
      {
        v: 1,
        mission: mission.id,
        rev: mission.rev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        member: member.name,
        gen: member.gen,
        from: prevState,
        to: "stopped",
        reason,
      },
      {
        mission: mission.id,
        rev: mission.rev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        sections: ["roster", "overview"],
        entityIds: [`member:${member.name}`],
        actionable: true,
      },
    );
    if (member.role === "coordinator" && mState !== "paused") {
      const pauseReason = `Coordinator session ended: ${reason}`.slice(0, 490);
      const nextRev = mission.rev + 1;
      tx.update(swarmMissionsTable)
        .set({ state: "paused", nextTick: null, rev: nextRev, updated: at })
        .where(eq(swarmMissionsTable.id, mission.id))
        .run();
      emitSwarmRecord(
        tx,
        SwarmStateChanged,
        {
          v: 1,
          mission: mission.id,
          rev: nextRev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          from: mState,
          to: "paused",
          reason: pauseReason,
        },
        {
          mission: mission.id,
          rev: nextRev,
          at,
          actorId: "handler:swarm/projector",
          epoch: mission.epoch,
          sections: ["overview", "roster"],
          entityIds: [mission.id],
          actionable: true,
        },
      );
      emitMissionRollupInTx({
        tx,
        db: this.api.db,
        missionId: mission.id,
        actorId: "handler:swarm/projector",
        now: at,
      });
    }
  }

  private handleRequestOutcome(
    tx: SwarmTx,
    type: string,
    data: Record<string, unknown>,
    at: number,
  ): void {
    const reqId = typeof data.id === "string" ? data.id : undefined;
    if (reqId === undefined) return;
    markReverseRequestResolvedInTx(
      tx,
      reqId,
      type === "request.answered" ? "answered" : type === "request.cancelled" ? "cancelled" : "expired",
      at,
    );
    const dec = tx
      .select()
      .from(swarmDecisionsTable)
      .where(eq(swarmDecisionsTable.request, reqId))
      .get();
    if (dec === undefined) return;
    const mission = tx
      .select()
      .from(swarmMissionsTable)
      .where(eq(swarmMissionsTable.id, dec.m))
      .get();
    if (mission === undefined) return;

    const nextState: "answered" | "cancelled" | "expired" =
      type === "request.answered"
        ? "answered"
        : type === "request.cancelled"
          ? "cancelled"
          : "expired";

    let answerRef: string | null = null;
    let answerJson: string | null = null;
    if (type === "request.answered" && data.answer !== undefined) {
      answerJson = JSON.stringify(data.answer);
      const art = this.artifacts.storeTextInTx(tx, {
        mission: mission.id,
        owner: "owner",
        rootId: mission.rootId,
        purpose: "evidence",
        text: answerJson,
        mime: "application/json",
        now: at,
      });
      answerRef = art.ref;
    }

    tx.update(swarmDecisionsTable)
      .set({ state: nextState, answerRef, answerJson })
      .where(and(eq(swarmDecisionsTable.m, mission.id), eq(swarmDecisionsTable.id, dec.id)))
      .run();

    // Unblock node waiting on this decision
    if (dec.node !== null && nextState === "answered") {
      tx.update(swarmNodesTable)
        .set({ state: "ready" })
        .where(
          and(
            eq(swarmNodesTable.m, mission.id),
            eq(swarmNodesTable.id, dec.node),
            eq(swarmNodesTable.state, "blocked"),
          ),
        )
        .run();
    }

    const nextRev = mission.rev + 1;
    tx.update(swarmMissionsTable)
      .set({ rev: nextRev, updated: at, lastActivityAt: at })
      .where(eq(swarmMissionsTable.id, mission.id))
      .run();

    emitSwarmRecord(
      tx,
      SwarmDecisionChanged,
      {
        v: 1,
        mission: mission.id,
        rev: nextRev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        id: dec.id,
        request: reqId,
        state: nextState,
      },
      {
        mission: mission.id,
        rev: nextRev,
        at,
        actorId: "handler:swarm/projector",
        epoch: mission.epoch,
        sections: ["decisions", "overview"],
        entityIds: [`decision:${dec.id}`],
        actionable: true,
      },
    );
  }

  private stoppedDevStart(tx: SwarmTx, rec: StoredRecord): LineageEnd[] {
    const data = rec.data as { run: string; outcome?: { status: string }; kind?: string };
    const status = rec.type === RunPauseRequested.name ? data.kind :
      rec.type === RunSuperseded.name ? "superseded" : data.outcome?.status;
    if (status !== "failed" && status !== "cancelled" && status !== "superseded" && status !== "deadline") return [];
    // The host verified the builtin when it wrote this reservation. A revoked or replaced
    // workflow needs no new rights to dispose of its own work after it stops.
    const rows = tx.select({ missionId: swarmLaunchKeysTable.m }).from(swarmLaunchKeysTable)
      .innerJoin(swarmMissionsTable, eq(swarmMissionsTable.id, swarmLaunchKeysTable.m))
      .where(and(
        eq(swarmLaunchKeysTable.principal, `run:${data.run}`),
        eq(swarmLaunchKeysTable.authority, "dev/start"),
        isNull(swarmLaunchKeysTable.shutdown),
        inArray(swarmMissionsTable.state, ["running", "paused", "creating"]),
      )).all();
    return rows.map(({ missionId }) => ({
      missionId, outcome: status === "failed" ? "failed" : "cancelled", reason: `DevStart ${status}`,
    }));
  }

  private handleRunSuperseded(tx: SwarmTx, data: Record<string, unknown>): void {
    const oldRun = typeof data.run === "string" ? data.run : undefined;
    const byRun = typeof data.by === "string" ? data.by : undefined;
    if (oldRun === undefined || byRun === undefined) return;
    const runRow = tx
      .select()
      .from(swarmRunsTable)
      .where(eq(swarmRunsTable.run, oldRun))
      .get();
    if (runRow === undefined) return;
    tx.update(swarmRunsTable)
      .set({ state: "superseded" })
      .where(and(eq(swarmRunsTable.m, runRow.m), eq(swarmRunsTable.epoch, runRow.epoch)))
      .run();
  }

  private handleRunFinished(
    tx: SwarmTx,
    data: Record<string, unknown>,
  ): LineageEnd | null {
    const runId = typeof data.run === "string" ? data.run : undefined;
    if (runId === undefined) return null;
    const runRow = tx
      .select()
      .from(swarmRunsTable)
      .where(eq(swarmRunsTable.run, runId))
      .get();
    if (runRow === undefined) return null;

    const outcome = data.outcome as { status?: string } | string | undefined;
    const status = typeof outcome === "string" ? outcome : outcome?.status ?? "unknown";
    if (status === "continued" || runRow.state === "superseded") {
      // Rotation handoff to successor — NEVER run cleanup!
      return null;
    }

    tx.update(swarmRunsTable)
      .set({ state: status })
      .where(and(eq(swarmRunsTable.m, runRow.m), eq(swarmRunsTable.epoch, runRow.epoch)))
      .run();

    const mission = tx
      .select()
      .from(swarmMissionsTable)
      .where(eq(swarmMissionsTable.id, runRow.m))
      .get();
    if (mission === undefined) return null;
    if (mission.run !== runId || mission.state === "closing") return null;
    if (mission.state === "completed" || mission.state === "cancelled" || mission.state === "failed") {
      return null;
    }
    return {
      missionId: mission.id, outcome: status === "cancelled" ? "cancelled" : "failed",
      reason: `Supervisor run ended (${status})`,
    };
  }
}

/** Suppress unused import check if needed. */
export const _PROJECTOR_VERSION = 1;
