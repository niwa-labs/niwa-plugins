import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { actionRef } from "@niwa-labs/niwa/core";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import type { SwarmArtifactRegistry, SwarmTx } from "./artifacts.ts";
import { makePostInTx } from "./board.ts";
import {
  MONITOR_ALERT_SPACING_MS,
  MONITOR_DORMANCY_MS,
  MONITOR_MAX_ALERTS,
  MONITOR_TICK_MS,
} from "./contracts.ts";
import type { AttentionItem, AttentionPriority, MissionState } from "./contracts.ts";
import {
  swarmAssignmentsTable,
  swarmDecisionsTable,
  swarmEdgesTable,
  swarmGenerationsTable,
  swarmInboxTable,
  swarmIncidentsTable,
  swarmJobsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPlansTable,
  swarmPostsTable,
  swarmSegmentsTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { isMemberStoppedByUser } from "./forensics.ts";
import { SwarmIncidentChanged } from "./records.ts";

export type IncidentKind =
  | "unaddressed-result"
  | "unread-coordinator"
  | "unanswered-mention"
  | "circular-wait"
  | "whole-swarm-idle";

const MONITOR_DETECTOR_KINDS = new Set<string>([
  "unaddressed-result",
  "unread-coordinator",
  "unanswered-mention",
  "circular-wait",
  "whole-swarm-idle",
]);

export interface StallTriageOptions {
  /** Enable optional triage.analyze enrichment when @niwa-labs/niwa-triage is installed. Default true. */
  readonly enabled?: boolean;
  /** Requested triage.analyze execution mode. Default "auto". */
  readonly mode?: "auto" | "deterministic" | "agent";
  /** Optional max read-only tool calls forwarded to triage.analyze. */
  readonly maxToolCalls?: number;
  /** Bounded timeout in ms waiting for triage.analyze before degrading silently. Default 15000. */
  readonly timeoutMs?: number;
}

export interface ResolvedStallTriageConfig {
  readonly enabled: boolean;
  readonly mode: "auto" | "deterministic" | "agent";
  readonly maxToolCalls?: number;
  readonly timeoutMs: number;
}

export const DEFAULT_STALL_TRIAGE_TIMEOUT_MS = 15_000;

export function resolveStallTriageConfig(
  opt: boolean | StallTriageOptions | undefined,
): ResolvedStallTriageConfig {
  if (opt === false) {
    return { enabled: false, mode: "auto", timeoutMs: DEFAULT_STALL_TRIAGE_TIMEOUT_MS };
  }
  if (opt === true || opt === undefined) {
    return { enabled: true, mode: "auto", timeoutMs: DEFAULT_STALL_TRIAGE_TIMEOUT_MS };
  }
  return {
    enabled: opt.enabled !== false,
    mode: opt.mode ?? "auto",
    ...(opt.maxToolCalls !== undefined ? { maxToolCalls: opt.maxToolCalls } : {}),
    timeoutMs:
      typeof opt.timeoutMs === "number" && opt.timeoutMs > 0
        ? Math.min(opt.timeoutMs, 600_000)
        : DEFAULT_STALL_TRIAGE_TIMEOUT_MS,
  };
}

/**
 * Local action reference for optional `@niwa-labs/niwa-triage` integration.
 * Keeps `@niwa-labs/niwa-swarm` completely independent with zero hard dependency on `niwa-triage`.
 */
export const optionalTriageAnalyzeRef = actionRef("triage.analyze", {
  description: "Optional bridge to host triage.analyze when @niwa-labs/niwa-triage is installed.",
  input: z.object({
    subject: z.string().min(1),
    mode: z.enum(["auto", "deterministic", "agent"]).optional(),
    trigger: z.enum(["watch.stuck", "workflow.run.paused", "manual"]).optional(),
    maxToolCalls: z.number().int().min(1).max(12).optional(),
    timeoutMs: z.number().int().min(1).max(600_000).optional(),
    reason: z.string().optional(),
    includeReport: z.boolean().optional(),
  }),
  output: z.object({
    id: z.string().min(1),
    subject: z.string().min(1),
    tier: z.enum(["deterministic", "agent"]),
    at: z.number().int().nonnegative(),
    verdict: z.object({
      category: z.string().min(1),
      confidence: z.string().min(1),
      summary: z.string().min(1),
      recommendedAction: z.string().optional(),
      evidence: z.array(z.string()).optional(),
      suggestedFix: z.string().optional(),
    }),
  }),
});

export interface StallTriageVerdictResult {
  readonly id: string;
  readonly subject: string;
  readonly tier: "deterministic" | "agent";
  readonly verdict: {
    readonly category: string;
    readonly confidence: string;
    readonly summary: string;
    readonly recommendedAction?: string;
    readonly suggestedFix?: string;
  };
}

export interface StallTriageCandidate {
  readonly incidentKey: string;
  readonly kind: IncidentKind;
  readonly alertCount: number;
  readonly escalating: boolean;
  readonly subject: string;
  readonly reason: string;
  readonly stalledMember?: string;
  readonly stalledSession?: string;
}

export interface StallTriageContextMember {
  readonly name: string;
  readonly role: string;
  readonly state: string;
  readonly harness: string;
  readonly model: string;
  readonly session: string | null;
  readonly lastPostAt: number | null;
  readonly lastActive: number;
}

export interface StallTriageContextPost {
  readonly seq: number;
  readonly author: string;
  readonly preview: string;
  readonly created: number;
}

export interface StallTriageContextNode {
  readonly id: string;
  readonly state: string;
  readonly owner: string | null;
}

export interface StallTriageContextInput {
  readonly missionId: string;
  readonly kind: IncidentKind;
  readonly refs: readonly string[];
  readonly now: number;
  readonly missionRun?: string | null;
  readonly stalledMember?: StallTriageContextMember | null;
  readonly referencedPosts?: readonly StallTriageContextPost[];
  readonly openRequiredNodes?: readonly StallTriageContextNode[];
  readonly idleMembers?: readonly { readonly name: string; readonly state: string }[];
}

export interface StallTriageContext {
  readonly subject: string | null;
  readonly reason: string;
}

function formatAgeMs(deltaMs: number): string {
  const clamped = Math.max(0, deltaMs);
  const secs = Math.floor(clamped / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  return `${hours}h${mins % 60}m`;
}

function clampText(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, Math.max(0, max - 3))}...`;
}

/**
 * Assemble a concise, bounded context note and preferred triage subject for `triage.analyze`.
 * Prefers the silent/stalled member's current Niwa session id (`s-...`), falling back to the
 * mission supervisor run id (`run-...`) when no single member is identified.
 */
export function buildStallTriageContext(input: StallTriageContextInput): StallTriageContext {
  const session = input.stalledMember?.session?.trim() || "";
  const run = input.missionRun?.trim() || "";
  const subject = session.length > 0 ? session : run.length > 0 ? run : null;

  const lines: string[] = [`Swarm stall mission=${input.missionId} kind=${input.kind}`];
  if (input.stalledMember) {
    const m = input.stalledMember;
    const sincePost = m.lastPostAt === null ? "never" : formatAgeMs(input.now - m.lastPostAt);
    const sinceActive = formatAgeMs(input.now - m.lastActive);
    lines.push(
      `member=@${m.name} role=${m.role} state=${m.state} harness=${m.harness} model=${m.model} session=${m.session ?? "none"} sinceLastPost=${sincePost} sinceLastActive=${sinceActive}`,
    );
  }
  if (input.idleMembers && input.idleMembers.length > 0) {
    const listed = input.idleMembers
      .slice(0, 10)
      .map((m) => `@${m.name}(${m.state})`)
      .join(", ");
    const extra = input.idleMembers.length > 10 ? ` +${input.idleMembers.length - 10}` : "";
    lines.push(`idle=${listed}${extra}`);
  }
  if (input.referencedPosts && input.referencedPosts.length > 0) {
    const refs = input.referencedPosts
      .slice(0, 6)
      .map((p) => `#${p.seq} (@${p.author}, ${formatAgeMs(input.now - p.created)} ago: "${clampText(p.preview, 80)}")`)
      .join("; ");
    lines.push(`posts=${refs}`);
  } else if (input.refs.length > 0) {
    lines.push(`refs=${input.refs.slice(0, 8).join(", ")}`);
  }
  if (input.openRequiredNodes && input.openRequiredNodes.length > 0) {
    const nodes = input.openRequiredNodes
      .slice(0, 8)
      .map((n) => `${n.id}(${n.state}${n.owner ? `,owner=@${n.owner}` : ""})`)
      .join(", ");
    const extra = input.openRequiredNodes.length > 8 ? ` +${input.openRequiredNodes.length - 8}` : "";
    lines.push(`openRequiredNodes=${nodes}${extra}`);
  }

  const raw = lines.join("\n");
  return {
    subject,
    reason: raw.length <= 1400 ? raw : `${raw.slice(0, 1397)}...`,
  };
}

