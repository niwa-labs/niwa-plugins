import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import type { SwarmActor } from "./acl.ts";
import { listExternalVisibleMissions } from "./external.ts";
import {
  DEFAULT_PAGE_LIMIT,
  RETRIEVAL_POINTERS,
  SNAPSHOT_PREVIEW_COMPACT,
  SNAPSHOT_PREVIEW_FULL,
  MAX_PAGE_LIMIT,
  SwarmDeniedError,
  openBoardPath,
} from "./contracts.ts";
import type {
  ActivityEvent,
  CaptureView,
  ChannelView,
  DecisionOption,
  DecisionView,
  EvidenceEntry,
  Goal,
  MissionBudget,
  MissionRow,
  MissionState,
  WorkspaceMode,
  WorkspaceView,
} from "./contracts.ts";
import {
  swarmCapturesTable,
  swarmChannelsTable,
  swarmCommandsTable,
  swarmDecisionsTable,
  swarmEdgesTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPhasesTable,
  swarmPostsTable,
  swarmProjectionTable,
  swarmSubscriptionsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { buildThreadViews, toNodeView } from "./graph.ts";
import { computeMetricsSnapshot } from "./metrics.ts";
import { deriveAttentionItems } from "./monitor.ts";
import { workspaceRefCount } from "./workspace.ts";

/** Budget persisted on the mission policy (`small`/`medium`/`large`), when one was chosen at launch. */
export function missionBudget(
  mission: typeof swarmMissionsTable.$inferSelect,
): MissionBudget | undefined {
  try {
    const b = (JSON.parse(mission.policy) as { budget?: unknown }).budget;
    return b === "small" || b === "medium" || b === "large" ? b : undefined;
  } catch {
    return undefined;
  }
}

export function buildMissionRow(
  db: PluginDb,
  mission: typeof swarmMissionsTable.$inferSelect,
  now: number,
): MissionRow {
  const goal = JSON.parse(mission.goal) as Goal;
  const metrics = computeMetricsSnapshot(db, mission.id, now);
  const attentionItems = deriveAttentionItems(db, mission.id);

  return {
    mission: mission.id,
    title: goal.title,
    ...(goal.badge === undefined ? {} : { badge: goal.badge }),
    ...(goal.line === undefined ? {} : { line: goal.line }),
    project: {
      id: mission.rootId,
      label: mission.rootLabel,
    },
    state: mission.state as MissionState,
    activeWorkers: metrics.activeWorkers,
    progress: {
      fraction: metrics.forecastFraction,
      planRev: metrics.planRev,
      unit: metrics.unit,
      criticalSteps: metrics.criticalSteps,
      totalWork: metrics.totalWork,
      toolCalls: metrics.toolCalls,
      parallelism: metrics.parallelism,
      activeWorkers: metrics.activeWorkers,
      acceptedNodes: metrics.acceptedNodes,
      requiredNodes: metrics.requiredNodes,
      bottleneck: metrics.bottlenecks[0] ?? null,
    },
    attention: attentionItems.length > 0,
    attentionCount: attentionItems.length,
    updated: mission.updated,
    created: mission.created,
    rev: mission.rev,
    open_board: openBoardPath(mission.id),
    ...(missionBudget(mission) === undefined ? {} : { budget: missionBudget(mission)! }),
  };
}

/** List Swarm missions visible to the caller, ordered by updated DESC, id ASC (Section 3.9). */
export function listMissions(params: {
  db: PluginDb;
  actor: SwarmActor;
  states?: readonly MissionState[];
  projectId?: string;
  cursor?: string;
  limit?: number;
  now: number;
}): { items: MissionRow[]; next?: string; asOf: number; rev: number } {
  const { db, actor, states, projectId, cursor, now } = params;
  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, params.limit ?? DEFAULT_PAGE_LIMIT));

  let rows = db.client
    .select()
    .from(swarmMissionsTable)
    .orderBy(desc(swarmMissionsTable.updated), asc(swarmMissionsTable.id))
    .all();

  if (actor.kind === "member") {
    rows = rows.filter((r) => r.id === actor.mission);
  } else if (actor.kind === "external") {
    const visible = listExternalVisibleMissions(db, actor.principalId, now);
    rows = rows.filter((r) => visible.has(r.id));
  }

  if (states !== undefined && states.length > 0) {
    const set = new Set<string>(states);
    rows = rows.filter((r) => set.has(r.state));
  }
  if (projectId !== undefined) {
    rows = rows.filter((r) => r.rootId === projectId);
  }

  let offset = 0;
  if (cursor !== undefined) {
    const parsed = Number(cursor);
    if (Number.isInteger(parsed) && parsed >= 0) offset = parsed;
  }

  const slice = rows.slice(offset, offset + limit);
  const hasMore = offset + limit < rows.length;
  const maxRev = rows.reduce((m, r) => Math.max(m, r.rev), 0);

  return {
    items: slice.map((r) => buildMissionRow(db, r, now)),
    ...(hasMore ? { next: String(offset + limit) } : {}),
    asOf: now,
    rev: maxRev,
  };
}

