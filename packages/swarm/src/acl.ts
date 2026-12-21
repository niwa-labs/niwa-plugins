import { and, eq, or } from "drizzle-orm";
import { runIdOfPrincipal } from "@niwa-labs/niwa/core";
import type { Caller } from "@niwa-labs/niwa/core";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import { SwarmDeniedError } from "./contracts.ts";
import type { MemberRole } from "./contracts.ts";
import {
  swarmExternalGrantsTable,
  swarmGenerationsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmRunsTable,
} from "./db.ts";

export type SwarmActor =
  | {
      readonly kind: "owner";
      readonly principalId: string;
      readonly badge: string;
    }
  | {
      readonly kind: "member";
      readonly principalId: string;
      readonly badge: string;
      readonly mission: string;
      readonly memberId: string;
      readonly memberName: string;
      readonly role: MemberRole;
      readonly generation: number;
      readonly parent: string | null;
      readonly workspaceId: string;
      readonly session: string | null;
    }
  | {
      readonly kind: "supervisor";
      readonly principalId: string;
      readonly badge: string;
      readonly mission: string;
      readonly runId: string;
      readonly epoch: number;
    }
  | {
      readonly kind: "internal";
      readonly principalId: string;
      readonly badge: string;
    }
  | {
      readonly kind: "external";
      readonly principalId: string;
      readonly badge: string;
    };

export type SwarmVerb =
  | "presets"
  | "preflight"
  | "launch"
  | "list"
  | "snapshot"
  | "changes"
  | "command.get"
  | "pause"
  | "resume"
  | "cancel"
  | "cleanup"
  | "title"
  | "models"
  | "status"
  | "add"
  | "model"
  | "kill"
  | "channel"
  | "post"
  | "read"
  | "wait"
  | "plan.get"
  | "plan.patch"
  | "work.report"
  | "build"
  | "decision"
  | "reverse.answer"
  | "edit"
  | "capture"
  | "finish"
  | "steer"
  | "interrupt"
  | "land"
  | "thread"
  | "activity"
  | "reel"
  | "evidence"
  | "metrics"
  | "artifact.import"
  | "artifact.read"
  | "bind"
  | "bind-session"
  | "provision-session"
  | "land-exec"
  | "drain"
  | "ack"
  | "checkpoint"
  | "tick";

const INTERNAL_VERBS = new Set<SwarmVerb>([
  "bind",
  "bind-session",
  "provision-session",
  "land-exec",
  "drain",
  "ack",
  "checkpoint",
  "tick",
]);

const EXTERNAL_ALLOWED_VERBS = new Set<SwarmVerb>([
  "list",
  "status",
  "snapshot",
  "changes",
  "read",
  "wait",
  "post",
  "add",
  "kill",
  "model",
  "pause",
  "resume",
  "cancel",
  "command.get",
  "launch",
  "models",
  "plan.get",
  "thread",
  "activity",
  "reel",
  "evidence",
  "metrics",
  "artifact.read",
]);

/**
 * Resolve authenticated caller into a verified SwarmActor.
 * Enforces Section 3.2:
 * - Session principals bound to a Swarm generation NEVER fall through to external mode.
 * - Stale, killed, or replaced generations are denied immediately.
 * - Cross-mission identity mismatch returns a uniform denial without leaking mission existence.
 */