/** Format a concise `@coordinator [stall-triage]` follow-up board post from a triage verdict. */
export function formatStallTriageNote(
  candidate: Pick<StallTriageCandidate, "kind" | "stalledMember">,
  result: StallTriageVerdictResult,
): string {
  const memberPart = candidate.stalledMember ? ` member=@${candidate.stalledMember}` : "";
  const action = result.verdict.recommendedAction ?? "inspect-manually";
  const summary = clampText(result.verdict.summary, 400);
  const fix = result.verdict.suggestedFix ? clampText(result.verdict.suggestedFix, 240) : undefined;
  const parts = [
    `@coordinator [stall-triage] ${candidate.kind}${memberPart}`,
    `triageId=${result.id}`,
    `category=${result.verdict.category}`,
    `recommendedAction=${action}`,
  ];
  return `${parts.join(" ")} — ${summary}${fix ? ` Suggested fix: ${fix}` : ""}`;
}

export interface WaitEdge {
  readonly from: string;
  readonly to: string;
}

/**
 * Pure Tarjan strongly-connected-component detector for circular waits (including self-loops!),
 * filtering out components that have any runnable external exit (Section 3.6).
 */
export function findCircularWaits(
  edges: readonly WaitEdge[],
  runnableOrExternalExits: ReadonlySet<string>,
): string[][] {
  const nodes = new Set<string>();
  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    nodes.add(e.from);
    nodes.add(e.to);
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    adj.get(e.from)!.add(e.to);
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongconnect = (v: string) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      comp.sort();
      sccs.push(comp);
    }
  };

  for (const v of [...nodes].sort()) {
    if (!indices.has(v)) strongconnect(v);
  }

  const cycles: string[][] = [];
  for (const comp of sccs) {
    const isCycle =
      comp.length > 1 || (comp.length === 1 && (adj.get(comp[0]!)?.has(comp[0]!) ?? false));
    if (!isCycle) continue;

    // Exclude components that have a runnable external exit (working member, timer, open human decision)
    const compSet = new Set(comp);
    let hasEscape = false;
    for (const member of comp) {
      if (runnableOrExternalExits.has(member)) {
        hasEscape = true;
        break;
      }
      for (const target of adj.get(member) ?? []) {
        if (!compSet.has(target) && runnableOrExternalExits.has(target)) {
          hasEscape = true;
          break;
        }
      }
      if (hasEscape) break;
    }
    if (!hasEscape) {
      cycles.push(comp);
    }
  }
  return cycles;
}