/** Build bounded `swarm.snapshot` overview for Studio & external clients (Section 3.9 & 4.2). */
export function buildMissionSnapshot(
  db: PluginDb,
  missionId: string,
  now: number,
  detail: "compact" | "full" = "compact",
) {
  const cap = detail === "full" ? SNAPSHOT_PREVIEW_FULL : SNAPSHOT_PREVIEW_COMPACT;
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const row = buildMissionRow(db, mission, now);
  const goal = JSON.parse(mission.goal) as Goal;
  const metrics = computeMetricsSnapshot(db, missionId, now);
  const allThreads = buildThreadViews(db, missionId);
  const allAttention = deriveAttentionItems(db, missionId);

  const phases = db.client
    .select()
    .from(swarmPhasesTable)
    .where(eq(swarmPhasesTable.m, missionId))
    .orderBy(asc(swarmPhasesTable.ordinal), asc(swarmPhasesTable.id))
    .all();

  const activeStageIdx = metrics.stages.findIndex((s) => s.state === "active" || s.state === "waiting");
  const doneCount = metrics.stages.filter((s) => s.state === "done").length;
  const phaseIndex =
    phases.length === 0
      ? 0
      : activeStageIdx >= 0
        ? activeStageIdx + 1
        : Math.min(phases.length, doneCount || 1);
  const currentPhaseTitle =
    phases.length === 0
      ? "Planning"
      : (phases[Math.max(0, phaseIndex - 1)]?.title ?? phases[0]!.title);

  // Channels preview
  const chRows = db.client
    .select()
    .from(swarmChannelsTable)
    .where(eq(swarmChannelsTable.m, missionId))
    .orderBy(asc(swarmChannelsTable.name))
    .all();
  const subRows = db.client
    .select()
    .from(swarmSubscriptionsTable)
    .where(and(eq(swarmSubscriptionsTable.m, missionId), isNull(swarmSubscriptionsTable.toSeq)))
    .all();
  const subsByCh = new Map<string, string[]>();
  for (const s of subRows) {
    const list = subsByCh.get(s.channel) ?? [];
    list.push(s.member);
    subsByCh.set(s.channel, list);
  }
  const channelsPreview: ChannelView[] = chRows.slice(0, cap).map((c) => ({
    name: c.name,
    state: c.state as "active" | "archived",
    creator: c.creator,
    subscribers: (subsByCh.get(c.name) ?? []).sort(),
    rev: c.rev,
  }));

  // Decisions preview
  const decRows = db.client
    .select()
    .from(swarmDecisionsTable)
    .where(eq(swarmDecisionsTable.m, missionId))
    .orderBy(desc(swarmDecisionsTable.created))
    .all();
  const decisionsPreview: DecisionView[] = decRows.slice(0, cap).map((d) => ({
    id: d.id,
    request: d.request,
    node: d.node,
    question: d.question,
    questionRef: d.questionRef,
    options: JSON.parse(d.options) as DecisionOption[],
    state: d.state as DecisionView["state"],
    answerRef: d.answerRef,
    ...(d.answerJson !== null ? { answer: JSON.parse(d.answerJson) } : {}),
    deadline: d.deadline,
    created: d.created,
  }));

  // Workspaces preview
  const wsRows = db.client
    .select()
    .from(swarmWorkspacesTable)
    .where(eq(swarmWorkspacesTable.m, missionId))
    .all();
  const workspacesPreview: WorkspaceView[] = wsRows.slice(0, cap).map((w) => ({
    id: w.id,
    mode: w.mode as WorkspaceMode,
    base: w.base,
    treeId: w.treeId,
    cacheId: w.cacheId,
    state: w.state as WorkspaceView["state"],
    refCount: workspaceRefCount(db, missionId, w.id),
    landedRef: w.landedRef,
  }));

  // Captures count for section rev
  const capRows = db.client
    .select()
    .from(swarmCapturesTable)
    .where(eq(swarmCapturesTable.m, missionId))
    .all();

  const projRow = db.client
    .select()
    .from(swarmProjectionTable)
    .where(eq(swarmProjectionTable.source, "journal"))
    .get();
  const journalSeq = projRow?.journalSeq ?? 0;

  return {
    ...row,
    goal,
    phase: {
      index: phaseIndex,
      total: phases.length,
      title: currentPhaseTitle,
    },
    boardSeq: mission.boardSeq,
    journalSeq,
    sectionRevs: {
      overview: mission.rev,
      roster: mission.rev,
      board: mission.boardSeq,
      plan: mission.planRev,
      metrics: mission.planRev + metrics.toolCalls + metrics.criticalSteps,
      reel: capRows.length,
      decisions: decRows.length,
    },
    metrics,
    threadsPreview: allThreads.slice(0, cap),
    attentionPreview: allAttention.slice(0, cap),
    channelsPreview,
    decisionsPreview,
    workspacesPreview,
    nextBySection: {
      threads: allThreads.length > cap ? String(cap) : null,
      attention: allAttention.length > cap ? String(cap) : null,
      decisions: decRows.length > cap ? String(cap) : null,
    },
    pointers: RETRIEVAL_POINTERS,
  };
}

