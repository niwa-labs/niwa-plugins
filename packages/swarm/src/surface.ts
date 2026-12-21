/**
 * Surface domain sources, glance slices, and trusted UI module manifest for `@niwa-labs/niwa-swarm`.
 *
 * Pure server module (zero React or browser UI imports):
 * - `swarm.missions`: keyed by mission id; invalidates only the affected mission on `swarm.*` commits.
 * - `swarm.decisions`: keyed by `${mission}:${id}`; shares canonical `decisionKey = "request:<id>"`
 *   with `@niwa-labs/niwa/requests` so owner requests created by Swarm deduplicate cleanly across views.
 * - `swarm.stalls`: keyed by `${mission}:${key}`; surfaces unresolved monitor incidents, circular waits,
 *   and active stall/failure attention items.
 * - `swarmUiModule()`: declares trusted Studio screens `swarm.missions` and `swarm.mission` (`owns: "mission"`).
 */

import { fileURLToPath } from "node:url";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";

import type { PluginDb } from "@niwa-labs/niwa/plugin";
import {
  boundProgressTree,
  computeKimiCpm,
  defineSlice,
  defineSource,
  defineUiModule,
  redactProgressForAudience,
  target,
  type Change,
  type Commit,
  type Item,
  type KimiSegmentCoverage,
  type KimiSegmentInput,
  type Measure,
  type ProgressBottleneck,
  type ProgressNode,
  type ProgressNodeState,
  type ProgressSummary,
  type ReadContext,
  type Ref,
  type ResolvedScope,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import { resolveSwarmActor, type SwarmActor } from "./acl.ts";
import type { DecisionOption, Goal, MissionRow } from "./contracts.ts";
import {
  swarmDecisionsTable,
  swarmEdgesTable,
  swarmFactsTable,
  swarmGenerationsTable,
  swarmIncidentsTable,
  swarmJobsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPhasesTable,
  swarmRunsTable,
  swarmSegmentsTable,
  swarmThreadsTable,
} from "./db.ts";
import { listExternalVisibleMissions } from "./external.ts";
import { buildMissionRow } from "./mission-list.ts";
import { computeMetricsSnapshot } from "./metrics.ts";
import { deriveAttentionItems, findCircularWaits, type WaitEdge } from "./monitor.ts";

/** Escalate open decisions to `urgent` within 10 minutes of their deadline. */
const URGENT_DEADLINE_WINDOW_MS = 10 * 60_000;

const REQUEST_OUTCOME_TYPES = new Set<string>([
  "request.answered",
  "request.cancelled",
  "request.expired",
]);

/**
 * Canonical decision deduplication key for Swarm decisions.
 * Matches `@niwa-labs/niwa/requests` (`request:<id>`) whenever backed by an owner request.
 */
export function swarmDecisionKey(mission: string, id: string, request?: string | null): string {
  return request ? `request:${request}` : `swarm-decision:${mission}:${id}`;
}

export interface SwarmMissionSurfaceRow extends MissionRow {
  readonly surfaceProgress: ProgressSummary;
  readonly run?: string;
  readonly memberSessions: readonly string[];
}

export interface SwarmMissionSafeRow extends SwarmMissionSurfaceRow {
  readonly redacted: boolean;
}

export interface SwarmDecisionSurfaceRow {
  readonly m: string;
  readonly id: string;
  readonly request: string | null;
  readonly node: string | null;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  readonly state: "open" | "answered" | "cancelled" | "expired";
  readonly deadline: number | null;
  readonly created: number;
  readonly rootId: string;
  readonly missionTitle: string;
}

export interface SwarmDecisionSafeRow extends SwarmDecisionSurfaceRow {
  readonly redacted: boolean;
}

export interface SwarmStallSurfaceRow {
  readonly key: string;
  readonly mission: string;
  readonly stallKey: string;
  readonly kind: string;
  readonly severity: "urgent" | "act";
  readonly title: string;
  readonly detail: string;
  readonly member?: string;
  readonly nodeId?: string;
  readonly alertCount?: number;
  readonly at: number;
  readonly rootId: string;
  readonly missionTitle: string;
}

export interface SwarmStallSafeRow extends SwarmStallSurfaceRow {
  readonly redacted: boolean;
}

function decisionCompositeKey(mission: string, id: string): string {
  return `${mission}:${id}`;
}

function parseCompositeKey(key: string): { readonly mission: string; readonly suffix: string } | null {
  const idx = key.indexOf(":");
  if (idx <= 0 || idx === key.length - 1) return null;
  return { mission: key.slice(0, idx), suffix: key.slice(idx + 1) };
}

function parseMissionTitle(goalJson: string): string {
  try {
    const parsed = JSON.parse(goalJson) as Partial<Goal>;
    return typeof parsed.title === "string" && parsed.title.length > 0 ? parsed.title : "Сворм";
  } catch {
    return "Сворм";
  }
}

const MISSION_BADGE_MAX = 18;
const BADGE_ANSI_RE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const BADGE_UNSAFE_RE =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const BADGE_EDGE_PUNCT_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const BADGE_TRAILING_PUNCT_RE = /[.,:;!?…\-–—_/]+$/u;
const BADGE_FILLER_VERBS = new Set(
  "add adjust allow attribute avoid bound build change clean cleanup create deliver derive disable document drop enable ensure expose extend fix forward handle harden implement improve install introduce investigate make migrate move polish preserve prevent propagate rebuild reduce refactor remove rename repair replace resolve restore review rework route ship simplify split start stop support test tidy unify update upgrade use verify wire write".split(
    " ",
  ),
);
const BADGE_PRONOUNS = new Set(["it", "its", "this", "that", "these", "those", "them"]);
const BADGE_STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "up",
  "down",
  "out",
  "in",
  "on",
  "off",
  "to",
  "for",
  "of",
  "with",
  "and",
  "or",
  "by",
  "from",
  "at",
  "as",
  "is",
  "are",
  "be",
  ...BADGE_PRONOUNS,
]);

