import { and, eq } from "drizzle-orm";
import { OWNER } from "@niwa-labs/niwa/core";
import type { Answer, JournalReader, StoredRecord } from "@niwa-labs/niwa/core";
import type { PluginApi, PluginDb } from "@niwa-labs/niwa/plugin";
import { RequestCreated, requestAnswer } from "@niwa-labs/niwa/requests/records";
import { REVERSE_QUESTION, SessionReverseAsked, SessionStarted } from "@niwa-labs/niwa/sessions/records";
import type { z } from "zod";

import type { SwarmActor } from "./acl.ts";
import type { SwarmArtifactRegistry, SwarmTx } from "./artifacts.ts";
import { makePostInTx } from "./board.ts";
import {
  TERMINAL_MISSION_STATES,
  SwarmDeniedError,
  SwarmDomainError,
} from "./contracts.ts";
import type { MemberRole, MemberState, MissionState } from "./contracts.ts";
import {
  swarmMembersTable,
  swarmMissionsTable,
  swarmReverseRequestsTable,
} from "./db.ts";
import { resolveCurrentMemberByCandidates } from "./events.ts";
import type { SwarmSessionIndex } from "./events.ts";

export type ReverseRequestCreatedData = z.output<typeof RequestCreated.schema>;
export type SessionReverseAskedData = z.output<typeof SessionReverseAsked.schema>;

export type ReverseResolutionState = "answered" | "cancelled" | "expired" | "closed";

export interface ReverseWorker {
  readonly missionId: string;
  readonly missionState: MissionState;
  readonly memberId: string;
  readonly memberName: string;
  readonly role: MemberRole;
  readonly memberState: MemberState;
  readonly generation: number;
  readonly session: string | null;
  readonly mark: string | null;
}

const ALERT_BODY_MAX_CHARS = 1200;
const SAFE_AT = "\uFF20";
const SAFE_HASH = "\uFF03";
const SAFE_ELLIPSIS = "\u2026";
const FIELD_CAPS = {
  title: 140,
  detail: 180,
  optionId: 48,
  optionLabel: 40,
} as const;
const ALERT_MAX_OPTIONS = 6;

/** Bound and neutralize untrusted request text so it can never inject mentions or citations. */
export function boundedSafeText(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) return "";
  const raw = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  const clean = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/`/g, "'")
    .replace(/@/g, SAFE_AT)
    .replace(/#(?=[1-9])/g, SAFE_HASH)
    .trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join("");
  return `${chars.slice(0, maxChars - 1).join("")}${SAFE_ELLIPSIS}`;
}

/** Build one concise, bounded alert body mentioning only the coordinator. */
export function buildReverseAlertBody(params: {
  memberName: string;
  requestId: string;
  question: ReverseRequestCreatedData["input"];
}): string {
  const { memberName, requestId, question } = params;
  const lines: string[] = [
    `@coordinator worker reverse request from \`@${memberName}\``,
    `requestId: ${requestId}`,
    `kind: ${question.kind}`,
    `title: ${boundedSafeText(question.title, FIELD_CAPS.title)}`,
  ];
  if (question.kind === "permission") {
    const subject = question.subject;
    if ("kind" in subject) {
      const tool = subject.tool === undefined ? "" : `${subject.tool} `;
      lines.push(`target: ${boundedSafeText(`${tool}${subject.kind}: ${subject.target}`, FIELD_CAPS.detail)}`);
    } else {
      const reason = subject.reason === undefined ? "" : ` (${subject.reason})`;
      lines.push(`target: ${boundedSafeText(`${subject.action} by ${subject.who}${reason}`, FIELD_CAPS.detail)}`);
    }
  } else if (question.detail !== undefined && question.detail.trim().length > 0) {
    lines.push(`detail: ${boundedSafeText(question.detail, FIELD_CAPS.detail)}`);
  }
  const options = "options" in question ? question.options : [];
  if (options.length > 0) {
    const shown = options.slice(0, ALERT_MAX_OPTIONS).map((option) => {
      const id = boundedSafeText(option.id, FIELD_CAPS.optionId);
      const label = boundedSafeText(option.label, FIELD_CAPS.optionLabel);
      return `${id}=${label}`;
    });
    if (options.length > ALERT_MAX_OPTIONS) shown.push(`+${String(options.length - ALERT_MAX_OPTIONS)} more`);
    lines.push(`options: ${shown.join(", ")}`);
  }
  const body = lines.join("\n");
  const chars = Array.from(body);
  if (chars.length <= ALERT_BODY_MAX_CHARS) return body;
  return `${chars.slice(0, ALERT_BODY_MAX_CHARS - 1).join("")}${SAFE_ELLIPSIS}`;
}