export interface MonitorTickResult {
  readonly rev: number;
  readonly incidentsOpened: number;
  readonly incidentsEscalated: number;
  readonly incidentsResolved: number;
  readonly dormant: boolean;
  readonly nextDue: number | null;
  readonly triageCandidates: readonly StallTriageCandidate[];
}

/**
 * Deterministic 5-class stall monitor tick (ZERO LLM calls!):
 * 1. Unaddressed result (result/checkpoint/done with no recipient or ack after 1 tick)
 * 2. Unread coordinator work (coordinator waiting with actionable unread inbox)
 * 3. Unanswered mention (non-exempt recipient has no post/node/segment progress after 1 tick -> re-ping once, escalate next)
 * 4. Circular wait (Tarjan SCC on explicit waitingOn + unresolved work deps, no runnable exit)
 * 5. Whole-swarm idle (every live non-killed member is waiting/stopped, no active build/decision, required nodes unaccepted >= 1 tick)
 *
 * Suppressed during: paused/terminal mission, generic operation-wait, active provider work, builds, open human decisions.
 * Enforces max 3 alerts per unresolved incident spaced >= 10 minutes, and avoids premature dormancy while required nodes remain unaccepted.
 */
export function runDeterministicMonitorTickInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  now: number;
  actorId?: string;
}): MonitorTickResult {
  const { tx, artifacts, missionId, now } = params;
  const actorId = params.actorId ?? "handler:swarm/monitor";

  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) {
    return {
      rev: 0,
      incidentsOpened: 0,
      incidentsEscalated: 0,
      incidentsResolved: 0,
      dormant: true,
      nextDue: null,
      triageCandidates: [],
    };
  }

  const mState = mission.state as MissionState;
  // Suppress entirely during pause, draining, closing, or terminal states
  if (mState !== "running") {
    tx.update(swarmMissionsTable)
      .set({ nextTick: null })
      .where(eq(swarmMissionsTable.id, missionId))
      .run();
    return {
      rev: mission.rev,
      incidentsOpened: 0,
      incidentsEscalated: 0,
      incidentsResolved: 0,
      dormant: true,
      nextDue: null,
      triageCandidates: [],
    };
  }

  const members = tx
    .select()
    .from(swarmMembersTable)
    .where(eq(swarmMembersTable.m, missionId))
    .all();
  const membersByName = new Map(members.map((m) => [m.name, m]));

  const currentGenerations = tx
    .select()
    .from(swarmGenerationsTable)
    .where(and(eq(swarmGenerationsTable.m, missionId), eq(swarmGenerationsTable.isCurrent, 1)))
    .all();
  const memberNameById = new Map(members.map((m) => [m.id, m.name]));
  const sessionByMember = new Map<string, string>();
  for (const g of currentGenerations) {
    if (!g.session) continue;
    const name = memberNameById.get(g.member) ?? g.member;
    sessionByMember.set(name, g.session);
  }

  // Check for active builds or open human decisions (suppression contexts)
  const activeBuilds = new Set(
    tx
      .select()
      .from(swarmJobsTable)
      .where(and(eq(swarmJobsTable.m, missionId), eq(swarmJobsTable.state, "running")))
      .all()
      .map((j) => j.command),
  );
  const openDecisions = tx
    .select()
    .from(swarmDecisionsTable)
    .where(and(eq(swarmDecisionsTable.m, missionId), eq(swarmDecisionsTable.state, "open")))
    .all();
  const decisionNodes = new Set(openDecisions.map((d) => d.node).filter((n): n is string => n !== null));

  // Members currently exempt from stall detection (working, operation-wait, provisioning, switching, build, or human gate)
  const exemptMembers = new Set<string>();
  for (const m of members) {
    if (
      m.state === "working" ||
      m.state === "operation-wait" ||
      m.state === "queued" ||
      m.state === "provisioning" ||
      m.state === "switching" ||
      m.state === "blocked" ||
      m.state === "killed" ||
      m.state === "retiring" ||
      isMemberStoppedByUser(m)
    ) {
      exemptMembers.add(m.name);
      continue;
    }
    if (m.wait !== null) {
      const w = JSON.parse(m.wait) as { kind?: string };
      if (w.kind === "operation-wait" || w.kind === "build" || w.kind === "decision" || w.kind === "paused") {
        exemptMembers.add(m.name);
      }
    }
  }
  const hasActiveBuildOrDecision = activeBuilds.size > 0 || openDecisions.length > 0;

  // Posts and meaningful activity timestamp (system alerts must not reset idle/dormancy clocks)
  const allPosts = tx
    .select()
    .from(swarmPostsTable)
    .where(eq(swarmPostsTable.m, missionId))
    .orderBy(asc(swarmPostsTable.seq))
    .all();
  const postsBySeq = new Map(allPosts.map((p) => [p.seq, p]));
  const nonAlertPosts = allPosts.filter((p) => p.kind !== "alert" && p.authorKind !== "system");
  const latestAlert = allPosts.findLast((p) => p.kind === "alert" && p.authorKind === "system");
  const lastPlan = tx
    .select({ at: swarmPlansTable.at })
    .from(swarmPlansTable)
    .where(eq(swarmPlansTable.m, missionId))
    .orderBy(desc(swarmPlansTable.rev))
    .limit(1)
    .get();
  const coordinatorDone = allPosts.some((p) => p.author === "coordinator" && p.kind === "done");
  const lastMeaningfulAt = Math.max(
    mission.created,
    nonAlertPosts.at(-1)?.created ?? 0,
    lastPlan?.at ?? 0,
    latestAlert !== undefined && mission.lastActivityAt === latestAlert.created ? 0 : mission.lastActivityAt,
  );
  const inactiveForMs = now - lastMeaningfulAt;

  // Load nodes and segments once for progress checks, circular-wait detection, and whole-swarm-idle
  const allNonCoordNodes = tx
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all()
    .filter((n) => n.kind !== "coordination");
  const nodes = allNonCoordNodes.filter(
    (n) => n.state !== "accepted" && n.state !== "superseded" && n.state !== "dropped",
  );
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const unacceptedRequiredNodes = nodes.filter((n) => n.required === 1);

  const segments = tx
    .select()
    .from(swarmSegmentsTable)
    .where(eq(swarmSegmentsTable.m, missionId))
    .all();
  const assignments = tx
    .select()
    .from(swarmAssignmentsTable)
    .where(eq(swarmAssignmentsTable.m, missionId))
    .all();

  const latestProgressAtByMember = new Map<string, number>();
  const bumpProgress = (member: string | null | undefined, at: number | null | undefined) => {
    if (!member || typeof at !== "number" || at <= 0) return;
    const prev = latestProgressAtByMember.get(member) ?? 0;
    if (at > prev) latestProgressAtByMember.set(member, at);
  };
  for (const seg of segments) {
    if (seg.ended !== null) bumpProgress(seg.member, seg.ended);
  }
  for (const asg of assignments) {
    if (asg.ended !== null) bumpProgress(asg.member, asg.ended);
  }
  // Scan all non-coordination nodes (including accepted nodes where reviewers record acceptance evidence)
  for (const n of allNonCoordNodes) {
    try {
      const ev = JSON.parse(n.evidence) as Array<{ at?: number; by?: string }>;
      for (const e of ev) {
        if (typeof e.at !== "number") continue;
        bumpProgress(e.by ?? n.owner, e.at);
        bumpProgress(n.owner, e.at);
      }
    } catch {
      // Ignore malformed evidence JSON
    }
  }

  const latestPostAtByMember = new Map<string, number>();
  for (const p of nonAlertPosts) {
    const prev = latestPostAtByMember.get(p.author) ?? 0;
    if (p.created > prev) latestPostAtByMember.set(p.author, p.created);
  }

  // Active detected incidents this tick
  interface DetectedIncident {
    readonly kind: IncidentKind;
    readonly message: string;
    readonly notify: string;
    readonly refs: string[];
    readonly refSeqs: number[];
    readonly stalledMember?: string;
    readonly suppressAlert?: boolean;
  }
  const activeDetected = new Map<string, DetectedIncident>();

  // Load ALL persisted mission incidents (including resolved) so detectors can keep
  // already-open incidents alive across transient states and reconciliation always updates
  // existing `(m, key)` rows in place without resetting alert counters or colliding on PK.
  const existingIncidents = tx
    .select()
    .from(swarmIncidentsTable)
    .where(eq(swarmIncidentsTable.m, missionId))
    .all();
  const existingByKey = new Map(existingIncidents.map((i) => [i.key, i]));

  // --- Detector 1: Unaddressed result ---
  // Result/checkpoint/done with zero intended recipients after 1 tick (MONITOR_TICK_MS)
  const inboxRows = tx
    .select()
    .from(swarmInboxTable)
    .where(eq(swarmInboxTable.m, missionId))
    .all();
  const inboxBySeq = new Map<number, (typeof swarmInboxTable.$inferSelect)[]>();
  for (const r of inboxRows) {
    const list = inboxBySeq.get(r.seq) ?? [];
    list.push(r);
    inboxBySeq.set(r.seq, list);
  }

  for (const post of allPosts) {
    if (post.kind !== "result" && post.kind !== "checkpoint" && post.kind !== "done") continue;
    if (post.author === "coordinator" || post.authorKind === "owner" || post.authorKind === "system") continue;
    if (now - post.created < MONITOR_TICK_MS) continue;
    const deliveries = inboxBySeq.get(post.seq) ?? [];
    if (deliveries.length === 0) {
      // Check if someone already cited this post later
      const citedLater = allPosts.some(
        (later) => later.seq > post.seq && (JSON.parse(later.refs) as number[]).includes(post.seq),
      );
      if (!citedLater) {
        const authorMember = membersByName.get(post.author);
        const lead = authorMember?.parent ?? "coordinator";
        const key = `${missionId}:unaddressed-result:${post.author}:${post.seq}`;
        activeDetected.set(key, {
          kind: "unaddressed-result",
          notify: lead,
          refs: [`#${post.seq}`],
          refSeqs: [post.seq],
          stalledMember: post.author,
          message: `@${lead} Unaddressed ${post.kind} #${post.seq} from ${post.author} has no recipient or acknowledgement. Consider routing or reviewing #${post.seq}.`,
        });
      }
    }
  }

  // --- Detector 2: Unread coordinator work ---
  const coord = membersByName.get("coordinator");
  if (coord !== undefined && coord.state === "waiting" && !exemptMembers.has("coordinator")) {
    const unreadForCoord = inboxRows.filter((r) => {
      if (r.member !== "coordinator" || (r.state !== "pending" && r.state !== "delivered")) return false;
      const p = postsBySeq.get(r.seq);
      if (p === undefined || p.kind === "alert" || p.authorKind === "system") return false;
      return now - p.created >= MONITOR_TICK_MS;
    });
    if (unreadForCoord.length > 0) {
      const oldestSeq = Math.min(...unreadForCoord.map((r) => r.seq));
      const seqNums = unreadForCoord.slice(0, 8).map((r) => r.seq);
      const seqList = seqNums.map((s) => `#${s}`);
      const key = `${missionId}:unread-coordinator:coordinator:${oldestSeq}`;
      activeDetected.set(key, {
        kind: "unread-coordinator",
        notify: "coordinator",
        refs: seqList,
        refSeqs: seqNums,
        stalledMember: "coordinator",
        message: `@coordinator Actionable unread posts awaiting coordinator attention: ${seqList.join(", ")}.`,
      });
    }
  }

  // --- Detector 3: Unanswered mention ---
  // Recipient is waiting/stopped (not exempt) and has NOT posted nor updated owned node/segment
  // progress after the mention. Do NOT suppress on `lastActive` alone — a session that runs a turn
  // and returns silently (e.g. lost MCP or failed turn) must still trigger stall detection!
  // For an ALREADY-OPEN `unanswered-mention` incident, do NOT auto-resolve solely because the
  // recipient transiently entered `queued` / `working` / `operation-wait` (e.g. woken by the
  // monitor's own alert); keep it open while suppressing re-alerting until they settle, post,
  // make progress, leave the mission (`killed` / `retiring`), or ack the inbox row.
  for (const row of inboxRows) {
    if (row.member === "coordinator") continue; // covered by Detector 2
    if (row.state === "seen") continue;
    if (row.reason.startsWith("channel:")) continue; // ordinary channel broadcast is not an explicit mention

    const post = postsBySeq.get(row.seq);
    if (post === undefined || post.kind === "alert" || post.authorKind === "system") continue;
    if (now - post.created < MONITOR_TICK_MS) continue;

    const recipient = membersByName.get(row.member);
    if (recipient === undefined || recipient.state === "killed" || recipient.state === "retiring") continue;
    const respondedAfter = allPosts.some(
      (p) => p.seq > post.seq && p.author === row.member,
    );
    const progressedAfter = (latestProgressAtByMember.get(row.member) ?? 0) > post.created;
    if (respondedAfter || progressedAfter) continue;

    const key = `${missionId}:unanswered-mention:${row.member}:${row.seq}`;
    if (exemptMembers.has(row.member)) {
      const existingOpen = existingByKey.get(key);
      let waitKind: string | undefined;
      if (recipient.wait !== null) {
        try {
          waitKind = (JSON.parse(recipient.wait) as { kind?: string }).kind;
        } catch {
          waitKind = undefined;
        }
      }
      const isTransientBusy =
        recipient.state === "queued" ||
        recipient.state === "working" ||
        recipient.state === "operation-wait" ||
        waitKind === "operation-wait";
      if (existingOpen !== undefined && existingOpen.resolved === null && isTransientBusy) {
        activeDetected.set(key, {
          kind: "unanswered-mention",
          notify: row.member,
          refs: [`#${row.seq}`],
          refSeqs: [post.seq],
          stalledMember: row.member,
          suppressAlert: true,
          message: `@${row.member} [stall] Mention in #${post.seq} from ${post.author} awaits acknowledgement or progress.`,
        });
      }
      continue;
    }

    activeDetected.set(key, {
      kind: "unanswered-mention",
      notify: row.member,
      refs: [`#${row.seq}`],
      refSeqs: [post.seq],
      stalledMember: row.member,
      message: `@${row.member} [stall] Mention in #${post.seq} from ${post.author} awaits acknowledgement or progress.`,
    });
  }

  // --- Detector 4: Circular wait ---
  // Explicit wait-for edges from `waitingOn` and unresolved work dependencies (NEVER mere mentions!)
  const waitEdges: WaitEdge[] = [];
  const runnableExits = new Set<string>();

  for (const m of members) {
    if (m.state === "killed") continue;
    if (exemptMembers.has(m.name)) {
      runnableExits.add(m.name);
      continue;
    }
    const pol = JSON.parse(m.policy) as { waitingOn?: string[] };
    for (const target of pol.waitingOn ?? []) {
      waitEdges.push({ from: m.name, to: target });
    }
  }

  for (const n of nodes) {
    if (decisionNodes.has(n.id) || n.state === "running") {
      runnableExits.add(n.id);
      if (n.owner) runnableExits.add(n.owner);
    }
    const waits = JSON.parse(n.waits) as string[];
    for (const w of waits) {
      waitEdges.push({ from: n.id, to: w });
    }
  }
  const edges = tx
    .select()
    .from(swarmEdgesTable)
    .where(and(eq(swarmEdgesTable.m, missionId), isNull(swarmEdgesTable.removed)))
    .all();
  for (const e of edges) {
    if (nodesById.has(e.pred) && nodesById.has(e.succ)) {
      // succ depends on pred -> succ waits for pred
      waitEdges.push({ from: e.succ, to: e.pred });
    }
  }

  if (!hasActiveBuildOrDecision) {
    const cycles = findCircularWaits(waitEdges, runnableExits);
    for (const cycle of cycles) {
      const cycleKey = cycle.join(",");
      const key = `${missionId}:circular-wait:${cycleKey}`;
      activeDetected.set(key, {
        kind: "circular-wait",
        notify: "coordinator",
        refs: cycle,
        refSeqs: [],
        message: `@coordinator Circular wait detected among [${cycle.join(" -> ")} -> ${cycle[0]}] with no runnable exit. Please break the dependency cycle.`,
      });
    }
  }

  // --- Detector 5: Whole-swarm idle ---
  // Every live non-killed member (including coordinator) is waiting/stopped, no active builds or
  // open human decisions, coordinator has not posted done, and required non-coordination plan nodes
  // remain unaccepted for >= 1 tick.
  const liveMembers = members.filter((m) => m.state !== "killed");
  const allLiveIdle =
    liveMembers.length > 0 &&
    liveMembers.every(
      (m) => (m.state === "waiting" || m.state === "stopped") && !exemptMembers.has(m.name),
    );
  if (
    allLiveIdle &&
    !hasActiveBuildOrDecision &&
    !coordinatorDone &&
    unacceptedRequiredNodes.length > 0 &&
    inactiveForMs >= MONITOR_TICK_MS
  ) {
    const lastNonAlertSeq = nonAlertPosts.at(-1)?.seq ?? 0;
    const recentPosts = nonAlertPosts.slice(-3);
    const recentSeqs = recentPosts.map((p) => p.seq);
    const seqSummary = recentSeqs.length > 0 ? recentSeqs.map((s) => `#${s}`).join(", ") : "none";
    const memberSummary = liveMembers
      .slice(0, 8)
      .map((m) => `@${m.name}(${m.state})`)
      .join(", ");
    const nodeSummary = unacceptedRequiredNodes
      .slice(0, 8)
      .map((n) => `${n.id}(${n.state})`)
      .join(", ");
    const extraNodes =
      unacceptedRequiredNodes.length > 8 ? ` +${unacceptedRequiredNodes.length - 8} more` : "";
    const stoppedNonCoord = liveMembers.filter((m) => m.name !== "coordinator" && m.state === "stopped");
    const singleStopped = stoppedNonCoord.length === 1 ? stoppedNonCoord[0]!.name : undefined;
    const key = `${missionId}:whole-swarm-idle:coordinator:${lastNonAlertSeq}`;
    activeDetected.set(key, {
      kind: "whole-swarm-idle",
      notify: "coordinator",
      refs: [...recentSeqs.map((s) => `#${s}`), ...unacceptedRequiredNodes.slice(0, 8).map((n) => n.id)],
      refSeqs: recentSeqs,
      ...(singleStopped !== undefined ? { stalledMember: singleStopped } : {}),
      message: `@coordinator [stall] Whole swarm is idle for ${formatAgeMs(inactiveForMs)} with unaccepted required nodes [${nodeSummary}${extraNodes}]. Idle members: ${memberSummary}. Last board posts: ${seqSummary}.`,
    });
  }

  // Helper to assemble bounded triage context for an incident that fired or escalated this tick
  const makeTriageCandidate = (
    key: string,
    det: DetectedIncident,
    alertCount: number,
    escalating: boolean,
  ): StallTriageCandidate | null => {
    const memberRow = det.stalledMember ? membersByName.get(det.stalledMember) : undefined;
    let harness = "unknown";
    let model = "unknown";
    if (memberRow !== undefined) {
      try {
        const parsedModel = JSON.parse(memberRow.model) as { harness?: string; model?: string };
        if (parsedModel.harness) harness = parsedModel.harness;
        if (parsedModel.model) model = parsedModel.model;
      } catch {
        // Keep defaults
      }
    }
    const referencedPosts: StallTriageContextPost[] = det.refSeqs
      .map((seq) => postsBySeq.get(seq))
      .filter((p): p is NonNullable<typeof p> => p !== undefined)
      .map((p) => ({ seq: p.seq, author: p.author, preview: p.preview, created: p.created }));
    const ctx = buildStallTriageContext({
      missionId,
      kind: det.kind,
      refs: det.refs,
      now,
      missionRun: mission.run,
      stalledMember: memberRow
        ? {
            name: memberRow.name,
            role: memberRow.role,
            state: memberRow.state,
            harness,
            model,
            session: sessionByMember.get(memberRow.name) ?? null,
            lastPostAt: latestPostAtByMember.get(memberRow.name) ?? null,
            lastActive: memberRow.lastActive,
          }
        : null,
      referencedPosts,
      openRequiredNodes: unacceptedRequiredNodes.map((n) => ({
        id: n.id,
        state: n.state,
        owner: n.owner,
      })),
      ...(det.kind === "whole-swarm-idle"
        ? { idleMembers: liveMembers.map((m) => ({ name: m.name, state: m.state })) }
        : {}),
    });
    if (ctx.subject === null) return null;
    const stalledSession = det.stalledMember ? sessionByMember.get(det.stalledMember) : undefined;
    return {
      incidentKey: key,
      kind: det.kind,
      alertCount,
      escalating,
      subject: ctx.subject,
      reason: ctx.reason,
      ...(det.stalledMember !== undefined ? { stalledMember: det.stalledMember } : {}),
      ...(stalledSession !== undefined ? { stalledSession } : {}),
    };
  };

  // Reconcile persisted incidents: resolve vanished open ones, open/re-open/escalate active ones
  let incidentsOpened = 0;
  let incidentsEscalated = 0;
  let incidentsResolved = 0;
  let unexhaustedIncidentOpened = false;
  let curRev = mission.rev;
  const triageCandidates: StallTriageCandidate[] = [];

  // Auto-resolve ONLY currently open monitor incidents that are no longer active
  // (never touch already-resolved rows or forensic/dedupe incidents).
  for (const inc of existingIncidents) {
    if (inc.resolved !== null) continue;
    if (!MONITOR_DETECTOR_KINDS.has(inc.kind)) continue;
    if (!activeDetected.has(inc.key)) {
      tx.update(swarmIncidentsTable)
        .set({ resolved: now })
        .where(and(eq(swarmIncidentsTable.m, missionId), eq(swarmIncidentsTable.key, inc.key)))
        .run();
      incidentsResolved += 1;
      tx.emit(SwarmIncidentChanged, {
        v: 1,
        mission: missionId,
        rev: curRev,
        at: now,
        actorId,
        epoch: mission.epoch,
        key: inc.key,
        kind: inc.kind as IncidentKind,
        state: "resolved",
        refs: JSON.parse(inc.evidence) as string[],
      });
    }
  }

  for (const [key, det] of activeDetected) {
    const prev = existingByKey.get(key);
    if (prev === undefined) {
      // Open incident & emit first alert
      tx.insert(swarmIncidentsTable)
        .values({
          m: missionId,
          key,
          kind: det.kind,
          evidence: JSON.stringify(det.refs),
          opened: now,
          lastAlert: now,
          count: 1,
          pinged: det.kind === "unanswered-mention" ? 1 : 0,
          resolved: null,
        })
        .run();
      incidentsOpened += 1;
      unexhaustedIncidentOpened = true;
      const post = makePostInTx({
        tx,
        artifacts,
        missionId,
        actor: { kind: "internal", principalId: actorId, badge: "system" },
        key: `monitor:${key}:1`,
        channel: "main",
        body: det.message,
        kind: "alert",
        now,
        bypassMemberCheck: true,
      });
      curRev = post.rev;
      emitSwarmRecord(
        tx,
        SwarmIncidentChanged,
        {
          v: 1,
          mission: missionId,
          rev: curRev,
          at: now,
          actorId,
          epoch: mission.epoch,
          key,
          kind: det.kind,
          state: det.kind === "unanswered-mention" ? "pinged" : "opened",
          refs: det.refs,
        },
        {
          mission: missionId,
          rev: curRev,
          at: now,
          actorId,
          epoch: mission.epoch,
          sections: ["overview", "board"],
          entityIds: [`incident:${key}`],
          actionable: true,
        },
      );
      const tc = makeTriageCandidate(key, det, 1, false);
      if (tc !== null) triageCandidates.push(tc);
    } else {
      if (det.suppressAlert) continue;

      const wasResolved = prev.resolved !== null;
      const evidenceJson = JSON.stringify(det.refs);
      const canAlert =
        prev.count < MONITOR_MAX_ALERTS &&
        (prev.lastAlert === null || now - prev.lastAlert >= MONITOR_ALERT_SPACING_MS);

      // Deduplicated cap: at most 3 alerts spaced >= 10 minutes!
      // On re-open, ALWAYS update in place while preserving opened/count/lastAlert/pinged.
      if (!canAlert) {
        if (wasResolved) {
          tx.update(swarmIncidentsTable)
            .set({ resolved: null, evidence: evidenceJson })
            .where(and(eq(swarmIncidentsTable.m, missionId), eq(swarmIncidentsTable.key, key)))
            .run();
          incidentsOpened += 1;
          if (prev.count < MONITOR_MAX_ALERTS) {
            unexhaustedIncidentOpened = true;
          }
          emitSwarmRecord(
            tx,
            SwarmIncidentChanged,
            {
              v: 1,
              mission: missionId,
              rev: curRev,
              at: now,
              actorId,
              epoch: mission.epoch,
              key,
              kind: det.kind,
              state: "opened",
              refs: det.refs,
            },
            {
              mission: missionId,
              rev: curRev,
              at: now,
              actorId,
              epoch: mission.epoch,
              sections: ["overview", "board"],
              entityIds: [`incident:${key}`],
              actionable: false,
            },
          );
        }
        continue;
      }

      const nextCount = prev.count + 1;
      const escalating = det.kind === "unanswered-mention" && prev.pinged === 1;
      const alertBody = escalating
        ? `@coordinator [stall] Escalation: @${det.notify} stayed silent after being pinged on unanswered mention ${det.refs.join(", ")} (possible quota, MCP disconnect, or failed turn).`
        : det.message;

      tx.update(swarmIncidentsTable)
        .set({ lastAlert: now, count: nextCount, pinged: 1, resolved: null, evidence: evidenceJson })
        .where(and(eq(swarmIncidentsTable.m, missionId), eq(swarmIncidentsTable.key, key)))
        .run();

      incidentsEscalated += 1;
      const post = makePostInTx({
        tx,
        artifacts,
        missionId,
        actor: { kind: "internal", principalId: actorId, badge: "system" },
        key: `monitor:${key}:${nextCount}`,
        channel: "main",
        body: alertBody,
        kind: "alert",
        now,
        bypassMemberCheck: true,
      });
      curRev = post.rev;

      emitSwarmRecord(
        tx,
        SwarmIncidentChanged,
        {
          v: 1,
          mission: missionId,
          rev: curRev,
          at: now,
          actorId,
          epoch: mission.epoch,
          key,
          kind: det.kind,
          state: "escalated",
          refs: det.refs,
        },
        {
          mission: missionId,
          rev: curRev,
          at: now,
          actorId,
          epoch: mission.epoch,
          sections: ["overview", "board"],
          entityIds: [`incident:${key}`],
          actionable: true,
        },
      );
      const tc = makeTriageCandidate(key, det, nextCount, escalating);
      if (tc !== null) triageCandidates.push(tc);
    }
  }

  // Dormancy check: disarm immediately once coordinator posts done.
  // Do NOT disarm while unaccepted required non-coordination nodes exist and stall alerts have not
  // exhausted their MONITOR_MAX_ALERTS cap (or while any active work is running).
  const anyActiveWork = members.some((m) => m.state === "working" || m.state === "queued");
  const unexhaustedRequiredWork =
    unacceptedRequiredNodes.length > 0 &&
    !coordinatorDone &&
    (activeDetected.size === 0 ||
      [...activeDetected.keys()].some((k) => {
        const prev = existingByKey.get(k);
        const det = activeDetected.get(k);
        const countAfterTick =
          prev === undefined
            ? 1
            : det?.suppressAlert ||
                prev.count >= MONITOR_MAX_ALERTS ||
                (prev.lastAlert !== null && now - prev.lastAlert < MONITOR_ALERT_SPACING_MS)
              ? prev.count
              : prev.count + 1;
        return countAfterTick < MONITOR_MAX_ALERTS;
      }));
  const dormant =
    coordinatorDone ||
    (!anyActiveWork &&
      !unexhaustedRequiredWork &&
      inactiveForMs >= MONITOR_DORMANCY_MS &&
      !unexhaustedIncidentOpened &&
      incidentsEscalated === 0);

  const nextDue = dormant ? null : now + MONITOR_TICK_MS;
  tx.update(swarmMissionsTable)
    .set({ nextTick: nextDue })
    .where(eq(swarmMissionsTable.id, missionId))
    .run();

  return {
    rev: curRev,
    incidentsOpened,
    incidentsEscalated,
    incidentsResolved,
    dormant,
    nextDue,
    triageCandidates,
  };
}