function cleanMissionBadgeText(raw: string): string {
  return raw
    .replace(BADGE_ANSI_RE, "")
    .replace(BADGE_UNSAFE_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateBadgeWord(word: string, max: number): string {
  const chars = Array.from(word);
  if (chars.length <= max) return word;
  return chars
    .slice(0, max)
    .join("")
    .replace(BADGE_TRAILING_PUNCT_RE, "")
    .trim();
}

/** Derive a clean 1-2 word mission badge (<=18 chars) from a title when none was given. */
function fallbackMissionBadge(title: string): string | undefined {
  const cleaned = cleanMissionBadgeText(title);
  if (cleaned.length === 0) return undefined;
  const words = cleaned
    .split(" ")
    .map((word) => word.replace(BADGE_EDGE_PUNCT_RE, ""))
    .filter((word) => word.length > 0);
  if (words.length === 0) return undefined;
  let start = 0;
  while (start < words.length - 1 && BADGE_STOP_WORDS.has(words[start]!.toLowerCase())) start += 1;
  while (start < words.length - 1 && BADGE_FILLER_VERBS.has(words[start]!.toLowerCase())) {
    const next = start + 1;
    if (BADGE_PRONOUNS.has(words[next]!.toLowerCase())) break;
    let content = next;
    while (content < words.length && BADGE_STOP_WORDS.has(words[content]!.toLowerCase())) content += 1;
    if (content >= words.length) break;
    start = content;
  }
  const hasContentAfter = (from: number) =>
    words.slice(from).some((word) => !BADGE_STOP_WORDS.has(word.toLowerCase()));
  const picked: string[] = [];
  for (let index = start; index < words.length && picked.length < 2; index += 1) {
    const word = words[index]!;
    const stop = BADGE_STOP_WORDS.has(word.toLowerCase());
    if (picked.length === 0) {
      if (stop && hasContentAfter(index + 1)) continue;
      picked.push(truncateBadgeWord(word, MISSION_BADGE_MAX));
      if (Array.from(picked[0]!).length >= MISSION_BADGE_MAX) break;
      continue;
    }
    if (stop && hasContentAfter(index + 1)) continue;
    const candidate = `${picked[0]} ${word}`;
    if (Array.from(candidate).length <= MISSION_BADGE_MAX) {
      picked.push(word);
    }
    break;
  }
  const badge = picked
    .join(" ")
    .replace(BADGE_TRAILING_PUNCT_RE, "")
    .trim();
  if (badge.length === 0) return undefined;
  const chars = Array.from(badge);
  if (chars.length <= MISSION_BADGE_MAX) return badge;
  return chars
    .slice(0, MISSION_BADGE_MAX)
    .join("")
    .replace(BADGE_TRAILING_PUNCT_RE, "")
    .trim();
}

function nextDeadlineChangeAt(deadline: number | null, now: number): number | undefined {
  if (deadline === null) return undefined;
  const urgentAt = deadline - URGENT_DEADLINE_WINDOW_MS;
  if (urgentAt > now) return urgentAt;
  if (deadline > now) return deadline;
  return undefined;
}

/**
 * Enforce Swarm mission ACL for surface reads:
 * - Unlimited host owner always has access.
 * - Non-owner callers must hold a Swarm read grant (`swarm.list`, `swarm.status`, or `swarm.snapshot`)
 *   AND be either a bound active member/supervisor of `missionId` or hold an unexpired external grant
 *   for `missionId`.
 */
function canViewMission(db: PluginDb, auth: ReadContext, missionId: string, now: number): boolean {
  if (!db.open) return false;
  if (auth.isOwner) return true;
  if (
    !auth.canCall("swarm.list") &&
    !auth.canCall("swarm.status", missionId) &&
    !auth.canCall("swarm.snapshot", missionId)
  ) {
    return false;
  }

  let actor: SwarmActor;
  try {
    actor = resolveSwarmActor(db, auth.caller, { mission: missionId });
  } catch {
    return false;
  }

  if (actor.kind === "owner") {
    if (auth.principal.kind === "owner") return true;
    const pid = `${auth.principal.kind}:${String(auth.principal.id)}`;
    return listExternalVisibleMissions(db, pid, now).has(missionId);
  }
  if (actor.kind === "internal") {
    return true;
  }
  if (actor.kind === "member" || actor.kind === "supervisor") {
    return actor.mission === missionId;
  }
  return listExternalVisibleMissions(db, actor.principalId, now).has(missionId);
}

function loadMissionMetaMap(
  db: PluginDb,
  missionIds?: readonly string[],
): Map<string, { readonly rootId: string; readonly title: string; readonly state: string }> {
  const rows =
    missionIds !== undefined && missionIds.length > 0
      ? db.client
          .select({
            id: swarmMissionsTable.id,
            rootId: swarmMissionsTable.rootId,
            goal: swarmMissionsTable.goal,
            state: swarmMissionsTable.state,
          })
          .from(swarmMissionsTable)
          .where(inArray(swarmMissionsTable.id, [...new Set(missionIds)]))
          .all()
      : db.client
          .select({
            id: swarmMissionsTable.id,
            rootId: swarmMissionsTable.rootId,
            goal: swarmMissionsTable.goal,
            state: swarmMissionsTable.state,
          })
          .from(swarmMissionsTable)
          .all();
  const map = new Map<string, { readonly rootId: string; readonly title: string; readonly state: string }>();
  for (const r of rows) {
    map.set(r.id, { rootId: r.rootId, title: parseMissionTitle(r.goal), state: r.state });
  }
  return map;
}

function collectMissionStalls(
  db: PluginDb,
  missionId: string,
  meta: { readonly rootId: string; readonly title: string; readonly state: string },
  now: number,
): SwarmStallSurfaceRow[] {
  const out: SwarmStallSurfaceRow[] = [];
  const seenStallKeys = new Set<string>();
  const seenIncidentKeys = new Set<string>();
  const coveredCycles = new Set<string>();

  // 1. Unresolved persisted stall monitor incidents (`resolved IS NULL`).
  const openIncidents = db.client
    .select()
    .from(swarmIncidentsTable)
    .where(and(eq(swarmIncidentsTable.m, missionId), isNull(swarmIncidentsTable.resolved)))
    .orderBy(desc(swarmIncidentsTable.opened), asc(swarmIncidentsTable.key))
    .all();

  for (const inc of openIncidents) {
    seenIncidentKeys.add(inc.key);
    let refs: string[] = [];
    try {
      const parsed = JSON.parse(inc.evidence);
      if (Array.isArray(parsed)) refs = parsed.map(String);
    } catch {
      refs = [];
    }
    if (inc.kind === "circular-wait" && refs.length > 0) {
      coveredCycles.add([...refs].sort().join(","));
    }
    const stallKey = inc.key;
    const compositeKey = `${missionId}:${stallKey}`;
    seenStallKeys.add(stallKey);
    const severity: "urgent" | "act" =
      inc.kind === "circular-wait" || inc.count >= 2 ? "urgent" : "act";
    out.push({
      key: compositeKey,
      mission: missionId,
      stallKey,
      kind: inc.kind,
      severity,
      title:
        inc.kind === "circular-wait"
          ? `Взаимная блокировка (${meta.title})`
          : `Простой сворма (${inc.kind})`,
      detail: refs.length > 0 ? `Ссылки: ${refs.join(", ")}` : `Инцидент ${inc.kind}`,
      alertCount: inc.count,
      at: inc.lastAlert ?? inc.opened,
      rootId: meta.rootId,
      missionTitle: meta.title,
    });
  }

  // 2. Active attention items (stalls, blocked members, rejected node failures).
  const attention = deriveAttentionItems(db, missionId);
  for (const item of attention) {
    if (item.priority === "decision" || item.priority === "review" || item.priority === "fyi") {
      continue;
    }
    if (item.priority === "stuck" && item.entityId !== undefined && seenIncidentKeys.has(item.entityId)) {
      continue;
    }
    const stallKey = item.id;
    if (seenStallKeys.has(stallKey)) continue;
    seenStallKeys.add(stallKey);
    const severity: "urgent" | "act" =
      item.priority === "error" || item.priority === "stuck" ? "urgent" : "act";
    out.push({
      key: `${missionId}:${stallKey}`,
      mission: missionId,
      stallKey,
      kind: item.priority,
      severity,
      title: item.title,
      detail: item.detail,
      ...(item.member === undefined ? {} : { member: item.member }),
      ...(item.nodeId === undefined ? {} : { nodeId: item.nodeId }),
      at: item.at > 0 ? item.at : now,
      rootId: meta.rootId,
      missionTitle: meta.title,
    });
  }

  // 3. Live circular-wait detection on running missions when not yet persisted by a monitor tick.
  if (meta.state === "running") {
    const activeBuilds = db.client
      .select({ command: swarmJobsTable.command })
      .from(swarmJobsTable)
      .where(and(eq(swarmJobsTable.m, missionId), eq(swarmJobsTable.state, "running")))
      .all();
    const openDecisions = db.client
      .select({ node: swarmDecisionsTable.node })
      .from(swarmDecisionsTable)
      .where(and(eq(swarmDecisionsTable.m, missionId), eq(swarmDecisionsTable.state, "open")))
      .all();

    if (activeBuilds.length === 0 && openDecisions.length === 0) {
      const members = db.client
        .select()
        .from(swarmMembersTable)
        .where(eq(swarmMembersTable.m, missionId))
        .all();
      const waitEdges: WaitEdge[] = [];
      const runnableExits = new Set<string>();

      for (const m of members) {
        if (m.state === "killed") continue;
        const isExempt =
          m.state === "working" ||
          m.state === "operation-wait" ||
          m.state === "queued" ||
          m.state === "provisioning" ||
          m.state === "switching" ||
          m.state === "retiring";
        if (isExempt) {
          runnableExits.add(m.name);
          continue;
        }
        if (m.wait !== null) {
          try {
            const w = JSON.parse(m.wait) as { kind?: string };
            if (w.kind === "operation-wait" || w.kind === "build" || w.kind === "decision" || w.kind === "paused") {
              runnableExits.add(m.name);
              continue;
            }
          } catch {
            // ignore malformed wait JSON
          }
        }
        try {
          const pol = JSON.parse(m.policy) as { waitingOn?: string[] };
          for (const targetName of pol.waitingOn ?? []) {
            waitEdges.push({ from: m.name, to: targetName });
          }
        } catch {
          // ignore malformed policy JSON
        }
      }

      const nodes = db.client
        .select()
        .from(swarmNodesTable)
        .where(eq(swarmNodesTable.m, missionId))
        .all()
        .filter(
          (n) =>
            n.kind !== "coordination" &&
            n.state !== "accepted" &&
            n.state !== "superseded" &&
            n.state !== "dropped",
        );
      const nodesById = new Map(nodes.map((n) => [n.id, n]));
      for (const n of nodes) {
        if (n.state === "running") {
          runnableExits.add(n.id);
          if (n.owner) runnableExits.add(n.owner);
        }
        try {
          const waits = JSON.parse(n.waits) as string[];
          for (const w of waits) waitEdges.push({ from: n.id, to: w });
        } catch {
          // ignore
        }
      }
      const edges = db.client
        .select()
        .from(swarmEdgesTable)
        .where(and(eq(swarmEdgesTable.m, missionId), isNull(swarmEdgesTable.removed)))
        .all();
      for (const e of edges) {
        if (nodesById.has(e.pred) && nodesById.has(e.succ)) {
          waitEdges.push({ from: e.succ, to: e.pred });
        }
      }

      const cycles = findCircularWaits(waitEdges, runnableExits);
      for (const cycle of cycles) {
        const sig = [...cycle].sort().join(",");
        if (coveredCycles.has(sig)) continue;
        const stallKey = `circular-wait:${sig}`;
        if (seenStallKeys.has(stallKey)) continue;
        seenStallKeys.add(stallKey);
        out.push({
          key: `${missionId}:${stallKey}`,
          mission: missionId,
          stallKey,
          kind: "circular-wait",
          severity: "urgent",
          title: `Взаимная блокировка (${meta.title})`,
          detail: `Цикл ожидания: ${cycle.join(" → ")} → ${cycle[0]}`,
          at: now,
          rootId: meta.rootId,
          missionTitle: meta.title,
        });
      }
    }
  }

  return out;
}

function nodeStateToProgressState(state: string | undefined, waiting = false): ProgressNodeState {
  switch (state) {
    case "accepted":
      return "done";
    case "rejected":
      return "failed";
    case "superseded":
    case "dropped":
      return "skipped";
    case "blocked":
      return "blocked";
    case "running":
    case "claimed":
    case "submitted":
      return waiting ? "waiting" : "active";
    default:
      return "waiting";
  }
}

/** Segments recorded before a member binds a plan node (`__coord:<member>` or `__unassigned`). */
function isUnattributedSegmentNode(node: string): boolean {
  return node === "__unassigned" || node.startsWith("__coord:");
}

function memberStateToProgressState(state: string): ProgressNodeState {
  switch (state) {
    case "working":
      return "active";
    case "blocked":
      return "blocked";
    case "killed":
      return "skipped";
    case "stopped":
      return "done";
    default:
      return "waiting";
  }
}

function stageStateToProgressState(state: "pending" | "active" | "waiting" | "done"): ProgressNodeState {
  switch (state) {
    case "done":
      return "done";
    case "active":
      return "active";
    case "waiting":
    case "pending":
      return "waiting";
  }
}

function buildSwarmProgressSummary(db: PluginDb, missionId: string, now: number): ProgressSummary {
  const metrics = computeMetricsSnapshot(db, missionId, now);

  const members = db.client
    .select()
    .from(swarmMembersTable)
    .where(eq(swarmMembersTable.m, missionId))
    .all();
  const rawSegments = db.client
    .select()
    .from(swarmSegmentsTable)
    .where(eq(swarmSegmentsTable.m, missionId))
    .orderBy(asc(swarmSegmentsTable.started), asc(swarmSegmentsTable.id))
    .all();
  const toolFacts = db.client
    .select()
    .from(swarmFactsTable)
    .where(and(eq(swarmFactsTable.m, missionId), eq(swarmFactsTable.kind, "tool-call")))
    .all();
  const phases = db.client
    .select()
    .from(swarmPhasesTable)
    .where(eq(swarmPhasesTable.m, missionId))
    .orderBy(asc(swarmPhasesTable.ordinal), asc(swarmPhasesTable.id))
    .all();
  const threads = db.client
    .select()
    .from(swarmThreadsTable)
    .where(eq(swarmThreadsTable.m, missionId))
    .all();
  const nodes = db.client
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all();
  const edges = db.client
    .select()
    .from(swarmEdgesTable)
    .where(and(eq(swarmEdgesTable.m, missionId), isNull(swarmEdgesTable.removed)))
    .all();

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const threadPhase = new Map(threads.map((t) => [t.id, t.phase]));
  const segById = new Map(rawSegments.map((s) => [s.id, s]));

  // Active tool per working member from open current-generation segment tool facts.
  const activeToolByMember = new Map<string, string>();
  const latestPendingAt = new Map<string, number>();
  const memberByName = new Map(members.map((m) => [m.name, m]));
  const factCallsByNode = new Map<string, number>();
  const unattributedFactCallsByMember = new Map<string, number>();

  for (const f of toolFacts) {
    const seg = segById.get(f.segment);
    if (seg === undefined) continue;
    factCallsByNode.set(seg.node, (factCallsByNode.get(seg.node) ?? 0) + 1);
    if (isUnattributedSegmentNode(seg.node)) {
      unattributedFactCallsByMember.set(
        seg.member,
        (unattributedFactCallsByMember.get(seg.member) ?? 0) + 1,
      );
    }
    let parsed: { tool?: string; status?: string; started?: number; ended?: number | null };
    try {
      parsed = JSON.parse(f.payload) as { tool?: string; status?: string; started?: number; ended?: number | null };
    } catch {
      continue;
    }
    if (typeof parsed.tool !== "string" || parsed.tool.length === 0) continue;
    if (parsed.status !== "pending" || seg.ended !== null) continue;
    const member = memberByName.get(seg.member);
    if (member === undefined || member.state !== "working" || member.gen !== seg.gen) continue;
    const started = typeof parsed.started === "number" ? parsed.started : seg.started;
    const prev = latestPendingAt.get(member.name) ?? -1;
    if (started >= prev) {
      latestPendingAt.set(member.name, started);
      activeToolByMember.set(member.name, parsed.tool);
    }
  }

  // Realized work segments -> pure Kimi CPM via shared `@niwa-labs/niwa/surface/contract` helper.
  const workSegments: KimiSegmentInput[] = [];
  const roundsByNode = new Map<string, number>();
  const turnsByNode = new Map<string, number>();
  const callsByNode = new Map<string, number>();
  const roundsByMember = new Map<string, number>();
  const callsByMember = new Map<string, number>();
  const unattributedRoundsByMember = new Map<string, number>();
  const unattributedTurnsByMember = new Map<string, number>();
  const unattributedCallsByMember = new Map<string, number>();
  let segmentedCallsTotal = 0;

  for (const s of rawSegments) {
    const segRounds = Math.max(0, s.rounds);
    const segTurns = Math.max(0, s.turns);
    const segCalls = Math.max(0, s.calls);
    roundsByMember.set(s.member, (roundsByMember.get(s.member) ?? 0) + segRounds);
    callsByMember.set(s.member, (callsByMember.get(s.member) ?? 0) + segCalls);
    segmentedCallsTotal += segCalls;
    if (isUnattributedSegmentNode(s.node)) {
      unattributedRoundsByMember.set(
        s.member,
        (unattributedRoundsByMember.get(s.member) ?? 0) + segRounds,
      );
      unattributedTurnsByMember.set(
        s.member,
        (unattributedTurnsByMember.get(s.member) ?? 0) + segTurns,
      );
      unattributedCallsByMember.set(
        s.member,
        (unattributedCallsByMember.get(s.member) ?? 0) + segCalls,
      );
    }
    if (s.node.startsWith("__coord:") || s.node === "__unassigned") continue;

    roundsByNode.set(s.node, (roundsByNode.get(s.node) ?? 0) + Math.max(0, s.rounds));
    turnsByNode.set(s.node, (turnsByNode.get(s.node) ?? 0) + Math.max(0, s.turns));
    callsByNode.set(s.node, (callsByNode.get(s.node) ?? 0) + Math.max(0, s.calls));

    let preds: string[] = [];
    try {
      const p = JSON.parse(s.predecessors);
      if (Array.isArray(p)) preds = p.filter((x): x is string => typeof x === "string");
    } catch {
      preds = [];
    }
    const node = nodeById.get(s.node);
    const cov = s.coverage as KimiSegmentCoverage;
    const lowerBoundTurns = cov === "lower-bound" || cov === "none" ? (s.turns || s.rounds) : s.turns;
    workSegments.push({
      id: s.id,
      title: node?.title ?? s.node,
      owner: s.member,
      state: nodeStateToProgressState(node?.state),
      predecessors: preds,
      rounds: s.rounds,
      turns: lowerBoundTurns,
      toolCalls: s.calls,
      coverage: cov,
    });
  }

  const realizedCpm = computeKimiCpm(workSegments);

  const criticalNodeIds = new Set<string>();
  for (const lane of metrics.lanes) {
    if (lane.onCriticalPath) criticalNodeIds.add(lane.nodeId);
  }
  for (const seg of rawSegments) {
    if (realizedCpm.criticalSet.has(seg.id) && !seg.node.startsWith("__coord:") && seg.node !== "__unassigned") {
      criticalNodeIds.add(seg.node);
    }
  }

  let unit: ProgressSummary["unit"];
  let criticalSteps: number;
  let totalWork: number;
  let parallelism: number | null;
  let fallbackBottleneck: ProgressBottleneck | undefined;

  if (workSegments.length > 0) {
    unit = realizedCpm.unit;
    criticalSteps = realizedCpm.criticalSteps;
    totalWork = realizedCpm.totalWork;
    parallelism = realizedCpm.parallelism;
    fallbackBottleneck = realizedCpm.bottlenecks[0];
  } else if (metrics.lanes.length > 0) {
    const laneIds = new Set(metrics.lanes.map((l) => l.nodeId));
    const predsByNode = new Map<string, string[]>();
    for (const e of edges) {
      if (!laneIds.has(e.pred) || !laneIds.has(e.succ)) continue;
      const list = predsByNode.get(e.succ) ?? [];
      list.push(e.pred);
      predsByNode.set(e.succ, list);
    }
    const planSegments: KimiSegmentInput[] = metrics.lanes.map((lane) => ({
      id: lane.nodeId,
      title: lane.title,
      ...(lane.member ? { owner: lane.member } : {}),
      state: nodeStateToProgressState(lane.state, lane.waiting),
      predecessors: predsByNode.get(lane.nodeId) ?? [],
      steps: lane.weight > 0 ? lane.weight : 1,
    }));
    const planCpm = computeKimiCpm(planSegments, { preferredUnit: "steps" });
    unit = planCpm.unit;
    criticalSteps = planCpm.criticalSteps;
    totalWork = planCpm.totalWork;
    parallelism = planCpm.parallelism;
    fallbackBottleneck = planCpm.bottlenecks[0];
    if (criticalNodeIds.size === 0) {
      for (const id of planCpm.criticalSet) criticalNodeIds.add(id);
    }
  } else {
    unit = "rounds";
    criticalSteps = 0;
    totalWork = 0;
    parallelism = null;
  }

  const totalToolCalls = Math.max(metrics.toolCalls, realizedCpm.toolCalls, segmentedCallsTotal);
  const topBn = metrics.bottlenecks[0];
  const bottleneck: ProgressBottleneck | undefined =
    topBn !== undefined
      ? {
          id: topBn.nodeId,
          title: topBn.title,
          ...(topBn.member ? { owner: topBn.member } : {}),
        }
      : fallbackBottleneck;

  // Attribute live member working state and unattributed member calls/rounds to each
  // member's primary open assigned plan node when workers have not bound currentNodeId.
  // Segments created before assignment bind are recorded under `__coord:<member>` or
  // `__unassigned`; direct node-scoped work always remains attributed to its own node.
  const currentNodeByMember = new Map<string, string>();
  for (const m of members) {
    try {
      const parsed = JSON.parse(m.policy) as { currentNodeId?: unknown };
      if (typeof parsed.currentNodeId === "string" && parsed.currentNodeId.length > 0) {
        currentNodeByMember.set(m.name, parsed.currentNodeId);
      }
    } catch {
      // ignore malformed member policy
    }
  }
  interface PrimaryLane {
    readonly nodeId: string;
    readonly explicit: boolean;
    readonly rank: number;
  }
  const primaryRankByState = new Map<string, number>([
    ["running", 0],
    ["claimed", 1],
    ["ready", 2],
    ["blocked", 3],
    ["submitted", 4],
    ["draft", 5],
  ]);
  const primaryOpenByMember = new Map<string, PrimaryLane>();
  for (const lane of metrics.lanes) {
    const owner = lane.member ?? undefined;
    if (owner === undefined) continue;
    if (
      lane.state === "accepted" ||
      lane.state === "rejected" ||
      lane.state === "superseded" ||
      lane.state === "dropped"
    ) continue;
    const explicit = currentNodeByMember.get(owner) === lane.nodeId;
    const candidate: PrimaryLane = {
      nodeId: lane.nodeId,
      explicit,
      rank: primaryRankByState.get(lane.state) ?? Number.MAX_SAFE_INTEGER,
    };
    const existing = primaryOpenByMember.get(owner);
    if (
      existing === undefined ||
      (candidate.explicit && !existing.explicit) ||
      (candidate.explicit === existing.explicit && candidate.rank < existing.rank)
    ) {
      primaryOpenByMember.set(owner, candidate);
    }
  }

  // A closed node's self-reported credit already covers work that may still sit in the
  // member's unattributed segments; keep that excess from reappearing on the follow-up node.
  const closedCreditedExcessByMember = new Map<string, number>();
  for (const node of nodes) {
    if (
      node.owner === null ||
      (node.state !== "accepted" &&
        node.state !== "rejected" &&
        node.state !== "superseded" &&
        node.state !== "dropped")
    ) {
      continue;
    }
    const excess = Math.max(0, node.creditedRounds - (roundsByNode.get(node.id) ?? 0));
    if (excess > 0) {
      closedCreditedExcessByMember.set(
        node.owner,
        (closedCreditedExcessByMember.get(node.owner) ?? 0) + excess,
      );
    }
  }

  const laneToNode = (lane: (typeof metrics.lanes)[number]): ProgressNode => {
    const owner = lane.member ?? undefined;
    const member = owner !== undefined ? memberByName.get(owner) : undefined;
    const primary = owner !== undefined ? primaryOpenByMember.get(owner) : undefined;
    const isPrimaryForMember = owner !== undefined && primary?.nodeId === lane.nodeId;
    const explicitPrimary = isPrimaryForMember && primary?.explicit === true;
    const isCoordinator = member?.role === "coordinator";
    const coordinatorPrimaryAllowed =
      !isCoordinator ||
      explicitPrimary ||
      lane.state === "running" ||
      lane.state === "claimed" ||
      lane.state === "submitted";
    const fallbackAllowed = isPrimaryForMember && coordinatorPrimaryAllowed;
    const baseState = nodeStateToProgressState(lane.state, lane.waiting);
    const state: ProgressNodeState =
      baseState === "waiting" && fallbackAllowed && member?.state === "working" ? "active" : baseState;
    const nodeRow = nodeById.get(lane.nodeId);
    const fallbackRounds =
      fallbackAllowed && owner !== undefined
        ? unit === "turns"
          ? (unattributedTurnsByMember.get(owner) ?? 0)
          : Math.max(
              0,
              (unattributedRoundsByMember.get(owner) ?? 0) -
                (closedCreditedExcessByMember.get(owner) ?? 0),
            )
        : 0;
    const measuredRounds =
      (unit === "turns"
        ? (turnsByNode.get(lane.nodeId) ?? 0)
        : (roundsByNode.get(lane.nodeId) ?? 0)) + fallbackRounds;
    const rawNodeRounds =
      unit === "turns"
        ? measuredRounds
        : Math.max(measuredRounds, nodeRow?.creditedRounds ?? 0);
    const baseCalls = Math.max(callsByNode.get(lane.nodeId) ?? 0, factCallsByNode.get(lane.nodeId) ?? 0);
    const fallbackCalls =
      fallbackAllowed && owner !== undefined
        ? Math.max(
            unattributedCallsByMember.get(owner) ?? 0,
            unattributedFactCallsByMember.get(owner) ?? 0,
          )
        : 0;
    const nodeCalls = baseCalls + fallbackCalls;
    const activeTool = state === "active" && owner !== undefined ? activeToolByMember.get(owner) : undefined;
    const estRounds =
      nodeRow?.estimate !== null && nodeRow?.estimate !== undefined && nodeRow.estimate > 0
        ? nodeRow.estimate
        : undefined;
    const badge = (owner ?? lane.nodeId).trim().slice(0, 12);
    return {
      id: lane.nodeId,
      title: lane.title,
      ...(badge.length > 0 ? { badge } : {}),
      state,
      ...(criticalNodeIds.has(lane.nodeId) ? { critical: true } : {}),
      ...(rawNodeRounds > 0 ? { rounds: rawNodeRounds } : {}),
      ...(nodeCalls > 0 ? { toolCalls: nodeCalls } : {}),
      ...(estRounds !== undefined ? { estimatedRounds: estRounds, estimateSource: "plan" as const } : {}),
      ...(activeTool !== undefined ? { activeTool } : {}),
      ...(owner !== undefined ? { owner } : {}),
    };
  };

  let rawTree: ProgressNode[] = [];
  if (phases.length > 0 && metrics.lanes.length > 0) {
    const stageByPhase = new Map(metrics.stages.map((s) => [s.phase, s]));
    const assignedLaneIds = new Set<string>();
    const phaseNodes: ProgressNode[] = [];

    for (const phase of phases) {
      const phaseLanes = metrics.lanes.filter((l) => threadPhase.get(l.threadId) === phase.id);
      if (phaseLanes.length === 0) continue;
      for (const l of phaseLanes) assignedLaneIds.add(l.nodeId);

      const children = phaseLanes.map(laneToNode);
      const phaseRequired = phaseLanes.filter((l) => (nodeById.get(l.nodeId)?.required ?? 0) === 1);
      const phaseAccepted = phaseRequired.filter((l) => l.state === "accepted");
      const phaseRounds = children.reduce((sum, c) => sum + (c.rounds ?? 0), 0);
      const phaseCalls = children.reduce((sum, c) => sum + (c.toolCalls ?? 0), 0);
      const stage = stageByPhase.get(phase.id);
      const hasAnyPhaseEstimate = phaseLanes.some((l) => {
        const est = nodeById.get(l.nodeId)?.estimate;
        return est !== null && est !== undefined && est > 0;
      });
      const phaseEstimatedRounds =
        hasAnyPhaseEstimate && stage !== undefined && stage.baselineSpan > 0
          ? Math.round(stage.baselineSpan)
          : undefined;
      const hasFailed = children.some((c) => c.state === "failed");
      const hasBlocked = children.some((c) => c.state === "blocked");
      const hasActive = children.some((c) => c.state === "active");
      const state: ProgressNodeState = hasFailed
        ? "failed"
        : hasBlocked
          ? "blocked"
          : hasActive
            ? "active"
            : stage !== undefined
              ? stageStateToProgressState(stage.state)
              : children.every((c) => c.state === "done")
                ? "done"
                : "waiting";

      phaseNodes.push({
        id: phase.id,
        title: phase.title,
        state,
        ...(phaseRequired.length > 0 ? { done: phaseAccepted.length, total: phaseRequired.length } : {}),
        ...(children.some((c) => c.critical) ? { critical: true } : {}),
        ...(phaseRounds > 0 ? { rounds: phaseRounds } : {}),
        ...(phaseCalls > 0 ? { toolCalls: phaseCalls } : {}),
        ...(phaseEstimatedRounds !== undefined
          ? { estimatedRounds: phaseEstimatedRounds, estimateSource: "plan" as const }
          : {}),
        children,
      });
    }

    const orphanLanes = metrics.lanes.filter((l) => !assignedLaneIds.has(l.nodeId)).map(laneToNode);
    rawTree = [...phaseNodes, ...orphanLanes];
  } else if (metrics.lanes.length > 0) {
    rawTree = metrics.lanes.map(laneToNode);
  } else if (members.length > 0) {
    rawTree = members
      .filter((m) => m.state !== "killed")
      .map<ProgressNode>((m) => {
        const state = memberStateToProgressState(m.state);
        const mRounds = roundsByMember.get(m.name) ?? 0;
        const mCalls = callsByMember.get(m.name) ?? 0;
        const activeTool = state === "active" ? activeToolByMember.get(m.name) : undefined;
        return {
          id: m.name,
          title: m.name,
          badge: m.name.slice(0, 12),
          state,
          owner: m.name,
          ...(mRounds > 0 ? { rounds: mRounds } : {}),
          ...(mCalls > 0 ? { toolCalls: mCalls } : {}),
          ...(activeTool !== undefined ? { activeTool } : {}),
        };
      });
  }

  const summaryEstimatedRounds =
    metrics.baselineSpan !== null && metrics.baselineSpan > 0
      ? Math.round(metrics.baselineSpan)
      : undefined;

  return {
    unit,
    criticalSteps,
    totalWork,
    parallelism,
    ...(totalToolCalls > 0 ? { toolCalls: totalToolCalls } : {}),
    ...(summaryEstimatedRounds !== undefined
      ? { estimatedRounds: summaryEstimatedRounds, estimateSource: "plan" as const }
      : {}),
    ...(metrics.requiredNodes > 0 ? { done: metrics.acceptedNodes, total: metrics.requiredNodes } : {}),
    ...(bottleneck !== undefined ? { bottleneck } : {}),
    tree: boundProgressTree(rawTree, { mode: "owner" }),
  };
}

function buildSwarmMissionSurfaceRow(
  db: PluginDb,
  mission: typeof swarmMissionsTable.$inferSelect,
  now: number,
): SwarmMissionSurfaceRow {
  const latestRun = db.open
    ? db.client
        .select({ run: swarmRunsTable.run })
        .from(swarmRunsTable)
        .where(eq(swarmRunsTable.m, mission.id))
        .orderBy(desc(swarmRunsTable.epoch))
        .limit(1)
        .get()
    : undefined;
  const memberSessions = db.open
    ? (() => {
        const liveMembers = new Set(
          db.client
            .select({ id: swarmMembersTable.id, state: swarmMembersTable.state })
            .from(swarmMembersTable)
            .where(eq(swarmMembersTable.m, mission.id))
            .all()
            .filter((row) => row.state !== "killed")
            .map((row) => row.id),
        );
        return [
          ...new Set(
            db.client
              .select({ member: swarmGenerationsTable.member, session: swarmGenerationsTable.session })
              .from(swarmGenerationsTable)
              .where(and(eq(swarmGenerationsTable.m, mission.id), eq(swarmGenerationsTable.isCurrent, 1)))
              .all()
              .filter(
                (row) =>
                  liveMembers.has(row.member) &&
                  typeof row.session === "string" &&
                  row.session.length > 0,
              )
              .map((row) => row.session!),
          ),
        ];
      })()
    : [];
  const baseRow = buildMissionRow(db, mission, now);
  const badge =
    baseRow.badge !== undefined && baseRow.badge.trim().length > 0
      ? baseRow.badge
      : fallbackMissionBadge(baseRow.title);
  return {
    ...baseRow,
    ...(badge === undefined ? {} : { badge }),
    surfaceProgress: buildSwarmProgressSummary(db, mission.id, now),
    ...(latestRun === undefined ? {} : { run: latestRun.run }),
    memberSessions,
  };
}

/** Build the Swarm domain Sources, Glance Slices, and trusted `UiModule` manifest. */
export function createSwarmSurface(deps: {
  readonly db: PluginDb;
  readonly now: () => number;
}): {
  readonly missionsSource: Source<string, SwarmMissionSurfaceRow, SwarmMissionSafeRow>;
  readonly decisionsSource: Source<string, SwarmDecisionSurfaceRow, SwarmDecisionSafeRow>;
  readonly stallsSource: Source<string, SwarmStallSurfaceRow, SwarmStallSafeRow>;
  readonly sources: readonly Source<any, any, any>[];
  readonly slices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
} {
  const { db, now } = deps;

  // -------------------------------------------------------------------------
  // 1. `swarm.missions`: mission rows keyed by mission id
  // -------------------------------------------------------------------------
  const missionsSource = defineSource<string, SwarmMissionSurfaceRow, SwarmMissionSafeRow>({
    id: "swarm.missions",
    warmPartitions: ["default"],
    key: (row) => row.mission,
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      let needsReset = false;
      for (const record of commit.records) {
        if (record.type.startsWith("swarm.")) {
          const mission = (record.data as { readonly mission?: unknown } | undefined)?.mission;
          if (typeof mission === "string" && mission.length > 0) {
            if (!keys.includes(mission)) keys.push(mission);
          } else {
            needsReset = true;
          }
          continue;
        }
        if (REQUEST_OUTCOME_TYPES.has(record.type) && db.open) {
          const reqId = (record.data as { readonly id?: unknown } | undefined)?.id;
          if (typeof reqId === "string" && reqId.length > 0) {
            const dec = db.client
              .select({ m: swarmDecisionsTable.m })
              .from(swarmDecisionsTable)
              .where(eq(swarmDecisionsTable.request, reqId))
              .get();
            if (dec !== undefined && !keys.includes(dec.m)) {
              keys.push(dec.m);
            }
          }
        }
      }
      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.length > 0 ? [{ kind: "keys", keys }] : [];
    },
    snapshot(_partition, at) {
      if (!db.open) {
        return { rows: [], rev: "swarm:missions:closed", observedAt: at.at };
      }
      const raw = db.client
        .select()
        .from(swarmMissionsTable)
        .orderBy(desc(swarmMissionsTable.updated), asc(swarmMissionsTable.id))
        .all();
      const rows = raw.map((m) => buildSwarmMissionSurfaceRow(db, m, at.at));
      const maxRev = raw.reduce((acc, r) => Math.max(acc, r.rev), 0);
      return {
        rows,
        rev: `swarm:missions:${String(at.seq)}:${String(maxRev)}:${String(rows.length)}`,
        observedAt: at.at,
      };
    },
    lookup(keys, at) {
      if (!db.open || keys.length === 0) {
        return { rows: [], rev: `swarm:missions:${String(at.seq)}`, observedAt: at.at };
      }
      const uniqueIds = [...new Set(keys)];
      const raw = db.client
        .select()
        .from(swarmMissionsTable)
        .where(inArray(swarmMissionsTable.id, uniqueIds))
        .all();
      const rows = raw.map((m) => buildSwarmMissionSurfaceRow(db, m, at.at));
      const maxRev = raw.reduce((acc, r) => Math.max(acc, r.rev), 0);
      return {
        rows,
        rev: `swarm:missions:${String(at.seq)}:${String(maxRev)}`,
        observedAt: at.at,
      };
    },
    visible(auth: ReadContext, row: SwarmMissionSurfaceRow): SwarmMissionSafeRow | null {
      if (!canViewMission(db, auth, row.mission, now())) return null;
      if (auth.audience === "publicLine") {
        return {
          ...row,
          title: "Сворм",
          badge: undefined,
          line: undefined,
          project: { id: row.project.id, label: "Проект" },
          progress: {
            ...row.progress,
            bottleneck: row.progress.bottleneck
              ? {
                  ...row.progress.bottleneck,
                  title: "Узкое место",
                  member: null,
                  reason: undefined,
                }
              : null,
          },
          surfaceProgress: redactProgressForAudience(row.surfaceProgress, "publicLine"),
          run: undefined,
          memberSessions: [],
          redacted: true,
        };
      }
      if (auth.audience === "model") {
        return {
          ...row,
          surfaceProgress: redactProgressForAudience(row.surfaceProgress, "model"),
          redacted: false,
        };
      }
      return { ...row, redacted: false };
    },
    inScope(scope: ResolvedScope, row: SwarmMissionSafeRow): boolean {
      if (scope.kind === "empty") return false;
      if (scope.kind === "project" && scope.root !== undefined) {
        return row.project.id === scope.root;
      }
      return true;
    },
  });

  const missionsSlice = defineSlice<SwarmMissionSafeRow>({
    id: "swarm.missions",
    source: missionsSource,
    title: "Свормы",
    more: target.screen("swarm.missions"),
    scopeMode: "project",
    globalUrgent: true,
    project(row): Item {
      const severity: Item["severity"] =
        row.state === "failed"
          ? "urgent"
          : row.attention && (row.state === "running" || row.state === "draining")
            ? "act"
            : row.state === "running" || row.state === "creating" || row.state === "draining"
              ? "notice"
              : row.state === "paused"
                ? "info"
                : "quiet";

      const measures: Measure[] = [
        { kind: "count", value: row.activeWorkers, label: "activeWorkers" },
        {
          kind: "count",
          value: row.progress.acceptedNodes ?? 0,
          ...(row.progress.requiredNodes === undefined ? {} : { total: row.progress.requiredNodes }),
          label: "nodes",
        },
        ...(!row.redacted && row.created > 0
          ? [{ kind: "time" as const, at: row.created, meaning: "since" as const }]
          : []),
      ];

      const bn = row.progress.bottleneck;
      if (bn !== null && bn !== undefined) {
        const bnName = row.redacted
          ? "bottleneck"
          : bn.member
            ? `bottleneck: @${bn.member} · ${bn.title}`
            : `bottleneck: ${bn.title}`;
        measures.push({
          kind: "phase",
          name: bnName,
          ...(row.progress.acceptedNodes !== undefined ? { step: row.progress.acceptedNodes } : {}),
          ...(row.progress.requiredNodes !== undefined && row.progress.requiredNodes > 0
            ? { total: row.progress.requiredNodes }
            : {}),
        });
      }

      const short = row.redacted
        ? `Сворм · ${String(row.activeWorkers)} акт.`
        : `${row.title.slice(0, 40)} · ${String(row.activeWorkers)} акт.`;
      const subtitle = row.redacted ? undefined : (row.line ?? `${row.project.label} · ${row.state}`);
      const commands =
        row.state === "paused"
          ? ["swarm.resume", "swarm.cancel"]
          : row.state === "failed"
            ? ["swarm.resume"]
            : row.state === "running" || row.state === "creating"
              ? ["swarm.pause", "swarm.cancel"]
              : [];

      const related: readonly Ref[] | undefined =
        !row.redacted && row.memberSessions.length > 0
          ? row.memberSessions.map((id) => ({ kind: "session", id }))
          : undefined;

      return {
        id: `swarm-mission/${row.mission}`,
        subject: { kind: "mission", id: row.mission },
        severity,
        short,
        title: row.title,
        ...(row.redacted || row.badge === undefined ? {} : { badge: row.badge }),
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "system",
        measures,
        progress: row.surfaceProgress,
        open: target.entity("mission", row.mission),
        commands,
        ...(related === undefined ? {} : { related }),
        ...(row.redacted || row.run === undefined ? {} : { run: row.run }),
        root: row.project.id,
        sortAt: row.updated,
      };
    },
  });

  // -------------------------------------------------------------------------
  // 2. `swarm.decisions`: open decisions sharing canonical `request:<id>` key
  // -------------------------------------------------------------------------
  const decisionsSource = defineSource<string, SwarmDecisionSurfaceRow, SwarmDecisionSafeRow>({
    id: "swarm.decisions",
    warmPartitions: ["default"],
    key: (row) => decisionCompositeKey(row.m, row.id),
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      let needsReset = false;

      for (const record of commit.records) {
        if (record.type === "swarm.decision-changed") {
          const data = record.data as { readonly mission?: unknown; readonly id?: unknown } | undefined;
          if (
            typeof data?.mission === "string" &&
            data.mission.length > 0 &&
            typeof data?.id === "string" &&
            data.id.length > 0
          ) {
            const k = decisionCompositeKey(data.mission, data.id);
            if (!keys.includes(k)) keys.push(k);
          } else {
            needsReset = true;
          }
          continue;
        }

        if (REQUEST_OUTCOME_TYPES.has(record.type)) {
          const reqId = (record.data as { readonly id?: unknown } | undefined)?.id;
          if (typeof reqId !== "string" || reqId.length === 0 || !db.open) {
            needsReset = true;
            continue;
          }
          const dec = db.client
            .select({ m: swarmDecisionsTable.m, id: swarmDecisionsTable.id })
            .from(swarmDecisionsTable)
            .where(eq(swarmDecisionsTable.request, reqId))
            .get();
          if (dec !== undefined) {
            const k = decisionCompositeKey(dec.m, dec.id);
            if (!keys.includes(k)) keys.push(k);
          }
          continue;
        }

        if (record.type === "swarm.closed" && db.open) {
          const mission = (record.data as { readonly mission?: unknown } | undefined)?.mission;
          if (typeof mission === "string" && mission.length > 0) {
            const decs = db.client
              .select({ m: swarmDecisionsTable.m, id: swarmDecisionsTable.id })
              .from(swarmDecisionsTable)
              .where(eq(swarmDecisionsTable.m, mission))
              .all();
            for (const dec of decs) {
              const k = decisionCompositeKey(dec.m, dec.id);
              if (!keys.includes(k)) keys.push(k);
            }
          }
        }
      }

      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.length > 0 ? [{ kind: "keys", keys }] : [];
    },
    snapshot(_partition, at) {
      if (!db.open) {
        return { rows: [], rev: "swarm:decisions:closed", observedAt: at.at };
      }
      const openRows = db.client
        .select()
        .from(swarmDecisionsTable)
        .where(eq(swarmDecisionsTable.state, "open"))
        .orderBy(desc(swarmDecisionsTable.created), asc(swarmDecisionsTable.id))
        .all();
      const meta = loadMissionMetaMap(
        db,
        openRows.map((d) => d.m),
      );
      const rows: SwarmDecisionSurfaceRow[] = [];
      for (const d of openRows) {
        const mInfo = meta.get(d.m);
        if (mInfo === undefined) continue;
        let options: DecisionOption[] = [];
        try {
          options = JSON.parse(d.options) as DecisionOption[];
        } catch {
          options = [];
        }
        rows.push({
          m: d.m,
          id: d.id,
          request: d.request,
          node: d.node,
          question: d.question,
          options,
          state: d.state as SwarmDecisionSurfaceRow["state"],
          deadline: d.deadline,
          created: d.created,
          rootId: mInfo.rootId,
          missionTitle: mInfo.title,
        });
      }
      return {
        rows,
        rev: `swarm:decisions:${String(at.seq)}:${String(rows.length)}`,
        observedAt: at.at,
      };
    },
    lookup(keys, at) {
      if (!db.open || keys.length === 0) {
        return { rows: [], rev: `swarm:decisions:${String(at.seq)}`, observedAt: at.at };
      }
      const parsedKeys = keys
        .map(parseCompositeKey)
        .filter((k): k is { readonly mission: string; readonly suffix: string } => k !== null);
      if (parsedKeys.length === 0) {
        return { rows: [], rev: `swarm:decisions:${String(at.seq)}`, observedAt: at.at };
      }
      const meta = loadMissionMetaMap(
        db,
        parsedKeys.map((k) => k.mission),
      );
      const rows: SwarmDecisionSurfaceRow[] = [];
      for (const { mission, suffix: id } of parsedKeys) {
        const d = db.client
          .select()
          .from(swarmDecisionsTable)
          .where(and(eq(swarmDecisionsTable.m, mission), eq(swarmDecisionsTable.id, id)))
          .get();
        if (d === undefined || d.state !== "open") continue;
        const mInfo = meta.get(d.m);
        if (mInfo === undefined) continue;
        let options: DecisionOption[] = [];
        try {
          options = JSON.parse(d.options) as DecisionOption[];
        } catch {
          options = [];
        }
        rows.push({
          m: d.m,
          id: d.id,
          request: d.request,
          node: d.node,
          question: d.question,
          options,
          state: "open",
          deadline: d.deadline,
          created: d.created,
          rootId: mInfo.rootId,
          missionTitle: mInfo.title,
        });
      }
      return {
        rows,
        rev: `swarm:decisions:${String(at.seq)}`,
        observedAt: at.at,
      };
    },
    visible(auth: ReadContext, row: SwarmDecisionSurfaceRow): SwarmDecisionSafeRow | null {
      if (!canViewMission(db, auth, row.m, now())) return null;
      if (auth.audience === "publicLine") {
        return {
          ...row,
          question: "Решение сворма",
          node: null,
          options: [],
          missionTitle: "Сворм",
          redacted: true,
        };
      }
      return { ...row, redacted: false };
    },
    inScope(scope: ResolvedScope, row: SwarmDecisionSafeRow): boolean {
      if (scope.kind === "empty") return false;
      if (scope.kind === "project" && scope.root !== undefined) {
        return row.rootId === scope.root;
      }
      return true;
    },
    nextChangeAt(row, curNow) {
      return nextDeadlineChangeAt(row.deadline, curNow);
    },
  });

  const decisionsSlice = defineSlice<SwarmDecisionSafeRow>({
    id: "swarm.decisions",
    source: decisionsSource,
    title: "Решения свормов",
    more: target.screen("swarm.missions"),
    scopeMode: "project",
    globalUrgent: true,
    project(row, ctx): Item {
      const urgent = row.deadline !== null && row.deadline - ctx.now <= URGENT_DEADLINE_WINDOW_MS;
      const measures: Measure[] = [];
      if (row.deadline !== null) {
        measures.push({ kind: "time", at: row.deadline, meaning: "due", label: "deadline" });
      }
      if (!row.redacted && row.options.length > 0) {
        measures.push({ kind: "count", value: row.options.length, label: "options" });
      }
      const nextChangeAt = nextDeadlineChangeAt(row.deadline, ctx.now);
      const subtitle = row.redacted
        ? undefined
        : row.node !== null
          ? `${row.missionTitle} · ${row.node}`
          : row.missionTitle;

      return {
        id: `swarm-decision/${row.m}/${row.id}`,
        subject: row.request ? { kind: "request", id: row.request } : { kind: "mission", id: row.m },
        decisionKey: swarmDecisionKey(row.m, row.id, row.request),
        related: [{ kind: "mission", id: row.m }],
        severity: urgent ? "urgent" : "act",
        short: row.redacted ? "Решение сворма" : row.question.slice(0, 60),
        title: row.question,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "agent",
        measures,
        open: target.entity("mission", row.m, { section: "decisions" }),
        commands: row.request ? ["request.answer", "request.cancel"] : [],
        root: row.rootId,
        sortAt: row.deadline ?? row.created,
        ...(nextChangeAt === undefined ? {} : { nextChangeAt }),
      };
    },
  });

  // -------------------------------------------------------------------------
  // 3. `swarm.stalls`: open incidents & active stalls/circular waits
  // -------------------------------------------------------------------------
  const knownStallKeysByMission = new Map<string, Set<string>>();

  const stallsSource = defineSource<string, SwarmStallSurfaceRow, SwarmStallSafeRow>({
    id: "swarm.stalls",
    warmPartitions: ["default"],
    key: (row) => row.key,
    affected(commit: Commit): readonly Change<string>[] {
      const affectedMissions = new Set<string>();
      const explicitKeys = new Set<string>();
      let needsReset = false;

      for (const record of commit.records) {
        if (!record.type.startsWith("swarm.")) continue;
        const data = record.data as
          | {
              readonly mission?: unknown;
              readonly key?: unknown;
              readonly member?: unknown;
              readonly node?: unknown;
            }
          | undefined;
        if (typeof data?.mission !== "string" || data.mission.length === 0) {
          needsReset = true;
          continue;
        }
        const mission = data.mission;
        affectedMissions.add(mission);

        if (record.type === "swarm.incident-changed" && typeof data.key === "string" && data.key.length > 0) {
          explicitKeys.add(`${mission}:${data.key}`);
        } else if (record.type === "swarm.member-changed" && typeof data.member === "string" && data.member.length > 0) {
          explicitKeys.add(`${mission}:member:${data.member}`);
        } else if (record.type === "swarm.node-changed" && typeof data.node === "string" && data.node.length > 0) {
          explicitKeys.add(`${mission}:failure:${data.node}`);
        }
      }

      if (needsReset) return [{ kind: "reset", partition: "default" }];
      if (affectedMissions.size === 0) return [];

      const keys = new Set<string>(explicitKeys);
      const meta = db.open ? loadMissionMetaMap(db, [...affectedMissions]) : new Map();
      const curNow = now();

      for (const mission of affectedMissions) {
        const known = knownStallKeysByMission.get(mission);
        if (known !== undefined) {
          for (const k of known) keys.add(k);
        }
        const mInfo = meta.get(mission);
        if (db.open && mInfo !== undefined) {
          for (const stall of collectMissionStalls(db, mission, mInfo, curNow)) {
            keys.add(stall.key);
          }
        }
      }

      return keys.size > 0 ? [{ kind: "keys", keys: [...keys] }] : [];
    },
    snapshot(_partition, at) {
      knownStallKeysByMission.clear();
      if (!db.open) {
        return { rows: [], rev: "swarm:stalls:closed", observedAt: at.at };
      }
      const meta = loadMissionMetaMap(db);
      const rows: SwarmStallSurfaceRow[] = [];
      for (const [missionId, mInfo] of meta) {
        const stalls = collectMissionStalls(db, missionId, mInfo, at.at);
        if (stalls.length > 0) {
          knownStallKeysByMission.set(missionId, new Set(stalls.map((s) => s.key)));
          rows.push(...stalls);
        }
      }
      rows.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));
      return {
        rows,
        rev: `swarm:stalls:${String(at.seq)}:${String(rows.length)}`,
        observedAt: at.at,
      };
    },
    lookup(keys, at) {
      if (!db.open || keys.length === 0) {
        return { rows: [], rev: `swarm:stalls:${String(at.seq)}`, observedAt: at.at };
      }
      const requested = new Set(keys);
      const missions = new Set<string>();
      for (const k of keys) {
        const parsed = parseCompositeKey(k);
        if (parsed !== null) missions.add(parsed.mission);
      }
      const meta = loadMissionMetaMap(db, [...missions]);
      const rows: SwarmStallSurfaceRow[] = [];
      for (const missionId of missions) {
        const mInfo = meta.get(missionId);
        if (mInfo === undefined) {
          knownStallKeysByMission.delete(missionId);
          continue;
        }
        const stalls = collectMissionStalls(db, missionId, mInfo, at.at);
        if (stalls.length > 0) {
          knownStallKeysByMission.set(missionId, new Set(stalls.map((s) => s.key)));
        } else {
          knownStallKeysByMission.delete(missionId);
        }
        for (const s of stalls) {
          if (requested.has(s.key)) rows.push(s);
        }
      }
      return {
        rows,
        rev: `swarm:stalls:${String(at.seq)}`,
        observedAt: at.at,
      };
    },
    visible(auth: ReadContext, row: SwarmStallSurfaceRow): SwarmStallSafeRow | null {
      if (!canViewMission(db, auth, row.mission, now())) return null;
      if (auth.audience === "publicLine") {
        return {
          ...row,
          title: row.kind === "circular-wait" ? "Взаимная блокировка сворма" : "Простой сворма",
          detail: "",
          member: undefined,
          nodeId: undefined,
          missionTitle: "Сворм",
          redacted: true,
        };
      }
      return { ...row, redacted: false };
    },
    inScope(scope: ResolvedScope, row: SwarmStallSafeRow): boolean {
      if (scope.kind === "empty") return false;
      if (scope.kind === "project" && scope.root !== undefined) {
        return row.rootId === scope.root;
      }
      return true;
    },
  });

  const stallsSlice = defineSlice<SwarmStallSafeRow>({
    id: "swarm.stalls",
    source: stallsSource,
    title: "Простои и сбои свормов",
    more: target.screen("swarm.missions"),
    scopeMode: "project",
    globalUrgent: true,
    project(row): Item {
      const measures: Measure[] = [];
      if (row.at > 0) {
        measures.push({ kind: "time", at: row.at, meaning: "since", label: "stalled" });
      }
      if (row.alertCount !== undefined && row.alertCount > 0) {
        measures.push({ kind: "count", value: row.alertCount, label: "alerts" });
      }
      const subtitle = row.redacted
        ? undefined
        : row.detail.length > 0
          ? `${row.missionTitle} · ${row.detail}`
          : row.missionTitle;

      return {
        id: `swarm-stall/${row.key}`,
        subject: { kind: "mission", id: row.mission },
        severity: row.severity,
        short: row.redacted ? "Простой сворма" : row.title.slice(0, 60),
        title: row.title,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "system",
        measures,
        open: target.entity("mission", row.mission),
        commands: ["swarm.pause", "swarm.cancel"],
        root: row.rootId,
        sortAt: row.at,
      };
    },
  });

  return {
    missionsSource,
    decisionsSource,
    stallsSource,
    sources: [missionsSource, decisionsSource, stallsSource],
    slices: [missionsSlice, decisionsSlice, stallsSlice],
    uiModule: swarmUiModule(),
  };
}

/** Static trusted `UiModule` manifest for `@niwa-labs/niwa-swarm`. */
export function swarmUiModule(): UiModule {
  return defineUiModule({
    id: "swarm",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "swarm.missions",
        title: "Свормы",
        params: z.object({
          projectId: z.string().min(1).optional(),
          launch: z.boolean().optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["swarm.launch", "swarm.list", "swarm.presets", "swarm.preflight"],
        description: "Список свормов, переключение миссий и запуск в 1 клик",
      },
      {
        id: "swarm.mission",
        title: "Сворм",
        owns: "mission",
        params: z.object({
          id: z.string().min(1),
          tab: z.string().optional(),
          member: z.string().optional(),
          rev: z.string().optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: [
          "swarm.pause",
          "swarm.resume",
          "swarm.cancel",
          "swarm.post",
          "swarm.steer",
          "swarm.interrupt",
          "swarm.model",
          "swarm.kill",
          "swarm.land",
        ],
        description: "Студия сворма: сцена маскотов, критический путь, итоги, воркеры, доска и решения",
      },
    ],
  });
}
