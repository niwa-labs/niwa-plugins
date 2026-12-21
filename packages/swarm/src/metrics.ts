import { and, asc, eq, isNull } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import { SwarmDeniedError } from "./contracts.ts";
import type {
  BottleneckSummary,
  LaneMetric,
  MetricsCoverage,
  MetricsSnapshot,
  MetricsUnit,
  MissionState,
  NodeState,
  StageBar,
} from "./contracts.ts";
import {
  swarmEdgesTable,
  swarmFactsTable,
  swarmMembersTable,
  swarmMetricsTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPhasesTable,
  swarmPlansTable,
  swarmSegmentsTable,
  swarmThreadsTable,
} from "./db.ts";
import { computeResidualWeight, longestPathLength } from "./graph.ts";

export interface RealizedSegmentInput {
  readonly id: string;
  readonly node: string;
  readonly member: string;
  readonly predecessors: readonly string[];
  readonly rounds: number;
  readonly turns: number;
  readonly calls: number;
  readonly coverage: "exact" | "full" | "turn-fallback" | "turn-only" | "partial" | "lower-bound" | "none";
  readonly started: number;
  readonly ended: number | null;
}

export interface CpmResult {
  readonly unit: MetricsUnit;
  readonly coverage: MetricsCoverage;
  readonly criticalSteps: number; // C = E(sink)
  readonly totalWork: number; // W = Σ w(v)
  readonly parallelism: number | null; // P = W / C
  readonly earliestStart: Map<string, number>;
  readonly earliestFinish: Map<string, number>;
  readonly reverseDist: Map<string, number>;
  readonly slack: Map<string, number>;
  readonly criticalSegments: string[];
  readonly tiedPaths: string[][];
}

/**
 * Pure exact Kimi-Style Critical Path Method (CPM) over realized execution DAG `H` (Section 3.6):
 *   E(v) = w(v) + max{ E(u) | u -> v }
 *   C = E(sink)
 *   W = Σ w(v)
 *   P = W / C (when C > 0 and valid coverage)
 *   R(v) = w(v) + max{ R(x) | v -> x }
 *   slack(v) = C - (E(v) + R(v) - w(v))
 *
 * Enforces homogeneous unit rule: if ANY included branch lacks exact round boundaries,
 * recomputes the ENTIRE comparison in `turns`; if even turns are unavailable, reports `lower-bound` with `P = null`.
 */
