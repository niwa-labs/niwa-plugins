import { and, eq, inArray, or } from "drizzle-orm";
import type { Address, JournalReader, RecordType, RecordTypeName, Seq, StoredRecord } from "@niwa-labs/niwa/core";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import {
  RequestAnswered,
  RequestCancelledRecord,
  RequestCreated,
  RequestExpiredRecord,
} from "@niwa-labs/niwa/requests/records";
import {
  SessionEnded,
  SessionMarked,
  SessionOperationQueued,
  SessionReverseAsked,
  SessionStarted,
  SessionTurnEnded,
  SessionTurnSettled,
} from "@niwa-labs/niwa/sessions/records";
import type { z } from "zod";
import type { SwarmTx } from "./artifacts.ts";
import { TERMINAL_MISSION_STATES } from "./contracts.ts";
import type { ExternalWaitEvent, MemberState, MissionState } from "./contracts.ts";
import {
  swarmAssignmentsTable,
  swarmDecisionsTable,
  swarmGenerationsTable,
  swarmMembersTable,
  swarmMissionsTable,
} from "./db.ts";
import { SwarmChanged } from "./records.ts";

export type SwarmWaitEventKind = "post" | "state" | "grant" | "channel" | "attention" | "event" | "shutdown";

export interface SwarmWaitEvent {
  readonly mission: string;
  readonly kind: SwarmWaitEventKind;
  readonly channel?: string;
  readonly seq?: number;
  readonly terminal?: boolean;
  readonly toState?: MissionState;
  readonly event?: ExternalWaitEvent;
}

export interface SwarmWaitBusContext {
  readonly db?: PluginDb;
  readonly journal?: () => JournalReader | undefined;
  readonly sessionIndex?: SwarmSessionIndex;
}

export type RequestCreatedData = z.output<typeof RequestCreated.schema>;

export interface TrackedJournalRequest {
  readonly rec: StoredRecord;
  readonly data: RequestCreatedData;
}

export interface TrackedStuckSubject {
  readonly subject: string;
  readonly kind: string;
  readonly since: number;
  readonly last: number;
  readonly at: number;
}

export interface ResolvedMemberSession {
  readonly missionId: string;
  readonly missionState: MissionState;
  readonly memberId: string;
  readonly memberName: string;
  readonly memberState: MemberState;
  readonly generation: number;
  readonly session: string | null;
  readonly mark: string | null;
}

const MAX_SESSION_INDEX_ENTRIES = 4096;