function fallbackSessionCandidates(sessionRef: string, journal: JournalReader | undefined): string[] {
  const out = new Set<string>([sessionRef]);
  if (journal === undefined) return [...out];
  for (const row of journal.find({ type: SessionStarted.name, field: "session", equals: sessionRef })) {
    const parsed = SessionStarted.schema.safeParse(row.data);
    if (parsed.success) out.add(parsed.data.id);
  }
  const byId = journal.find({ type: SessionStarted.name, field: "id", equals: sessionRef }).at(-1);
  if (byId !== undefined) {
    const parsed = SessionStarted.schema.safeParse(byId.data);
    if (parsed.success) out.add(parsed.data.session);
  }
  return [...out];
}

/** Resolve the active member generation owning the SessionReverseAsked session ref. */
export function resolveReverseWorker(params: {
  db: Pick<PluginDb, "client">;
  journal: JournalReader | undefined;
  sessionIndex?: SwarmSessionIndex;
  asked: SessionReverseAskedData;
}): ReverseWorker | null {
  const { db, journal, sessionIndex, asked } = params;
  const sessionRef = String(asked.session);
  const candidates =
    sessionIndex !== undefined
      ? sessionIndex.expandCandidates(sessionRef, journal)
      : fallbackSessionCandidates(sessionRef, journal);
  const resolved = resolveCurrentMemberByCandidates(db, candidates);
  if (resolved === null) return null;
  const member = db.client
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, resolved.missionId), eq(swarmMembersTable.id, resolved.memberId)))
    .get();
  if (member === undefined || member.gen !== resolved.generation) return null;
  return {
    missionId: resolved.missionId,
    missionState: resolved.missionState,
    memberId: resolved.memberId,
    memberName: resolved.memberName,
    role: member.role as MemberRole,
    memberState: member.state as MemberState,
    generation: resolved.generation,
    session: resolved.session,
    mark: resolved.mark,
  };
}

export function isActiveReverseWorkerState(state: MemberState): boolean {
  return state !== "killed" && state !== "retiring" && state !== "stopped";
}

function isActiveReverseMissionState(state: MissionState): boolean {
  return !TERMINAL_MISSION_STATES.has(state) && state !== "closing";
}

function resolveReverseCause(
  rec: StoredRecord,
  journal: JournalReader | undefined,
): { askedRec: StoredRecord; asked: SessionReverseAskedData } | null {
  if (rec.cause === null || journal === undefined) return null;
  const cause = journal.get(rec.cause);
  if (cause === undefined || cause.type !== SessionReverseAsked.name) return null;
  const parsed = SessionReverseAsked.schema.safeParse(cause.data);
  if (!parsed.success) return null;
  return { askedRec: cause, asked: parsed.data };
}