export function computeRealizedCpm(segments: readonly RealizedSegmentInput[]): CpmResult {
  if (segments.length === 0) {
    return {
      unit: "planning",
      coverage: "none",
      criticalSteps: 0,
      totalWork: 0,
      parallelism: null,
      earliestStart: new Map(),
      earliestFinish: new Map(),
      reverseDist: new Map(),
      slack: new Map(),
      criticalSegments: [],
      tiedPaths: [],
    };
  }

  // Homogeneous unit check across ALL included segments (no mixed-unit sums!)
  let hasNone = false;
  let hasTurnOnly = false;
  for (const s of segments) {
    if (s.coverage === "none" || s.coverage === "lower-bound") {
      hasNone = true;
    } else if (s.coverage === "turn-only" || s.coverage === "turn-fallback" || s.coverage === "partial") {
      hasTurnOnly = true;
    }
  }

  const coverage: MetricsCoverage = hasNone
    ? "lower-bound"
    : hasTurnOnly
      ? "turn-fallback"
      : "exact";
  const unit: MetricsUnit =
    coverage === "exact"
      ? "rounds"
      : coverage === "turn-fallback"
        ? "turns"
        : "lower-bound";

  const weightOf = (s: RealizedSegmentInput): number => {
    if (unit === "rounds") return Math.max(0, s.rounds);
    if (unit === "turns") return Math.max(0, s.turns);
    return Math.max(0, s.turns || s.rounds);
  };

  const byId = new Map(segments.map((s) => [s.id, s]));
  const inDeg = new Map<string, number>();
  const succs = new Map<string, string[]>();
  const validPreds = new Map<string, string[]>();

  for (const s of segments) {
    inDeg.set(s.id, 0);
    succs.set(s.id, []);
    validPreds.set(s.id, []);
  }
  for (const s of segments) {
    const seenPred = new Set<string>();
    for (const p of s.predecessors) {
      if (p === s.id || !byId.has(p) || seenPred.has(p)) continue;
      seenPred.add(p);
      validPreds.get(s.id)!.push(p);
      succs.get(p)!.push(s.id);
      inDeg.set(s.id, (inDeg.get(s.id) ?? 0) + 1);
    }
  }

  // Topological sort (deterministic by id tie-break)
  const queue: string[] = [];
  for (const s of segments) {
    if ((inDeg.get(s.id) ?? 0) === 0) queue.push(s.id);
  }
  queue.sort();
  const topo: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    topo.push(u);
    const nexts = succs.get(u) ?? [];
    for (const v of nexts) {
      const nd = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nd);
      if (nd === 0) {
        queue.push(v);
        queue.sort();
      }
    }
  }
  // If any cyclic artifact slipped into corrupted input, append deterministically without hanging
  if (topo.length < segments.length) {
    const inTopo = new Set(topo);
    for (const s of [...segments].sort((a, b) => a.id.localeCompare(b.id))) {
      if (!inTopo.has(s.id)) topo.push(s.id);
    }
  }

  // Forward pass: E(v) = w(v) + max{ E(u) | u -> v }
  const earliestStart = new Map<string, number>();
  const earliestFinish = new Map<string, number>();
  let C = 0;
  let W = 0;

  for (const id of topo) {
    const s = byId.get(id)!;
    const w = weightOf(s);
    W += w;
    let maxPred = 0;
    for (const p of validPreds.get(id) ?? []) {
      maxPred = Math.max(maxPred, earliestFinish.get(p) ?? 0);
    }
    const ef = maxPred + w;
    earliestStart.set(id, maxPred);
    earliestFinish.set(id, ef);
    if (ef > C) C = ef;
  }

  // Reverse pass: R(v) = w(v) + max{ R(x) | v -> x }
  const reverseDist = new Map<string, number>();
  for (let i = topo.length - 1; i >= 0; i -= 1) {
    const id = topo[i]!;
    const s = byId.get(id)!;
    const w = weightOf(s);
    let maxSucc = 0;
    for (const x of succs.get(id) ?? []) {
      maxSucc = Math.max(maxSucc, reverseDist.get(x) ?? 0);
    }
    reverseDist.set(id, w + maxSucc);
  }

  // Slack: slack(v) = C - (E(v) + R(v) - w(v))
  const slack = new Map<string, number>();
  for (const id of topo) {
    const s = byId.get(id)!;
    const w = weightOf(s);
    const ef = earliestFinish.get(id) ?? 0;
    const rd = reverseDist.get(id) ?? 0;
    const sl = Math.max(0, C - (ef + rd - w));
    slack.set(id, sl);
  }

  // Extract zero-slack critical paths (bounded to 8 tied paths)
  const tiedPaths: string[][] = [];
  if (C > 0) {
    const roots = topo.filter(
      (id) => (validPreds.get(id)?.length ?? 0) === 0 && (slack.get(id) ?? 1) === 0,
    );
    const MAX_PATHS = 8;
    const dfs = (id: string, path: string[]) => {
      if (tiedPaths.length >= MAX_PATHS) return;
      const nexts = (succs.get(id) ?? []).filter(
        (x) =>
          (slack.get(x) ?? 1) === 0 &&
          (earliestFinish.get(id) ?? 0) === (earliestStart.get(x) ?? -1),
      );
      if (nexts.length === 0) {
        if ((earliestFinish.get(id) ?? 0) === C) {
          tiedPaths.push([...path]);
        }
        return;
      }
      for (const x of nexts) {
        path.push(x);
        dfs(x, path);
        path.pop();
      }
    };
    for (const r of roots) {
      dfs(r, [r]);
    }
  }

  const criticalSegments = tiedPaths[0] ?? [];
  const parallelism =
    C > 0 && coverage !== "lower-bound"
      ? Number((W / C).toFixed(2))
      : null;

  return {
    unit,
    coverage,
    criticalSteps: C,
    totalWork: W,
    parallelism,
    earliestStart,
    earliestFinish,
    reverseDist,
    slack,
    criticalSegments,
    tiedPaths,
  };
}