export function listActivityView(params: {
  db: PluginDb;
  missionId: string;
  member?: string;
  node?: string;
  after?: number;
  cursor?: string;
  limit?: number;
  now: number;
}): { items: ActivityEvent[]; next?: string; asOf: number; rev: number } {
  const { db, missionId, member, node, after, cursor, now } = params;
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, params.limit ?? DEFAULT_PAGE_LIMIT));
  const events: ActivityEvent[] = [];

  const posts = db.client
    .select()
    .from(swarmPostsTable)
    .where(eq(swarmPostsTable.m, missionId))
    .orderBy(desc(swarmPostsTable.seq))
    .all();
  for (const p of posts) {
    if (member && p.author !== member) continue;
    if (after !== undefined && p.created <= after) continue;
    events.push({
      id: `post:${p.seq}`,
      kind: `post:${p.kind}`,
      member: p.authorKind === "member" ? p.author : null,
      node: null,
      summary: `#${p.seq} [${p.channel}] ${p.author}: ${p.preview}`.slice(0, 300),
      ref: p.bodyRef,
      at: p.created,
    });
  }

  const cmds = db.client
    .select()
    .from(swarmCommandsTable)
    .where(eq(swarmCommandsTable.m, missionId))
    .orderBy(desc(swarmCommandsTable.due))
    .all();
  for (const c of cmds) {
    if (member && c.member !== member) continue;
    if (after !== undefined && c.due <= after) continue;
    events.push({
      id: `cmd:${c.id}`,
      kind: `command:${c.kind}`,
      member: c.member,
      node: null,
      summary: `${c.kind} (${c.state})${c.member ? ` for ${c.member}` : ""}`,
      ...(c.resultRef ? { ref: c.resultRef } : {}),
      at: c.due,
    });
  }

  if (node !== undefined) {
    const nRow = db.client
      .select()
      .from(swarmNodesTable)
      .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, node)))
      .get();
    if (nRow !== undefined) {
      const evs = JSON.parse(nRow.evidence) as EvidenceEntry[];
      for (let i = 0; i < evs.length; i += 1) {
        const ev = evs[i]!;
        if (after !== undefined && ev.at <= after) continue;
        events.push({
          id: `ev:${node}:${i}`,
          kind: `evidence:${ev.kind}`,
          member: ev.by ?? null,
          node,
          summary: `${ev.kind}: ${ev.note ?? ev.ref}`.slice(0, 300),
          ref: ev.ref,
          at: ev.at,
        });
      }
    }
  }

  events.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  const offset = cursor !== undefined && Number.isInteger(Number(cursor)) ? Math.max(0, Number(cursor)) : 0;
  const page = events.slice(offset, offset + limit);
  return {
    items: page,
    ...(offset + limit < events.length ? { next: String(offset + limit) } : {}),
    asOf: now,
    rev: mission.rev,
  };
}