function setBounded(map: Map<string, string>, key: string, value: string): void {
  map.set(key, value);
  if (map.size > MAX_SESSION_INDEX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function formatWaitSummary(text: string, hint: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length === 0) return hint;
  if (clean.length <= 500) return clean;
  const suffix = ` (totalChars=${clean.length}; ${hint})`;
  return `${clean.slice(0, Math.max(1, 500 - suffix.length)).trimEnd()}${suffix}`;
}

/**
 * Bounded in-memory index mapping session refs (`<harness> <native>`), Niwa session IDs (`s-...`),
 * and MCP session marks (`NIWA_SESSION_MARK`), with read-only journal fallback on cache misses.
 */
export class SwarmSessionIndex {
  private readonly refToId = new Map<string, string>();
  private readonly idToRef = new Map<string, string>();
  private readonly refToMark = new Map<string, string>();
  private readonly markToRef = new Map<string, string>();
  private readonly opToSession = new Map<string, string>();

  recordStart(id: string, ref: string): void {
    setBounded(this.refToId, ref, id);
    setBounded(this.idToRef, id, ref);
  }

  recordMark(ref: string, mark: string): void {
    setBounded(this.refToMark, ref, mark);
    setBounded(this.markToRef, mark, ref);
  }

  recordOperation(op: string, session: string): void {
    setBounded(this.opToSession, op, session);
  }

  getSessionByOp(op: string, journal?: JournalReader): string | undefined {
    const cached = this.opToSession.get(op);
    if (cached !== undefined) return cached;
    if (journal === undefined) return undefined;
    const queued = journal.find({ type: SessionOperationQueued.name, field: "op", equals: op }).at(-1);
    if (queued !== undefined) {
      const parsed = queued.data as { session?: unknown };
      if (typeof parsed.session === "string" && parsed.session.length > 0) {
        this.recordOperation(op, parsed.session);
        return parsed.session;
      }
    }
    return undefined;
  }

  getMarkByRef(ref: string): string | undefined {
    return this.refToMark.get(ref);
  }

  getIdByRef(ref: string): string | undefined {
    return this.refToId.get(ref);
  }

  getRefById(id: string): string | undefined {
    return this.idToRef.get(id);
  }

  observe(records: readonly StoredRecord[]): void {
    for (const rec of records) {
      if (rec.type === SessionStarted.name) {
        const data = rec.data as { id?: unknown; session?: unknown } | undefined;
        if (typeof data?.id === "string" && typeof data?.session === "string") {
          this.recordStart(data.id, data.session);
        }
      } else if (rec.type === SessionMarked.name) {
        const data = rec.data as { session?: unknown; mark?: unknown } | undefined;
        if (typeof data?.session === "string" && typeof data?.mark === "string") {
          this.recordMark(data.session, data.mark);
        }
      } else if (rec.type === SessionOperationQueued.name) {
        const data = rec.data as { op?: unknown; session?: unknown } | undefined;
        if (typeof data?.op === "string" && typeof data?.session === "string") {
          this.recordOperation(data.op, data.session);
        }
      }
    }
  }

  /** Expand one session key (ref, `s-...` id, or mark) into all known equivalent keys. */
  expandCandidates(candidate: string, journal?: JournalReader): string[] {
    const out = new Set<string>();
    const add = (value: string | undefined) => {
      if (value !== undefined && value.length > 0) out.add(value);
    };
    add(candidate);

    let ref = this.idToRef.get(candidate) ?? this.markToRef.get(candidate);
    let id = this.refToId.get(candidate);
    let mark = this.refToMark.get(candidate);

    if (journal !== undefined && ref === undefined && id === undefined) {
      const byRef = journal.find({ type: SessionStarted.name, field: "session", equals: candidate }).at(-1);
      if (byRef !== undefined) {
        const parsed = byRef.data as { id?: unknown; session?: unknown };
        if (typeof parsed.id === "string" && typeof parsed.session === "string") {
          this.recordStart(parsed.id, parsed.session);
          id = parsed.id;
          ref = parsed.session;
        }
      } else {
        const byId = journal.find({ type: SessionStarted.name, field: "id", equals: candidate }).at(-1);
        if (byId !== undefined) {
          const parsed = byId.data as { id?: unknown; session?: unknown };
          if (typeof parsed.id === "string" && typeof parsed.session === "string") {
            this.recordStart(parsed.id, parsed.session);
            id = parsed.id;
            ref = parsed.session;
          }
        }
      }
    }

    if (journal !== undefined && mark === undefined) {
      const refForMark = ref ?? candidate;
      const markedByRef = journal.find({ type: SessionMarked.name, field: "session", equals: refForMark }).at(-1);
      if (markedByRef !== undefined) {
        const parsed = markedByRef.data as { session?: unknown; mark?: unknown };
        if (typeof parsed.session === "string" && typeof parsed.mark === "string") {
          this.recordMark(parsed.session, parsed.mark);
          mark = parsed.mark;
          ref = parsed.session;
        }
      } else {
        const markedByMark = journal.find({ type: SessionMarked.name, field: "mark", equals: candidate }).at(-1);
        if (markedByMark !== undefined) {
          const parsed = markedByMark.data as { session?: unknown; mark?: unknown };
          if (typeof parsed.session === "string" && typeof parsed.mark === "string") {
            this.recordMark(parsed.session, parsed.mark);
            mark = parsed.mark;
            ref = parsed.session;
          }
        }
      }
    }

    if (ref !== undefined) {
      add(ref);
      add(this.refToId.get(ref));
      add(this.refToMark.get(ref));
    }
    add(id);
    if (id !== undefined) add(this.idToRef.get(id));
    add(mark);
    if (mark !== undefined) {
      const markRef = this.markToRef.get(mark);
      add(markRef);
      if (markRef !== undefined) add(this.refToId.get(markRef));
    }

    return [...out];
  }

  /** Expand a request `from` address into candidate session/mark keys when it names a session or client. */
  expandAddressCandidates(from: Address | undefined, journal?: JournalReader): string[] {
    if (from === undefined) return [];
    const out = new Set<string>();
    if (from.kind === "session") {
      for (const c of this.expandCandidates(`${from.harness} ${from.id}`, journal)) out.add(c);
      for (const c of this.expandCandidates(from.id, journal)) out.add(c);
    } else if (from.kind === "client") {
      for (const c of this.expandCandidates(from.id, journal)) out.add(c);
      if (from.id.startsWith("session:")) {
        for (const c of this.expandCandidates(from.id.slice("session:".length), journal)) out.add(c);
      }
    }
    return [...out];
  }
}

const TRACKED_JOURNAL_SIGNAL_TYPES: RecordTypeName[] = [
  RequestCreated.name,
  RequestAnswered.name,
  RequestCancelledRecord.name,
  RequestExpiredRecord.name,
  SessionEnded.name,
  "watch.stuck" as RecordTypeName,
  "watch.recovered" as RecordTypeName,
];

/**
 * Pure read-only incremental in-memory projection over journal request & stall records.
 * Performs zero DB writes and zero journal mutations; advances O(delta) per call.
 */
export class SwarmJournalSignalTracker {
  private cursorSeq = 0;
  private readonly openRequests = new Map<string, TrackedJournalRequest>();
  private readonly stuckSubjects = new Map<string, TrackedStuckSubject>();

  observe(records: readonly StoredRecord[]): void {
    for (const rec of records) {
      if (rec.type === RequestCreated.name) {
        const parsed = RequestCreated.schema.safeParse(rec.data);
        if (parsed.success) {
          this.openRequests.set(parsed.data.id, { rec, data: parsed.data });
        }
      } else if (
        rec.type === RequestAnswered.name ||
        rec.type === RequestCancelledRecord.name ||
        rec.type === RequestExpiredRecord.name
      ) {
        const data = rec.data as { id?: unknown } | undefined;
        if (typeof data?.id === "string") {
          this.openRequests.delete(data.id);
        }
      } else if (rec.type === "watch.stuck") {
        const data = rec.data as { subject?: unknown; kind?: unknown; since?: unknown; last?: unknown } | undefined;
        if (typeof data?.subject === "string" && typeof data?.kind === "string") {
          this.stuckSubjects.set(data.subject, {
            subject: data.subject,
            kind: data.kind,
            since: typeof data.since === "number" ? data.since : Number(rec.at) || 0,
            last: typeof data.last === "number" ? data.last : Number(rec.at) || 0,
            at: Number(rec.at) || (typeof data.since === "number" ? data.since : 0),
          });
        }
      } else if (rec.type === "watch.recovered") {
        const data = rec.data as { subject?: unknown } | undefined;
        if (typeof data?.subject === "string") {
          this.stuckSubjects.delete(data.subject);
        }
      } else if (rec.type === SessionEnded.name) {
        const data = rec.data as { session?: unknown } | undefined;
        if (typeof data?.session === "string") {
          this.stuckSubjects.delete(`session:${data.session}`);
        }
      }
    }
  }

  sync(journal: JournalReader | undefined): void {
    if (journal === undefined) return;
    for (;;) {
      const batch = journal.since(this.cursorSeq as Seq, TRACKED_JOURNAL_SIGNAL_TYPES, 500);
      if (batch.length === 0) break;
      this.observe(batch);
      const lastSeq = Number(batch[batch.length - 1]!.seq);
      if (lastSeq <= this.cursorSeq) break;
      this.cursorSeq = lastSeq;
      if (batch.length < 500) break;
    }
  }

  listOpenRequests(journal: JournalReader | undefined, now: number): TrackedJournalRequest[] {
    this.sync(journal);
    const active: TrackedJournalRequest[] = [];
    for (const entry of this.openRequests.values()) {
      if (entry.data.deadline !== undefined && entry.data.deadline <= now) continue;
      active.push(entry);
    }
    return active;
  }

  listStuckSubjects(journal: JournalReader | undefined): TrackedStuckSubject[] {
    this.sync(journal);
    return [...this.stuckSubjects.values()];
  }
}

/** Resolve any session/mark candidate list to its current Swarm member generation (read-only). */
export function resolveCurrentMemberByCandidates(
  db: Pick<PluginDb, "client">,
  candidates: readonly string[],
  opts?: { missionId?: string },
): ResolvedMemberSession | null {
  if (candidates.length === 0) return null;
  const unique = [...new Set(candidates)];
  const whereClause =
    opts?.missionId !== undefined
      ? and(
          eq(swarmGenerationsTable.m, opts.missionId),
          eq(swarmGenerationsTable.isCurrent, 1),
          or(
            inArray(swarmGenerationsTable.session, unique),
            inArray(swarmGenerationsTable.mark, unique),
          ),
        )
      : and(
          eq(swarmGenerationsTable.isCurrent, 1),
          or(
            inArray(swarmGenerationsTable.session, unique),
            inArray(swarmGenerationsTable.mark, unique),
          ),
        );

  const genRow = db.client.select().from(swarmGenerationsTable).where(whereClause).get();
  if (genRow === undefined) return null;

  const member = db.client
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, genRow.m), eq(swarmMembersTable.id, genRow.member)))
    .get();
  if (member === undefined) return null;

  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, genRow.m))
    .get();
  if (mission === undefined) return null;

  return {
    missionId: mission.id,
    missionState: mission.state as MissionState,
    memberId: member.id,
    memberName: member.name,
    memberState: member.state as MemberState,
    generation: genRow.gen,
    session: genRow.session,
    mark: genRow.mark,
  };
}