export function resolveSwarmActor(
  db: PluginDb,
  caller: Caller,
  opts?: { mission?: string; allowSupervisorUnboundRun?: boolean },
): SwarmActor {
  if (caller.kind === "host") {
    return { kind: "owner", principalId: "owner", badge: "owner" };
  }
  if (caller.kind === "handler") {
    if (caller.handler.startsWith("swarm/")) {
      return { kind: "internal", principalId: `handler:${caller.handler}`, badge: "system" };
    }
    throw new SwarmDeniedError("handler-denied", "Access denied");
  }

  const principal = caller.principal;
  if (principal === undefined) {
    const id = `client:${String(caller.id)}`;
    return { kind: "external", principalId: id, badge: `external:${id}` };
  }

  if (principal.kind === "owner") {
    const id = String(principal.id || "owner");
    return { kind: "owner", principalId: id, badge: "owner" };
  }

  if (principal.kind === "session") {
    const sessionOrMark = String(principal.id);
    const genRow = db.client
      .select()
      .from(swarmGenerationsTable)
      .where(
        or(
          eq(swarmGenerationsTable.mark, sessionOrMark),
          eq(swarmGenerationsTable.session, sessionOrMark),
        ),
      )
      .get();

    if (genRow !== undefined) {
      const member = db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, genRow.m), eq(swarmMembersTable.id, genRow.member)))
        .get();
      if (
        member === undefined ||
        genRow.isCurrent !== 1 ||
        member.gen !== genRow.gen ||
        genRow.status === "ended" ||
        member.state === "killed" ||
        member.state === "retiring"
      ) {
        throw new SwarmDeniedError("stale-generation", "Access denied");
      }
      if (opts?.mission !== undefined && opts.mission !== genRow.m) {
        throw new SwarmDeniedError("mission-mismatch", "Access denied");
      }
      return {
        kind: "member",
        principalId: `session:${sessionOrMark}`,
        badge: member.name,
        mission: genRow.m,
        memberId: member.id,
        memberName: member.name,
        role: member.role as MemberRole,
        generation: genRow.gen,
        parent: member.parent,
        workspaceId: member.workspace,
        session: genRow.session,
      };
    }

    const id = `session:${sessionOrMark}`;
    return { kind: "external", principalId: id, badge: `external:${id}` };
  }

  if (principal.kind === "run") {
    const runId = runIdOfPrincipal(String(principal.id));
    if (opts?.mission !== undefined) {
      const mission = db.client
        .select()
        .from(swarmMissionsTable)
        .where(eq(swarmMissionsTable.id, opts.mission))
        .get();
      if (mission !== undefined) {
        if (mission.run === runId) {
          return {
            kind: "supervisor",
            principalId: `run:${runId}`,
            badge: "supervisor",
            mission: mission.id,
            runId,
            epoch: mission.epoch,
          };
        }
        const runRow = db.client
          .select()
          .from(swarmRunsTable)
          .where(and(eq(swarmRunsTable.m, mission.id), eq(swarmRunsTable.run, runId)))
          .get();
        if (runRow?.state === "active" && runRow.epoch === mission.epoch) {
          return {
            kind: "supervisor",
            principalId: `run:${runId}`,
            badge: "supervisor",
            mission: mission.id,
            runId,
            epoch: runRow.epoch,
          };
        }
        if (opts.allowSupervisorUnboundRun) {
          return {
            kind: "supervisor",
            principalId: `run:${runId}`,
            badge: "supervisor",
            mission: mission.id,
            runId,
            epoch: mission.epoch,
          };
        }
      }
    }
    const id = `run:${runId}`;
    return { kind: "external", principalId: id, badge: `external:${id}` };
  }

  const id = `${principal.kind}:${String(principal.id)}`;
  return { kind: "external", principalId: id, badge: `external:${id}` };
}

/** Check Section 3.8 & 3.9 role + external grant matrix for a mission-scoped verb. */
export function authorizeVerb(
  db: PluginDb,
  actor: SwarmActor,
  verb: SwarmVerb,
  opts: { mission?: string; channel?: string; now: number },
): string {
  // Internal supervisor verbs
  if (INTERNAL_VERBS.has(verb)) {
    if (actor.kind === "supervisor" || actor.kind === "internal") {
      if (opts.mission !== undefined && actor.kind === "supervisor" && actor.mission !== opts.mission) {
        throw new SwarmDeniedError("supervisor-mission-mismatch", "Access denied");
      }
      return opts.mission ?? (actor.kind === "supervisor" ? actor.mission : "");
    }
    // Host owner may invoke internal actions only in test harnesses or direct host bootstrap
    if (actor.kind === "owner" && actor.principalId === "owner") {
      return opts.mission ?? "";
    }
    throw new SwarmDeniedError("internal-only", "Access denied");
  }

  // Supervisor has ONLY internal actions (plus mission-scoped handoff artifact reads)
  if (actor.kind === "supervisor") {
    if (verb === "artifact.read") {
      if (opts.mission !== undefined && opts.mission !== actor.mission) {
        throw new SwarmDeniedError("supervisor-mission-mismatch", "Access denied");
      }
      return actor.mission;
    }
    throw new SwarmDeniedError("supervisor-denied", "Access denied");
  }

  // Owner
  if (actor.kind === "owner") {
    if (verb === "edit") {
      // Section 3.8 table: edit is `-` for O, `if assigned` for C, `assigned` for W.
      throw new SwarmDeniedError("owner-edit-denied", "Access denied");
    }
    if (opts.mission !== undefined) {
      ensureMissionExists(db, opts.mission);
      return opts.mission;
    }
    return "";
  }

  // Internal plugin handler
  if (actor.kind === "internal") {
    return opts.mission ?? "";
  }

  // Bound member (C / W / M)
  if (actor.kind === "member") {
    if (opts.mission !== undefined && opts.mission !== actor.mission) {
      throw new SwarmDeniedError("cross-mission-denied", "Access denied");
    }
    const allowed = isMemberRoleAllowed(actor.role, verb);
    if (!allowed) {
      throw new SwarmDeniedError("role-denied", "Access denied");
    }
    return actor.mission;
  }

  // External delegated principal (Section 3.9)
  if (!EXTERNAL_ALLOWED_VERBS.has(verb)) {
    throw new SwarmDeniedError("external-verb-denied", "Access denied");
  }
  if (verb === "list") {
    return "";
  }
  if (verb === "launch") {
    // Launch requires an explicit global external launch grant (`m = '*'`) or project-scoped grant.
    const grant = findExternalGrant(db, actor.principalId, "*", "launch", "*", opts.now);
    if (grant === undefined) {
      throw new SwarmDeniedError("external-launch-denied", "Access denied");
    }
    return "";
  }
  if (opts.mission === undefined) {
    throw new SwarmDeniedError("mission-required", "Access denied");
  }
  ensureMissionExists(db, opts.mission);
  const channel = opts.channel ?? "*";
  const grant = findExternalGrant(db, actor.principalId, opts.mission, verb, channel, opts.now);
  if (grant === undefined) {
    throw new SwarmDeniedError("external-grant-missing", "Access denied");
  }
  return opts.mission;
}