export function listReelView(params: {
  db: PluginDb;
  missionId: string;
  node?: string;
  thread?: string;
  cursor?: string;
  limit?: number;
  now: number;
}): { items: CaptureView[]; next?: string; asOf: number; rev: number } {
  const { db, missionId, node, thread, cursor, now } = params;
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, params.limit ?? DEFAULT_PAGE_LIMIT));
  const nodeThreads = new Map(
    db.client
      .select({ id: swarmNodesTable.id, thread: swarmNodesTable.thread })
      .from(swarmNodesTable)
      .where(eq(swarmNodesTable.m, missionId))
      .all()
      .map((r) => [r.id, r.thread]),
  );

  let rows = db.client
    .select()
    .from(swarmCapturesTable)
    .where(eq(swarmCapturesTable.m, missionId))
    .orderBy(asc(swarmCapturesTable.seq), asc(swarmCapturesTable.at))
    .all();

  if (node !== undefined) {
    rows = rows.filter((r) => r.node === node);
  }
  if (thread !== undefined) {
    rows = rows.filter((r) => r.node !== null && nodeThreads.get(r.node) === thread);
  }

  const offset = cursor !== undefined && Number.isInteger(Number(cursor)) ? Math.max(0, Number(cursor)) : 0;
  const slice = rows.slice(offset, offset + limit);
  return {
    items: slice.map((r) => ({
      id: r.id,
      seq: r.seq,
      node: r.node,
      thread: r.node ? (nodeThreads.get(r.node) ?? null) : null,
      member: r.member,
      artifact: r.artifact,
      thumb: r.thumb,
      digest: r.digest,
      mime: r.mime as CaptureView["mime"],
      bytes: r.bytes,
      caption: r.caption,
      at: r.at,
    })),
    ...(offset + limit < rows.length ? { next: String(offset + limit) } : {}),
    asOf: now,
    rev: mission.rev,
  };
}

export function listEvidenceView(params: {
  db: PluginDb;
  missionId: string;
  node?: string;
  ref?: string;
  cursor?: string;
  limit?: number;
  now: number;
}): { items: Array<EvidenceEntry & { node: string }>; next?: string; asOf: number; rev: number } {
  const { db, missionId, node, ref, cursor, now } = params;
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, params.limit ?? DEFAULT_PAGE_LIMIT));
  const nodes = db.client
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all()
    .filter((n) => n.kind !== "coordination" && (node === undefined || n.id === node));

  const flat: Array<EvidenceEntry & { node: string }> = [];
  for (const n of nodes) {
    const entries = JSON.parse(n.evidence) as EvidenceEntry[];
    for (const e of entries) {
      if (ref !== undefined && e.ref !== ref) continue;
      flat.push({ ...e, node: n.id });
    }
  }
  flat.sort((a, b) => b.at - a.at || a.node.localeCompare(b.node));

  const offset = cursor !== undefined && Number.isInteger(Number(cursor)) ? Math.max(0, Number(cursor)) : 0;
  const slice = flat.slice(offset, offset + limit);
  return {
    items: slice,
    ...(offset + limit < flat.length ? { next: String(offset + limit) } : {}),
    asOf: now,
    rev: mission.rev,
  };
}

export function listThreadDetail(params: {
  db: PluginDb;
  missionId: string;
  thread?: string;
  cursor?: string;
  limit?: number;
  now: number;
}) {
  const { db, missionId, thread, cursor, now } = params;
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, params.limit ?? DEFAULT_PAGE_LIMIT));
  let threads = buildThreadViews(db, missionId);
  if (thread !== undefined) {
    threads = threads.filter((t) => t.id === thread);
  }
  const offset = cursor !== undefined && Number.isInteger(Number(cursor)) ? Math.max(0, Number(cursor)) : 0;
  const slice = threads.slice(offset, offset + limit);

  if (thread !== undefined) {
    const rawNodes = db.client
      .select()
      .from(swarmNodesTable)
      .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.thread, thread)))
      .orderBy(asc(swarmNodesTable.id))
      .all()
      .filter((n) => n.kind !== "coordination");
    const nodeIds = new Set(rawNodes.map((n) => n.id));
    const edges = db.client
      .select()
      .from(swarmEdgesTable)
      .where(and(eq(swarmEdgesTable.m, missionId), isNull(swarmEdgesTable.removed)))
      .all()
      .filter((e) => nodeIds.has(e.pred) && nodeIds.has(e.succ))
      .map((e) => ({
        pred: e.pred,
        succ: e.succ,
        kind: e.kind as "depends" | "review" | "barrier" | "handoff",
        introduced: e.introduced,
        removed: e.removed,
      }));
    return {
      items: slice,
      ...(offset + limit < threads.length ? { next: String(offset + limit) } : {}),
      asOf: now,
      rev: mission.rev,
      nodes: rawNodes.map(toNodeView),
      edges,
    };
  }

  return {
    items: slice,
    ...(offset + limit < threads.length ? { next: String(offset + limit) } : {}),
    asOf: now,
    rev: mission.rev,
  };
}