/** Compute residual plan DAG CPM (slack, earliest starts, bottlenecks, forecast fraction) on G. */
function computePlanCpm(params: {
  nodes: readonly (typeof swarmNodesTable.$inferSelect)[];
  edges: readonly (typeof swarmEdgesTable.$inferSelect)[];
  phases: readonly (typeof swarmPhasesTable.$inferSelect)[];
  threads: readonly (typeof swarmThreadsTable.$inferSelect)[];
  membersByName: ReadonlyMap<string, typeof swarmMembersTable.$inferSelect>;
  missionState: MissionState;
  now: number;
}) {
  const { nodes, edges, phases, threads, membersByName, missionState, now } = params;
  const activeNodes = nodes.filter(
    (n) => n.kind !== "coordination" && n.state !== "superseded" && n.state !== "dropped",
  );
  const nodeIds = activeNodes.map((n) => n.id);
  const nodeSet = new Set(nodeIds);
  const byId = new Map(activeNodes.map((n) => [n.id, n]));
  const activeEdges = edges.filter((e) => nodeSet.has(e.pred) && nodeSet.has(e.succ));

  const requiredNodes = activeNodes.filter((n) => n.required === 1);
  const acceptedNodes = requiredNodes.filter((n) => n.state === "accepted");

  const hasCompleteEstimates =
    activeNodes.length > 0 && activeNodes.every((n) => n.kind === "barrier" || n.estimate !== null);

  const baselineSpan = hasCompleteEstimates
    ? longestPathLength(nodeIds, activeEdges, (id) => {
        const n = byId.get(id)!;
        return n.kind === "barrier" ? 0 : (n.estimate ?? 0);
      })
    : null;

  // Forward/backward pass on residual weights r_v
  const residualById = new Map<string, number>();
  for (const n of activeNodes) {
    residualById.set(n.id, computeResidualWeight(n) ?? 0);
  }

  const inDeg = new Map<string, number>();
  const succs = new Map<string, string[]>();
  const preds = new Map<string, string[]>();
  for (const id of nodeIds) {
    inDeg.set(id, 0);
    succs.set(id, []);
    preds.set(id, []);
  }
  for (const e of activeEdges) {
    succs.get(e.pred)!.push(e.succ);
    preds.get(e.succ)!.push(e.pred);
    inDeg.set(e.succ, (inDeg.get(e.succ) ?? 0) + 1);
  }
  const queue = nodeIds.filter((id) => (inDeg.get(id) ?? 0) === 0).sort();
  const topo: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    topo.push(u);
    for (const v of succs.get(u) ?? []) {
      const nd = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nd);
      if (nd === 0) {
        queue.push(v);
        queue.sort();
      }
    }
  }

  const es = new Map<string, number>();
  const ef = new Map<string, number>();
  let D = 0;
  for (const id of topo) {
    const r = residualById.get(id) ?? 0;
    let maxP = 0;
    for (const p of preds.get(id) ?? []) {
      maxP = Math.max(maxP, ef.get(p) ?? 0);
    }
    es.set(id, maxP);
    ef.set(id, maxP + r);
    if (maxP + r > D) D = maxP + r;
  }

  const revD = new Map<string, number>();
  for (let i = topo.length - 1; i >= 0; i -= 1) {
    const id = topo[i]!;
    const r = residualById.get(id) ?? 0;
    let maxS = 0;
    for (const x of succs.get(id) ?? []) {
      maxS = Math.max(maxS, revD.get(x) ?? 0);
    }
    revD.set(id, r + maxS);
  }

  const slack = new Map<string, number>();
  for (const id of topo) {
    const r = residualById.get(id) ?? 0;
    slack.set(id, Math.max(0, D - ((ef.get(id) ?? 0) + (revD.get(id) ?? 0) - r)));
  }

  const remainingSpan = hasCompleteEstimates ? D : null;
  let forecastFraction: number | null = null;
  if (
    missionState !== "cancelled" &&
    missionState !== "failed" &&
    baselineSpan !== null &&
    baselineSpan > 0 &&
    remainingSpan !== null
  ) {
    const raw = Math.max(0, Math.min(1, (baselineSpan - remainingSpan) / baselineSpan));
    // Show 100% ONLY when all required gates are accepted!
    if (requiredNodes.length > 0 && acceptedNodes.length < requiredNodes.length) {
      forecastFraction = Math.min(0.99, Number(raw.toFixed(4)));
    } else {
      forecastFraction = Number(raw.toFixed(4));
    }
  }

  // Bottlenecks: currently ready/running/blocked/claimed/submitted positive-weight nodes on zero-slack paths
  const bottleneckCandidates: BottleneckSummary[] = [];
  if (D > 0) {
    for (const n of activeNodes) {
      const r = residualById.get(n.id) ?? 0;
      const sl = slack.get(n.id) ?? 1;
      if (r <= 0 || sl !== 0) continue;
      const st = n.state as NodeState;
      if (st !== "ready" && st !== "claimed" && st !== "running" && st !== "blocked" && st !== "submitted") {
        continue;
      }
      // Never highlight a downstream idle sink whose predecessors are not yet accepted
      const unmetPreds = (preds.get(n.id) ?? []).filter((p) => byId.get(p)?.state !== "accepted");
      if (st === "ready" && unmetPreds.length > 0) continue;

      const memberRow = n.owner ? membersByName.get(n.owner) : undefined;
      const waitInfo = memberRow?.wait ? (JSON.parse(memberRow.wait) as { since: number; label: string }) : null;
      const delayMs = waitInfo ? Math.max(0, now - waitInfo.since) : 0;
      bottleneckCandidates.push({
        nodeId: n.id,
        title: n.title,
        member: n.owner,
        state: st,
        slack: sl,
        delayMs,
        ...(waitInfo ? { reason: waitInfo.label } : st === "blocked" ? { reason: "Blocked on prerequisite or decision" } : {}),
      });
    }
    bottleneckCandidates.sort((a, b) => b.delayMs - a.delayMs || a.nodeId.localeCompare(b.nodeId));
  }

  // Build lanes (earliest start offsets using baseline estimates when present)
  const baseEs = new Map<string, number>();
  const baseEf = new Map<string, number>();
  for (const id of topo) {
    const n = byId.get(id)!;
    const w = n.kind === "barrier" ? 0 : (n.estimate ?? 1);
    let maxP = 0;
    for (const p of preds.get(id) ?? []) {
      maxP = Math.max(maxP, baseEf.get(p) ?? 0);
    }
    baseEs.set(id, maxP);
    baseEf.set(id, maxP + w);
  }

  const lanes: LaneMetric[] = topo.map((id) => {
    const n = byId.get(id)!;
    const memberRow = n.owner ? membersByName.get(n.owner) : undefined;
    const waiting =
      n.state === "blocked" ||
      memberRow?.state === "operation-wait" ||
      memberRow?.state === "blocked";
    const w = n.kind === "barrier" ? 0 : (n.estimate ?? 0);
    const sl = slack.get(id) ?? 0;
    return {
      nodeId: n.id,
      threadId: n.thread,
      title: n.title,
      member: n.owner,
      earliestStart: baseEs.get(id) ?? 0,
      earliestFinish: baseEf.get(id) ?? 0,
      weight: w,
      residual: computeResidualWeight(n),
      slack: sl,
      onCriticalPath: D > 0 && sl === 0 && (residualById.get(id) ?? 0) > 0,
      state: n.state as NodeState,
      waiting,
    };
  });

  // Detect true barrier stages across phases
  const threadPhase = new Map(threads.map((t) => [t.id, t.phase]));
  const sortedPhases = [...phases].sort((a, b) => a.ordinal - b.ordinal);
  const phaseOrdinal = new Map(sortedPhases.map((p, idx) => [p.id, idx]));
  let isBarrierStructured = sortedPhases.length > 0;
  for (const e of activeEdges) {
    const p1 = phaseOrdinal.get(threadPhase.get(byId.get(e.pred)?.thread ?? "") ?? "");
    const p2 = phaseOrdinal.get(threadPhase.get(byId.get(e.succ)?.thread ?? "") ?? "");
    if (p1 !== undefined && p2 !== undefined && p1 > p2) {
      isBarrierStructured = false;
      break;
    }
  }

  const stages: StageBar[] = sortedPhases.map((phase) => {
    const phaseNodes = activeNodes.filter((n) => threadPhase.get(n.thread) === phase.id);
    const pIds = phaseNodes.map((n) => n.id);
    const pSet = new Set(pIds);
    const pEdges = activeEdges.filter((e) => pSet.has(e.pred) && pSet.has(e.succ));
    const pBase = longestPathLength(pIds, pEdges, (id) => {
      const n = byId.get(id)!;
      return n.kind === "barrier" ? 0 : (n.estimate ?? 1);
    });
    const pRem = longestPathLength(pIds, pEdges, (id) => residualById.get(id) ?? 0);
    const pComp = Math.max(0, pBase - pRem);
    const waiting = phaseNodes.some((n) => {
      const m = n.owner ? membersByName.get(n.owner) : undefined;
      return n.state === "blocked" || m?.state === "operation-wait" || m?.state === "blocked";
    });
    const allAccepted = phaseNodes.length > 0 && phaseNodes.every((n) => n.state === "accepted");
    const anyActive = phaseNodes.some(
      (n) => n.state === "running" || n.state === "claimed" || n.state === "submitted",
    );
    const state: StageBar["state"] = allAccepted
      ? "done"
      : waiting
        ? "waiting"
        : anyActive
          ? "active"
          : "pending";
    return {
      phase: phase.id,
      title: phase.title,
      baselineSpan: pBase,
      completedSpan: pComp,
      remainingSpan: pRem,
      waiting,
      state,
    };
  });

  return {
    baselineSpan,
    remainingSpan,
    forecastFraction,
    acceptedNodes: acceptedNodes.length,
    requiredNodes: requiredNodes.length,
    isBarrierStructured,
    stages,
    lanes,
    bottlenecks: bottleneckCandidates,
  };
}