export function isMemberRoleAllowed(role: MemberRole, verb: SwarmVerb): boolean {
  switch (verb) {
    case "presets":
    case "preflight":
    case "launch":
    case "list":
    case "snapshot":
    case "changes":
    case "pause":
    case "resume":
    case "cancel":
    case "cleanup":
    case "steer":
    case "interrupt":
    case "land":
    case "artifact.import":
      return false;
    case "title":
    case "plan.patch":
    case "finish":
      return role === "coordinator";
    case "reverse.answer":
      return role === "coordinator";
    case "add":
    case "model":
    case "kill":
    case "work.report":
    case "build":
    case "decision":
    case "edit":
    case "capture":
      return role === "coordinator" || role === "worker" || role === "verifier";
    case "command.get":
    case "models":
    case "status":
    case "channel":
    case "post":
    case "read":
    case "wait":
    case "plan.get":
    case "thread":
    case "activity":
    case "reel":
    case "evidence":
    case "metrics":
    case "artifact.read":
      return true;
    default:
      return false;
  }
}

export function findExternalGrant(
  db: PluginDb,
  principal: string,
  mission: string,
  verb: string,
  channel: string,
  now: number,
) {
  const rows = db.client
    .select()
    .from(swarmExternalGrantsTable)
    .where(
      and(
        eq(swarmExternalGrantsTable.principal, principal),
        eq(swarmExternalGrantsTable.m, mission),
        or(eq(swarmExternalGrantsTable.verb, verb), eq(swarmExternalGrantsTable.verb, "*")),
      ),
    )
    .all();

  for (const row of rows) {
    if (row.expires !== null && row.expires <= now) continue;
    // Wildcard verb "*" NEVER silently authorizes destructive verbs (Section 3.9: destructive actions need individually granted verbs)
    if (row.verb === "*" && (verb === "kill" || verb === "cancel" || verb === "pause" || verb === "resume" || verb === "model" || verb === "add")) {
      continue;
    }
    if (row.channel === "*" || row.channel === channel) {
      return row;
    }
  }
  return undefined;
}

export function ensureMissionExists(db: PluginDb, missionId: string) {
  const row = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (row === undefined) {
    throw new SwarmDeniedError("mission-not-found", "Access denied");
  }
  return row;
}

/** Check which channels an external principal can read for a mission. Returns null for "all channels". */
export function allowedExternalChannels(
  db: PluginDb,
  principal: string,
  mission: string,
  verb: "read" | "wait" | "post",
  now: number,
): Set<string> | "*" {
  const rows = db.client
    .select()
    .from(swarmExternalGrantsTable)
    .where(
      and(
        eq(swarmExternalGrantsTable.principal, principal),
        eq(swarmExternalGrantsTable.m, mission),
        or(eq(swarmExternalGrantsTable.verb, verb), eq(swarmExternalGrantsTable.verb, "*")),
      ),
    )
    .all();
  const channels = new Set<string>();
  for (const row of rows) {
    if (row.expires !== null && row.expires <= now) continue;
    if (row.channel === "*") return "*";
    channels.add(row.channel);
  }
  return channels;
}

/** Reviewer identity as proven by the authenticated caller, never by a payload field. */
export interface AuthenticatedReviewer {
  readonly name: string;
  /** Verified generation of the reviewing member; null for non-member principals (owner/host). */
  readonly generation: number | null;
}

/**
 * Derive the reviewer strictly from the authenticated actor. A `reviewer` field in a worker's
 * payload is never an identity: if a member supplies one that differs from who they are, the call
 * is denied; for every other caller the field is ignored.
 */
export function authenticatedReviewer(
  actor: SwarmActor,
  suppliedReviewer?: string,
): AuthenticatedReviewer {
  switch (actor.kind) {
    case "member": {
      if (suppliedReviewer !== undefined && suppliedReviewer !== actor.memberName) {
        throw new SwarmDeniedError(
          "reviewer-identity-mismatch",
          `Reviewer is derived from the authenticated caller; "${suppliedReviewer}" does not match "${actor.memberName}"`,
        );
      }
      return { name: actor.memberName, generation: actor.generation };
    }
    case "owner":
    case "internal":
    case "external":
      return { name: actor.badge, generation: null };
    case "supervisor":
      throw new SwarmDeniedError("reviewer-not-authenticated", "The supervisor cannot act as a reviewer");
  }
}