/** Idempotently alert and wake the coordinator for one active worker reverse request. */
export function recordReverseAlertInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  journal: JournalReader | undefined;
  sessionIndex?: SwarmSessionIndex;
  rec: StoredRecord;
  at: number;
}): { seq: number; member: string } | null {
  const { tx, artifacts, journal, sessionIndex, rec, at } = params;
  const parsed = RequestCreated.schema.safeParse(rec.data);
  if (!parsed.success) return null;
  const created = parsed.data;
  if (created.question !== REVERSE_QUESTION) return null;

  const cause = resolveReverseCause(rec, journal);
  if (cause === null) return null;
  const worker = resolveReverseWorker({ db: tx, journal, sessionIndex, asked: cause.asked });
  if (worker === null) return null;
  if (worker.missionState !== "running") return null;
  if (worker.role === "coordinator") return null;
  if (!isActiveReverseWorkerState(worker.memberState)) return null;

  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, worker.missionId))
    .get();
  if (mission === undefined || mission.state !== "running") return null;

  const existing = tx
    .select({ request: swarmReverseRequestsTable.request })
    .from(swarmReverseRequestsTable)
    .where(eq(swarmReverseRequestsTable.request, created.id))
    .get();
  if (existing !== undefined) return null;

  const coordinator = tx
    .select({ id: swarmMembersTable.id })
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, worker.missionId), eq(swarmMembersTable.name, "coordinator")))
    .get();
  if (coordinator === undefined) return null;

  const body = buildReverseAlertBody({
    memberName: worker.memberName,
    requestId: created.id,
    question: created.input,
  });
  const post = makePostInTx({
    tx,
    artifacts,
    missionId: worker.missionId,
    actor: { kind: "internal", principalId: "handler:swarm/reverse", badge: "system" },
    key: `reverse:${created.id}`,
    channel: "main",
    body,
    kind: "alert",
    now: at,
    bypassMemberCheck: true,
  });
  tx.insert(swarmReverseRequestsTable)
    .values({
      request: created.id,
      m: worker.missionId,
      member: worker.memberName,
      session: worker.session ?? String(cause.asked.session),
      reverseId: cause.asked.id,
      kind: created.input.kind,
      title: boundedSafeText(created.input.title, 200),
      state: "open",
      alertSeq: post.seq,
      created: at,
      resolved: null,
      resolution: null,
    })
    .run();
  return { seq: post.seq, member: worker.memberName };
}

/** Mark one tracked reverse request resolved; the first terminal resolution stands. */
export function markReverseRequestResolvedInTx(
  tx: SwarmTx,
  requestId: string,
  state: ReverseResolutionState,
  at: number,
  resolution?: string,
): void {
  const existing = tx
    .select({ state: swarmReverseRequestsTable.state })
    .from(swarmReverseRequestsTable)
    .where(eq(swarmReverseRequestsTable.request, requestId))
    .get();
  if (existing === undefined || existing.state !== "open") return;
  tx.update(swarmReverseRequestsTable)
    .set({ state, resolved: at, resolution: resolution ?? state })
    .where(and(eq(swarmReverseRequestsTable.request, requestId), eq(swarmReverseRequestsTable.state, "open")))
    .run();
}

function requireActiveCoordinator(params: {
  db: PluginDb;
  actor: SwarmActor;
  missionId: string;
}): void {
  const { db, actor, missionId } = params;
  if (actor.kind === "owner") return;
  if (actor.kind !== "member" || actor.role !== "coordinator") {
    throw new SwarmDeniedError("coordinator-only", "Access denied");
  }
  if (actor.mission !== missionId) {
    throw new SwarmDeniedError("cross-mission-denied", "Access denied");
  }
  const member = db.client
    .select({ role: swarmMembersTable.role, state: swarmMembersTable.state, gen: swarmMembersTable.gen })
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, actor.memberId)))
    .get();
  if (member === undefined || member.gen !== actor.generation || member.role !== "coordinator") {
    throw new SwarmDeniedError("coordinator-inactive", "Access denied");
  }
  if (!isActiveReverseWorkerState(member.state as MemberState)) {
    throw new SwarmDeniedError("coordinator-inactive", "Access denied");
  }
}