function isActiveMissionState(state: MissionState): boolean {
  return !TERMINAL_MISSION_STATES.has(state) && state !== "closing";
}

function isUnexpectedSessionExitMemberState(state: MemberState): boolean {
  return state !== "killed" && state !== "retiring" && state !== "switching";
}

/** Extract the originating session ref or asker address from a `RequestCreated` journal record. */
export function extractRequestOrigin(
  rec: StoredRecord,
  data: RequestCreatedData,
  journal: JournalReader | undefined,
): { sessionRef?: string; from?: Address } {
  if (rec.cause !== null && journal !== undefined) {
    const causeRec = journal.get(rec.cause);
    if (causeRec !== undefined && causeRec.type === SessionReverseAsked.name) {
      const parsed = SessionReverseAsked.schema.safeParse(causeRec.data);
      if (parsed.success) {
        return { sessionRef: parsed.data.session, from: data.from };
      }
    }
  }
  return { from: data.from };
}

type Listener = (event: SwarmWaitEvent) => void;

/**
 * In-process mission-scoped wakeup bus driven exclusively by committed records (`api.onCommit`).
 * Guarantees zero cross-mission wakes and zero wasted polling for external `swarm.wait` callers.
 */
export class SwarmWaitBus {
  private readonly listeners = new Map<string, Set<Listener>>();