const PRIORITY_RANK: Record<AttentionPriority, number> = {
  decision: 0,
  failure: 1,
  review: 2,
  stuck: 3,
  error: 4,
  fyi: 5,
};

/** Derive deterministic attention queue ordered decision > failure > review > stuck > error > fyi (Section 3.6). */
export function deriveAttentionItems(db: Pick<PluginDb, "client">, missionId: string): AttentionItem[] {
  const items: AttentionItem[] = [];

  // 1. Open human decisions (highest priority)
  const openDecisions = db.client
    .select()
    .from(swarmDecisionsTable)
    .where(and(eq(swarmDecisionsTable.m, missionId), eq(swarmDecisionsTable.state, "open")))
    .all();
  for (const d of openDecisions) {
    items.push({
      id: `decision:${d.id}`,
      priority: "decision",
      title: "Decision required",
      detail: d.question.slice(0, 240),
      entityId: d.id,
      ...(d.node ? { nodeId: d.node } : {}),
      ...(d.request ? { requestId: d.request } : {}),
      at: d.created,
    });
  }

  // 2. Rejected/blocked nodes & pending review nodes
  const nodes = db.client
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all()
    .filter((n) => n.kind !== "coordination");
  for (const n of nodes) {
    if (n.state === "rejected") {
      items.push({
        id: `failure:${n.id}`,
        priority: "failure",
        title: `Rejected: ${n.title}`.slice(0, 200),
        detail: `Candidate failed review; fix node queued for ${n.owner ?? "unassigned"}`,
        entityId: n.id,
        nodeId: n.id,
        ...(n.owner ? { member: n.owner } : {}),
        at: 0,
      });
    } else if (n.state === "submitted") {
      items.push({
        id: `review:${n.id}`,
        priority: "review",
        title: `Review needed: ${n.title}`.slice(0, 200),
        detail: `Submitted by ${n.owner ?? "worker"} awaiting independent review`,
        entityId: n.id,
        nodeId: n.id,
        ...(n.owner ? { member: n.owner } : {}),
        at: 0,
      });
    }
  }

  // 3. Unresolved stall monitor incidents
  const incidents = db.client
    .select()
    .from(swarmIncidentsTable)
    .where(and(eq(swarmIncidentsTable.m, missionId), isNull(swarmIncidentsTable.resolved)))
    .all();
  for (const inc of incidents) {
    items.push({
      id: `incident:${inc.key}`,
      priority: "stuck",
      title: `Stall detected (${inc.kind})`,
      detail: `Refs: ${(JSON.parse(inc.evidence) as string[]).join(", ")}`.slice(0, 500),
      entityId: inc.key,
      at: inc.lastAlert ?? inc.opened,
    });
  }

  // 4. Stopped/blocked members (error/fyi)
  const members = db.client
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, missionId), inArray(swarmMembersTable.state, ["blocked", "stopped"])))
    .all();
  for (const m of members) {
    const userStopped = isMemberStoppedByUser(m);
    items.push({
      id: `member:${m.name}`,
      priority: m.state === "blocked" ? "error" : "fyi",
      title: `${m.name} is ${m.state}`,
      detail: (
        userStopped
          ? `Member ${m.name} stopped by user; owner resume required`
          : (m.reason ?? `Member ${m.name} requires attention`)
      ).slice(0, 500),
      entityId: m.id,
      member: m.name,
      at: m.lastActive,
    });
  }

  items.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || b.at - a.at || a.id.localeCompare(b.id));
  return items;
}