/** Compute full `MetricsSnapshot` for a mission from durable segments, tool facts, and work graph. */
export function computeMetricsSnapshot(
  db: PluginDb,
  missionId: string,
  now: number,
): MetricsSnapshot {
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const members = db.client
    .select()
    .from(swarmMembersTable)
    .where(eq(swarmMembersTable.m, missionId))
    .all();
  const membersByName = new Map(members.map((m) => [m.name, m]));

  // Active workers = executing non-coordinator members now (Section 3.9 & 3.6)
  const activeWorkers = members.filter(
    (m) => m.role !== "coordinator" && m.state === "working",
  ).length;

  const rawSegments = db.client
    .select()
    .from(swarmSegmentsTable)
    .where(eq(swarmSegmentsTable.m, missionId))
    .orderBy(asc(swarmSegmentsTable.started), asc(swarmSegmentsTable.id))
    .all();

  const workSegments: RealizedSegmentInput[] = [];
  let overheadWork = 0;
  let executionMs = 0;

  for (const s of rawSegments) {
    const dur = Math.max(0, (s.ended ?? now) - s.started);
    executionMs += dur;
    if (s.node.startsWith("__coord:") || s.node === "__unassigned") {
      const member = membersByName.get(s.member);
      const workerPrebinding =
        s.node === `__coord:${s.member}` &&
        member !== undefined &&
        member.role !== "coordinator";
      // Pre-binding worker segments are real work attributed to the primary open node
      // on the progress surface; they are neither off-plan overhead nor extra DAG weight.
      if (!workerPrebinding) overheadWork += s.rounds > 0 ? s.rounds : s.turns;
      continue;
    }
    workSegments.push({
      id: s.id,
      node: s.node,
      member: s.member,
      predecessors: JSON.parse(s.predecessors) as string[],
      rounds: s.rounds,
      turns: s.turns,
      calls: s.calls,
      coverage: s.coverage as RealizedSegmentInput["coverage"],
      started: s.started,
      ended: s.ended,
    });
  }

  const cpm = computeRealizedCpm(workSegments);

  // Count distinct attempt-scoped tool calls K from swarm_facts (plus segment call fallback if facts summarized)
  const factRows = db.client
    .select()
    .from(swarmFactsTable)
    .where(and(eq(swarmFactsTable.m, missionId), eq(swarmFactsTable.kind, "tool-call")))
    .all();

  let toolCalls = factRows.length;
  let coordinationCalls = 0;
  for (const f of factRows) {
    const payload = JSON.parse(f.payload) as { tool?: string };
    if (typeof payload.tool === "string" && payload.tool.startsWith("swarm_")) {
      coordinationCalls += 1;
    }
  }
  if (toolCalls === 0 && rawSegments.length > 0) {
    toolCalls = rawSegments.reduce((sum, s) => sum + s.calls, 0);
  }

  // Time breakdown: generic operation waits, human waits, builds — NEVER inflating steps!
  let operationWaitMs = 0;
  let humanWaitMs = 0;
  let buildMs = 0;
  for (const m of members) {
    if (m.wait === null) continue;
    const w = JSON.parse(m.wait) as { kind: string; since: number };
    const elapsed = Math.max(0, now - w.since);
    if (w.kind === "operation-wait") operationWaitMs += elapsed;
    else if (w.kind === "decision") humanWaitMs += elapsed;
    else if (w.kind === "build") buildMs += elapsed;
  }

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
  const phases = db.client
    .select()
    .from(swarmPhasesTable)
    .where(eq(swarmPhasesTable.m, missionId))
    .all();
  const threads = db.client
    .select()
    .from(swarmThreadsTable)
    .where(eq(swarmThreadsTable.m, missionId))
    .all();

  const planCpm = computePlanCpm({
    nodes,
    edges,
    phases,
    threads,
    membersByName,
    missionState: mission.state as MissionState,
    now,
  });

  // Check if latest plan revision caused a replan marker
  let replanMarker: MetricsSnapshot["replanMarker"] = null;
  if (mission.planRev > 1) {
    const latestPlan = db.client
      .select()
      .from(swarmPlansTable)
      .where(and(eq(swarmPlansTable.m, missionId), eq(swarmPlansTable.rev, mission.planRev)))
      .get();
    const priorMetric = db.client
      .select()
      .from(swarmMetricsTable)
      .where(and(eq(swarmMetricsTable.m, missionId), eq(swarmMetricsTable.planRev, mission.planRev - 1)))
      .get();
    if (latestPlan !== undefined) {
      const priorFrac = priorMetric
        ? ((JSON.parse(priorMetric.snapshot) as MetricsSnapshot).forecastFraction ?? null)
        : null;
      const deltaFraction =
        priorFrac !== null && planCpm.forecastFraction !== null
          ? Number((planCpm.forecastFraction - priorFrac).toFixed(4))
          : null;
      replanMarker = {
        priorRev: latestPlan.baseRev,
        deltaFraction,
        reason: latestPlan.reason,
      };
    }
  }

  const effectiveUnit: MetricsUnit =
    workSegments.length > 0
      ? cpm.unit
      : planCpm.baselineSpan !== null
        ? "rounds"
        : "planning";

  const snapshot: MetricsSnapshot = {
    mission: missionId,
    planRev: mission.planRev,
    throughSeq: mission.boardSeq,
    asOf: now,
    unit: effectiveUnit,
    coverage: workSegments.length > 0 ? cpm.coverage : "none",
    criticalSteps: cpm.criticalSteps,
    totalWork: cpm.totalWork,
    toolCalls,
    coordinationCalls,
    overheadWork,
    parallelism: cpm.parallelism,
    activeWorkers,
    baselineSpan: planCpm.baselineSpan,
    remainingSpan: planCpm.remainingSpan,
    forecastFraction: planCpm.forecastFraction,
    acceptedNodes: planCpm.acceptedNodes,
    requiredNodes: planCpm.requiredNodes,
    isBarrierStructured: planCpm.isBarrierStructured,
    stages: planCpm.stages,
    lanes: planCpm.lanes,
    criticalChain: cpm.criticalSegments,
    tiedPaths: cpm.tiedPaths,
    bottlenecks: planCpm.bottlenecks,
    timeBreakdown: {
      executionMs,
      operationWaitMs,
      humanWaitMs,
      buildMs,
    },
    replanMarker,
  };

  return snapshot;
}