  subscribe(mission: string, listener: Listener): () => void {
    let set = this.listeners.get(mission);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(mission, set);
    }
    set.add(listener);
    return () => {
      const cur = this.listeners.get(mission);
      if (cur === undefined) return;
      cur.delete(listener);
      if (cur.size === 0) this.listeners.delete(mission);
    };
  }

  publish(event: SwarmWaitEvent): void {
    const set = this.listeners.get(event.mission);
    if (set === undefined || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // Isolate waiter callback errors
      }
    }
  }

  /** Cleanly wake and release all active waiters when the host service shuts down. */
  shutdown(): void {
    for (const [mission, set] of [...this.listeners.entries()]) {
      for (const listener of [...set]) {
        try {
          listener({ mission, kind: "shutdown" });
        } catch {
          // Isolate waiter callback errors
        }
      }
    }
    this.listeners.clear();
  }

  handleCommittedRecords(records: readonly StoredRecord[], ctx?: SwarmWaitBusContext): void {
    const db = ctx?.db?.open ? ctx.db : undefined;
    const journal = ctx?.journal?.();
    const sessionIndex = ctx?.sessionIndex;

    const resolveSession = (candidate: string | undefined, op?: string): ResolvedMemberSession | null => {
      if (db === undefined) return null;
      if (op !== undefined) {
        const assignment = db.client
          .select()
          .from(swarmAssignmentsTable)
          .where(eq(swarmAssignmentsTable.op, op))
          .get();
        if (assignment !== undefined) {
          const member = db.client
            .select()
            .from(swarmMembersTable)
            .where(and(eq(swarmMembersTable.m, assignment.m), eq(swarmMembersTable.name, assignment.member)))
            .get();
          const mission = db.client
            .select()
            .from(swarmMissionsTable)
            .where(eq(swarmMissionsTable.id, assignment.m))
            .get();
          if (member !== undefined && mission !== undefined) {
            const genRow = db.client
              .select()
              .from(swarmGenerationsTable)
              .where(
                and(
                  eq(swarmGenerationsTable.m, assignment.m),
                  eq(swarmGenerationsTable.member, member.id),
                  eq(swarmGenerationsTable.gen, assignment.gen),
                ),
              )
              .get();
            if (genRow !== undefined && genRow.isCurrent === 1) {
              return {
                missionId: mission.id,
                missionState: mission.state as MissionState,
                memberId: member.id,
                memberName: member.name,
                memberState: member.state as MemberState,
                generation: genRow.gen,
                session: genRow.session,
                mark: genRow.mark,
              };
            }
          }
        }
      }
      if (candidate === undefined) return null;
      const candidates = sessionIndex
        ? sessionIndex.expandCandidates(candidate, journal)
        : [candidate];
      return resolveCurrentMemberByCandidates(db, candidates);
    };

    for (const rec of records) {
      const at = Number(rec.at) || Date.now();

      if (rec.type === "swarm.posted") {
        const data = rec.data as { mission?: string; channel?: string; seq?: number };
        if (typeof data.mission === "string") {
          this.publish({
            mission: data.mission,
            kind: "post",
            channel: data.channel,
            seq: data.seq,
          });
        }
      } else if (rec.type === "swarm.closed") {
        const data = rec.data as { mission?: string };
        if (typeof data.mission === "string") {
          this.publish({ mission: data.mission, kind: "state", terminal: true });
        }
      } else if (rec.type === "swarm.state-changed") {
        const data = rec.data as { mission?: string; from?: string; to?: string; reason?: string };
        if (typeof data.mission === "string") {
          const toState = data.to as MissionState | undefined;
          const terminal = toState !== undefined && TERMINAL_MISSION_STATES.has(toState);
          const nonClosingEvent: ExternalWaitEvent | undefined =
            !terminal && toState !== undefined && toState !== "closing"
              ? {
                  kind: "state-changed",
                  summary: formatWaitSummary(
                    data.reason
                      ? `Mission state changed ${data.from ?? ""} -> ${toState}: ${data.reason}`
                      : `Mission state changed ${data.from ?? ""} -> ${toState}`,
                    "use swarm.status for full mission state",
                  ),
                  at,
                }
              : undefined;
          this.publish({
            mission: data.mission,
            kind: "state",
            terminal,
            ...(toState === undefined ? {} : { toState }),
            ...(nonClosingEvent === undefined ? {} : { event: nonClosingEvent }),
          });
        }
      } else if (rec.type === "swarm.channel-changed") {
        const data = rec.data as { mission?: string; channel?: string };
        if (typeof data.mission === "string") {
          this.publish({ mission: data.mission, kind: "channel", channel: data.channel });
        }
      } else if (rec.type === "swarm.incident-changed") {
        const data = rec.data as {
          mission?: string;
          key?: string;
          kind?: string;
          state?: string;
          refs?: string[];
        };
        if (
          typeof data.mission === "string" &&
          (data.state === "opened" || data.state === "pinged" || data.state === "escalated")
        ) {
          const refs = Array.isArray(data.refs) ? data.refs.join(", ") : "";
          const keyParts = typeof data.key === "string" ? data.key.split(":") : [];
          const maybeMember =
            keyParts.length >= 4 && data.kind !== "circular-wait" ? keyParts[2] : undefined;
          this.publish({
            mission: data.mission,
            kind: "attention",
            event: {
              kind: "worker-stalled",
              ...(maybeMember !== undefined && maybeMember.length > 0 ? { member: maybeMember } : {}),
              summary: formatWaitSummary(
                refs.length > 0
                  ? `Stall incident (${data.kind ?? "unknown"}): ${refs}`
                  : `Stall incident (${data.kind ?? "unknown"})`,
                "use swarm.snapshot for full stall details",
              ),
              at,
            },
          });
        }
      } else if (rec.type === "swarm.member-changed") {
        const data = rec.data as {
          mission?: string;
          member?: string;
          gen?: number;
          from?: string;
          to?: string;
          reason?: string;
        };
        if (typeof data.mission !== "string" || typeof data.member !== "string") continue;
        if (data.to === "blocked" && data.from !== "blocked") {
          const missionRow = db?.client
            .select({ state: swarmMissionsTable.state })
            .from(swarmMissionsTable)
            .where(eq(swarmMissionsTable.id, data.mission))
            .get();
          if (missionRow === undefined || isActiveMissionState(missionRow.state as MissionState)) {
            this.publish({
              mission: data.mission,
              kind: "attention",
              event: {
                kind: "worker-stalled",
                member: data.member,
                summary: formatWaitSummary(
                  data.reason ?? `Member ${data.member} is blocked`,
                  "use swarm.status for member details",
                ),
                at,
              },
            });
          }
        } else if (
          data.to === "stopped" &&
          data.from !== "stopped" &&
          data.from !== "retiring" &&
          data.from !== "killed"
        ) {
          const missionRow = db?.client
            .select({ state: swarmMissionsTable.state })
            .from(swarmMissionsTable)
            .where(eq(swarmMissionsTable.id, data.mission))
            .get();
          if (missionRow === undefined || isActiveMissionState(missionRow.state as MissionState)) {
            let memberSession: string | undefined;
            if (db !== undefined) {
              const memberRow = db.client
                .select({ id: swarmMembersTable.id, gen: swarmMembersTable.gen })
                .from(swarmMembersTable)
                .where(and(eq(swarmMembersTable.m, data.mission), eq(swarmMembersTable.name, data.member)))
                .get();
              if (memberRow !== undefined) {
                const genRow = db.client
                  .select({ session: swarmGenerationsTable.session })
                  .from(swarmGenerationsTable)
                  .where(
                    and(
                      eq(swarmGenerationsTable.m, data.mission),
                      eq(swarmGenerationsTable.member, memberRow.id),
                      eq(swarmGenerationsTable.gen, data.gen ?? memberRow.gen),
                    ),
                  )
                  .get();
                if (genRow?.session) memberSession = genRow.session;
              }
            }
            this.publish({
              mission: data.mission,
              kind: "event",
              event: {
                kind: "session-ended",
                member: data.member,
                ...(memberSession === undefined ? {} : { session: memberSession }),
                summary: formatWaitSummary(
                  data.reason
                    ? `Member ${data.member} stopped: ${data.reason}`
                    : `Member ${data.member} stopped unexpectedly`,
                  "use swarm.status for member details",
                ),
                at,
              },
            });
          }
        }
      } else if (rec.type === RequestCreated.name) {
        if (db === undefined) continue;
        const parsed = RequestCreated.schema.safeParse(rec.data);
        if (!parsed.success) continue;
        const created = parsed.data;
        const origin = extractRequestOrigin(rec, created, journal);

        let resolved: ResolvedMemberSession | null = null;
        if (origin.sessionRef !== undefined) {
          resolved = resolveSession(origin.sessionRef);
        }
        if (resolved === null && origin.from !== undefined) {
          const addrCandidates = sessionIndex
            ? sessionIndex.expandAddressCandidates(origin.from, journal)
            : origin.from.kind === "session"
              ? [`${origin.from.harness} ${origin.from.id}`, origin.from.id]
              : origin.from.kind === "client"
                ? [origin.from.id]
                : [];
          resolved = resolveCurrentMemberByCandidates(db, addrCandidates);
        }

        if (resolved !== null && isActiveMissionState(resolved.missionState) && resolved.memberState !== "killed") {
          const session = resolved.session ?? origin.sessionRef;
          this.publish({
            mission: resolved.missionId,
            kind: "attention",
            event: {
              kind: "request-opened",
              member: resolved.memberName,
              ...(session === undefined ? {} : { session }),
              summary: formatWaitSummary(
                `${created.input.title} (${created.id})`,
                `use request.get --id ${created.id}`,
              ),
              at,
            },
          });
          continue;
        }

        // Also match explicit swarm.decision requests (`swarm.decision.<decId>` or bound `swarm_decisions.request`)
        let dec = db.client
          .select()
          .from(swarmDecisionsTable)
          .where(eq(swarmDecisionsTable.request, created.id))
          .get();
        if (dec === undefined && created.question.startsWith("swarm.decision.")) {
          const decId = created.question.slice("swarm.decision.".length);
          dec = db.client
            .select()
            .from(swarmDecisionsTable)
            .where(eq(swarmDecisionsTable.id, decId))
            .get();
        }
        if (dec !== undefined && dec.state === "open") {
          const missionRow = db.client
            .select({ state: swarmMissionsTable.state })
            .from(swarmMissionsTable)
            .where(eq(swarmMissionsTable.id, dec.m))
            .get();
          if (missionRow !== undefined && isActiveMissionState(missionRow.state as MissionState)) {
            this.publish({
              mission: dec.m,
              kind: "attention",
              event: {
                kind: "request-opened",
                summary: formatWaitSummary(
                  `${created.input.title} (${created.id})`,
                  `use request.get --id ${created.id}`,
                ),
                at,
              },
            });
          }
        }
      } else if (rec.type === SessionEnded.name) {
        const data = rec.data as { session?: unknown; reason?: unknown } | undefined;
        if (typeof data?.session !== "string") continue;
        const resolved = resolveSession(data.session);
        if (
          resolved !== null &&
          isActiveMissionState(resolved.missionState) &&
          isUnexpectedSessionExitMemberState(resolved.memberState)
        ) {
          const reason = typeof data.reason === "string" && data.reason.trim().length > 0 ? data.reason.trim() : undefined;
          this.publish({
            mission: resolved.missionId,
            kind: "event",
            event: {
              kind: "session-ended",
              member: resolved.memberName,
              session: resolved.session ?? data.session,
              summary: formatWaitSummary(
                reason
                  ? `Member ${resolved.memberName} session ended: ${reason}`
                  : `Member ${resolved.memberName} session ended unexpectedly`,
                "use swarm.status for member details",
              ),
              at,
            },
          });
        }
      } else if (rec.type === SessionTurnEnded.name) {
        const data = rec.data as { session?: unknown; how?: unknown; diagnostic?: unknown } | undefined;
        if (data?.how !== "failed" || typeof data.session !== "string") continue;
        const resolved = resolveSession(data.session);
        if (
          resolved !== null &&
          isActiveMissionState(resolved.missionState) &&
          isUnexpectedSessionExitMemberState(resolved.memberState)
        ) {
          const diag = typeof data.diagnostic === "string" && data.diagnostic.trim().length > 0 ? data.diagnostic.trim() : undefined;
          this.publish({
            mission: resolved.missionId,
            kind: "event",
            event: {
              kind: "session-ended",
              member: resolved.memberName,
              session: resolved.session ?? data.session,
              summary: formatWaitSummary(
                diag
                  ? `Member ${resolved.memberName} turn failed: ${diag}`
                  : `Member ${resolved.memberName} turn failed`,
                "use swarm.status for member details",
              ),
              at,
            },
          });
        }
      } else if (rec.type === SessionTurnSettled.name) {
        const data = rec.data as
          | {
              session?: unknown;
              operation?: unknown;
              result?: { status?: unknown; how?: unknown; diagnostic?: unknown };
            }
          | undefined;
        if (data?.result?.status !== "ended" || data.result.how !== "failed") continue;
        const resolved = resolveSession(
          typeof data.session === "string" ? data.session : undefined,
          typeof data.operation === "string" ? data.operation : undefined,
        );
        if (
          resolved !== null &&
          isActiveMissionState(resolved.missionState) &&
          isUnexpectedSessionExitMemberState(resolved.memberState)
        ) {
          const diag =
            typeof data.result.diagnostic === "string" && data.result.diagnostic.trim().length > 0
              ? data.result.diagnostic.trim()
              : undefined;
          this.publish({
            mission: resolved.missionId,
            kind: "event",
            event: {
              kind: "session-ended",
              member: resolved.memberName,
              session: resolved.session ?? (typeof data.session === "string" ? data.session : undefined),
              summary: formatWaitSummary(
                diag
                  ? `Member ${resolved.memberName} turn failed: ${diag}`
                  : `Member ${resolved.memberName} turn failed`,
                "use swarm.status for member details",
              ),
              at,
            },
          });
        }
      } else if (rec.type === "watch.stuck") {
        if (db === undefined) continue;
        const data = rec.data as { subject?: unknown; kind?: unknown } | undefined;
        if (typeof data?.subject !== "string") continue;
        const stuckKind = typeof data.kind === "string" ? data.kind : "stuck";
        if (data.subject.startsWith("session:")) {
          const sessionRef = data.subject.slice("session:".length);
          const resolved = resolveSession(sessionRef);
          if (
            resolved !== null &&
            isActiveMissionState(resolved.missionState) &&
            resolved.memberState !== "killed"
          ) {
            this.publish({
              mission: resolved.missionId,
              kind: "attention",
              event: {
                kind: "worker-stalled",
                member: resolved.memberName,
                session: resolved.session ?? sessionRef,
                summary: formatWaitSummary(
                  `Member ${resolved.memberName} appears stuck (${stuckKind})`,
                  "use swarm.status for member details",
                ),
                at,
              },
            });
          }
        } else if (data.subject.startsWith("run:")) {
          const runId = data.subject.slice("run:".length);
          const missionRow = db.client
            .select({ id: swarmMissionsTable.id, state: swarmMissionsTable.state })
            .from(swarmMissionsTable)
            .where(eq(swarmMissionsTable.run, runId))
            .get();
          if (missionRow !== undefined && isActiveMissionState(missionRow.state as MissionState)) {
            this.publish({
              mission: missionRow.id,
              kind: "attention",
              event: {
                kind: "worker-stalled",
                summary: formatWaitSummary(
                  `Mission supervisor run appears stuck (${stuckKind})`,
                  "use swarm.status for mission details",
                ),
                at,
              },
            });
          }
        }
      }
    }
  }
}

/**
 * Emit a domain record plus the paired `SwarmChanged` signal inside the active SQLite transaction
 * so database state and journal notifications commit atomically (Section 3.1 & 3.8).
 */
export function emitSwarmRecord<T>(
  tx: SwarmTx,
  type: RecordType<T>,
  data: T,
  change?: {
    mission: string;
    rev: number;
    at: number;
    actorId: string;
    epoch: number;
    commandId?: string;
    sections: string[];
    entityIds: string[];
    actionable: boolean;
  },
): StoredRecord {
  const rec = tx.emit(type, data);
  if (change !== undefined) {
    tx.emit(SwarmChanged, {
      v: 1,
      mission: change.mission,
      rev: change.rev,
      at: change.at,
      actorId: change.actorId,
      ...(change.commandId === undefined ? {} : { commandId: change.commandId }),
      epoch: change.epoch,
      sections: change.sections,
      entityIds: change.entityIds,
      actionable: change.actionable,
    });
  }
  return rec;
}
