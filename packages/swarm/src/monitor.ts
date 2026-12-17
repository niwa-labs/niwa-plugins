import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import type { SwarmArtifactRegistry, SwarmTx } from "./artifacts.ts";
import { makePostInTx } from "./board.ts";
import {
  MONITOR_ALERT_SPACING_MS,
  MONITOR_DORMANCY_MS,
  MONITOR_MAX_ALERTS,
  MONITOR_TICK_MS,
  TERMINAL_MISSION_STATES,
} from "./contracts.ts";
import type { AttentionItem, AttentionPriority, MissionState } from "./contracts.ts";
import {
  swarmDecisionsTable,
  swarmEdgesTable,
  swarmInboxTable,
  swarmIncidentsTable,
  swarmJobsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPostsTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { SwarmIncidentChanged } from "./records.ts";

export type IncidentKind =
  | "unaddressed-result"
  | "unread-coordinator"
  | "unanswered-mention"
  | "circular-wait";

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
}

/**
 * Deterministic 4-class stall monitor tick (ZERO LLM calls! Section 3.6):
 * 1. Unaddressed result (result/checkpoint/done with no recipient or ack after 1 tick)
 * 2. Unread coordinator work (coordinator waiting with actionable unread inbox)
 * 3. Unanswered mention (eligible recipient has no ack/reply/progress after 1 tick -> re-ping once, escalate next)
 * 4. Circular wait (Tarjan SCC on explicit waitingOn + unresolved work deps, no runnable exit)
 *
 * Suppressed during: paused/terminal mission, generic operation-wait, active provider work, builds, open human decisions.
 * Enforces max 3 alerts per unresolved incident spaced >= 10 minutes, and 15-minute dormancy disarming.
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
    return { rev: 0, incidentsOpened: 0, incidentsEscalated: 0, incidentsResolved: 0, dormant: true, nextDue: null };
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
    };
  }

  const members = tx
    .select()
    .from(swarmMembersTable)
    .where(eq(swarmMembersTable.m, missionId))
    .all();
  const membersByName = new Map(members.map((m) => [m.name, m]));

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
      m.state === "killed" ||
      m.state === "retiring"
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

  // Check coordinator "done" post or 15-minute inactivity dormancy
  const allPosts = tx
    .select()
    .from(swarmPostsTable)
    .where(eq(swarmPostsTable.m, missionId))
    .orderBy(asc(swarmPostsTable.seq))
    .all();
  const coordinatorDone = allPosts.some((p) => p.author === "coordinator" && p.kind === "done");
  const inactiveForMs = now - mission.lastActivityAt;

  // Active detected incidents this tick: key -> { kind, summary, targetToNotify, evidenceRefs }
  const activeDetected = new Map<
    string,
    { kind: IncidentKind; message: string; notify: string; refs: string[] }
  >();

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
      const p = allPosts.find((post) => post.seq === r.seq);
      if (p === undefined || p.kind === "alert" || p.authorKind === "system") return false;
      return now - p.created >= MONITOR_TICK_MS;
    });
    if (unreadForCoord.length > 0) {
      const oldestSeq = Math.min(...unreadForCoord.map((r) => r.seq));
      const seqList = unreadForCoord.slice(0, 8).map((r) => `#${r.seq}`);
      const key = `${missionId}:unread-coordinator:coordinator:${oldestSeq}`;
      activeDetected.set(key, {
        kind: "unread-coordinator",
        notify: "coordinator",
        refs: seqList,
        message: `@coordinator Actionable unread posts awaiting coordinator attention: ${seqList.join(", ")}.`,
      });
    }
  }

  // --- Detector 3: Unanswered mention ---
  // Recipient has no ack/reply/progress after 1 eligible tick (suppressed if exempt!)
  for (const row of inboxRows) {
    if (row.member === "coordinator") continue; // covered by Detector 2
    if (row.state === "seen") continue;
    if (row.reason.startsWith("channel:")) continue; // ordinary channel broadcast is not an explicit mention
    if (exemptMembers.has(row.member)) continue;

    const post = allPosts.find((p) => p.seq === row.seq);
    if (post === undefined || post.kind === "alert" || post.authorKind === "system") continue;
    if (now - post.created < MONITOR_TICK_MS) continue;

    // Check if recipient posted or made progress AFTER this mention
    const recipient = membersByName.get(row.member);
    if (recipient === undefined) continue;
    const respondedAfter = allPosts.some(
      (p) => p.seq > post.seq && p.author === row.member,
    );
    if (respondedAfter || recipient.lastActive > post.created + MONITOR_TICK_MS) continue;

    const key = `${missionId}:unanswered-mention:${row.member}:${row.seq}`;
    activeDetected.set(key, {
      kind: "unanswered-mention",
      notify: row.member,
      refs: [`#${row.seq}`],
      message: `@${row.member} Mention in #${row.seq} from ${post.author} awaits acknowledgement or progress.`,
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

  const nodes = tx
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all()
    .filter((n) => n.kind !== "coordination" && n.state !== "accepted" && n.state !== "superseded" && n.state !== "dropped");
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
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
        message: `@coordinator Circular wait detected among [${cycle.join(" -> ")} -> ${cycle[0]}] with no runnable exit. Please break the dependency cycle.`,
      });
    }
  }

  // Reconcile persisted incidents: resolve vanished ones, open/re-ping/escalate active ones
  const existingIncidents = tx
    .select()
    .from(swarmIncidentsTable)
    .where(and(eq(swarmIncidentsTable.m, missionId), isNull(swarmIncidentsTable.resolved)))
    .all();

  let incidentsOpened = 0;
  let incidentsEscalated = 0;
  let incidentsResolved = 0;
  let curRev = mission.rev;

  // Auto-resolve incidents that are no longer active
  for (const inc of existingIncidents) {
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

  const existingByKey = new Map(existingIncidents.map((i) => [i.key, i]));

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
    } else {
      // Deduplicated cap: at most 3 alerts spaced >= 10 minutes!
      if (prev.count >= MONITOR_MAX_ALERTS) continue;
      if (prev.lastAlert !== null && now - prev.lastAlert < MONITOR_ALERT_SPACING_MS) continue;

      const nextCount = prev.count + 1;
      const escalating = det.kind === "unanswered-mention" && prev.pinged === 1;
      const targetNotify = escalating ? "coordinator" : det.notify;
      const alertBody = escalating
        ? `@coordinator Escalation: unanswered mention ${det.refs.join(", ")} for ${det.notify} remains unresolved after re-ping.`
        : det.message;

      tx.update(swarmIncidentsTable)
        .set({ lastAlert: now, count: nextCount, pinged: 1 })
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
      void targetNotify;
    }
  }

  // Dormancy check: after coordinator done OR 15 min inactivity with no active work, disarm periodic ticks
  const anyActiveWork = members.some((m) => m.state === "working" || m.state === "queued");
  const dormant =
    coordinatorDone ||
    (!anyActiveWork && inactiveForMs >= MONITOR_DORMANCY_MS && incidentsOpened === 0 && incidentsEscalated === 0);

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
    items.push({
      id: `member:${m.name}`,
      priority: m.state === "blocked" ? "error" : "fyi",
      title: `${m.name} is ${m.state}`,
      detail: (m.reason ?? `Member ${m.name} requires attention`).slice(0, 500),
      entityId: m.id,
      member: m.name,
      at: m.lastActive,
    });
  }

  items.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || b.at - a.at || a.id.localeCompare(b.id));
  return items;
}