/** Coordinator/owner-only answer of one active worker session.reverse request. */
export async function answerReverseRequest(params: {
  api: PluginApi;
  db: PluginDb;
  actor: SwarmActor;
  missionId: string;
  requestId: string;
  answer: Answer;
  sessionIndex?: SwarmSessionIndex;
  now: number;
}): Promise<{ mission: string; requestId: string; accepted: boolean; reason?: "cancelled" | "expired" }> {
  const { api, db, actor, missionId, requestId, answer, sessionIndex, now } = params;
  if (missionId.length === 0) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "mission-required",
      message: "swarm.reverse.answer requires an explicit mission id",
    });
  }
  requireActiveCoordinator({ db, actor, missionId });
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");
  if (!isActiveReverseMissionState(mission.state as MissionState)) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "mission-closed",
      message: "Closed missions are read-only",
    });
  }

  const journal = api.journal?.();
  if (journal === undefined) {
    throw new SwarmDomainError({
      status: "unavailable",
      code: "journal-unavailable",
      message: "Swarm journal is unavailable",
    });
  }
  const createdRec = journal
    .find({ type: RequestCreated.name, field: "id", equals: requestId })
    .at(-1);
  if (createdRec === undefined) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "reverse-request-not-found",
      message: `Request "${requestId}" was not found`,
    });
  }
  const createdParsed = RequestCreated.schema.safeParse(createdRec.data);
  if (!createdParsed.success) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "reverse-request-invalid",
      message: "Request data is invalid",
    });
  }
  const created = createdParsed.data;
  if (created.question !== REVERSE_QUESTION) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "not-reverse-request",
      message: `Request "${requestId}" is not a session.reverse request`,
    });
  }
  if (created.answerPolicy === "owner-only") {
    throw new SwarmDeniedError("owner-only-request", "Only the owner may answer this request");
  }

  const cause = resolveReverseCause(createdRec, journal);
  if (cause === null) {
    throw new SwarmDeniedError("reverse-cause-missing", "Access denied");
  }
  const worker = resolveReverseWorker({ db, journal, sessionIndex, asked: cause.asked });
  if (worker === null) {
    throw new SwarmDeniedError("reverse-member-missing", "Access denied");
  }
  if (worker.missionId !== missionId) {
    throw new SwarmDeniedError("reverse-mission-mismatch", "Access denied");
  }
  if (worker.role === "coordinator") {
    throw new SwarmDeniedError("reverse-member-not-worker", "Access denied");
  }
  if (!isActiveReverseMissionState(worker.missionState) || !isActiveReverseWorkerState(worker.memberState)) {
    throw new SwarmDeniedError("reverse-member-inactive", "Access denied");
  }

  const result = await api.call(
    requestAnswer,
    { id: requestId as never, answer },
    { as: OWNER },
  );
  const at = now;
  db.transaction((tx) => {
    if (result.accepted) {
      const existing = tx
        .select({ state: swarmReverseRequestsTable.state })
        .from(swarmReverseRequestsTable)
        .where(eq(swarmReverseRequestsTable.request, requestId))
        .get();
      if (existing !== undefined) {
        markReverseRequestResolvedInTx(tx, requestId, "answered", at, "coordinator");
      } else {
        tx.insert(swarmReverseRequestsTable)
          .values({
            request: requestId,
            m: worker.missionId,
            member: worker.memberName,
            session: worker.session ?? String(cause.asked.session),
            reverseId: cause.asked.id,
            kind: created.input.kind,
            title: boundedSafeText(created.input.title, 200),
            state: "answered",
            alertSeq: null,
            created: at,
            resolved: at,
            resolution: "coordinator",
          })
          .run();
      }
    } else if (result.reason === "cancelled" || result.reason === "expired") {
      markReverseRequestResolvedInTx(tx, requestId, result.reason, at, "coordinator");
    }
  });

  return {
    mission: missionId,
    requestId,
    accepted: result.accepted,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
  };
}
