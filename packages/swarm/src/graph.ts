import { and, asc, eq, isNull } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import { authenticatedReviewer } from "./acl.ts";
import type { AuthenticatedReviewer, SwarmActor } from "./acl.ts";
import type { SwarmArtifactRegistry, SwarmTx } from "./artifacts.ts";
import { SwarmDeniedError, SwarmDomainError } from "./contracts.ts";
import type {
  AgyPlanJson,
  EdgeKind,
  EdgeView,
  EvidenceEntry,
  Goal,
  MissionKind,
  NodeKind,
  NodeState,
  NodeView,
  PlanPatchOp,
  ThreadView,
} from "./contracts.ts";
import {
  swarmEdgesTable,
  swarmGenerationsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPhasesTable,
  swarmPlansTable,
  swarmThreadsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import {
  findRunningJobsInTx,
  findRunningSubagentsInJournal,
  findUnreadNonChannelMentionsInTx,
  isGitWorktree,
  verifyCleanRebaseChain,
  verifyCleanRebaseWaiver,
  verifyGitScope,
} from "./landing.ts";
import type { CleanRebaseWaiverResult, SubagentJournalLike } from "./landing.ts";
import { SwarmEvidenceAdded, SwarmNodeChanged, SwarmPlanChanged } from "./records.ts";
import { DEFAULT_MISSION_POLICY, missionKindOf, missionTargetBranchOf } from "./roster.ts";
import type { MissionPolicy } from "./roster.ts";
import { normalizeOwnedPath } from "./workspace.ts";

const STARTED_NODE_STATES = new Set<NodeState>(["running", "submitted", "accepted"]);

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/i;
function isFullCommitSha(value: string | null | undefined): value is string {
  return typeof value === "string" && FULL_COMMIT_SHA_RE.test(value);
}

function lastSubmittedHeadSha(evidence: readonly EvidenceEntry[]): string | null {
  for (let i = evidence.length - 1; i >= 0; i -= 1) {
    const entry = evidence[i]!;
    if (entry.kind === "submitted" && isFullCommitSha(entry.toSha)) {
      return entry.toSha;
    }
  }
  return null;
}

function latestVerifiedCommitWithPatchId(
  evidence: readonly EvidenceEntry[],
): { sha: string; patchId: string } | null {
  for (let i = evidence.length - 1; i >= 0; i -= 1) {
    const entry = evidence[i]!;
    if (
      entry.patchId &&
      entry.patchId.trim().length > 0 &&
      isFullCommitSha(entry.toSha) &&
      (entry.kind === "rebase-waiver" ||
        entry.kind === "submitted" ||
        entry.kind === "accepted" ||
        entry.kind === "acceptance")
    ) {
      return { sha: entry.toSha, patchId: entry.patchId.trim() };
    }
  }
  return null;
}

/** Detect whether adding directed edges creates a cycle (Kahn's algorithm over active edges). */
export function hasCycle(
  nodeIds: Iterable<string>,
  edges: readonly { pred: string; succ: string }[],
): boolean {
  const nodes = new Set(nodeIds);
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of nodes) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }
  for (const e of edges) {
    if (e.pred === e.succ) return true;
    if (!nodes.has(e.pred) || !nodes.has(e.succ)) continue;
    adj.get(e.pred)!.push(e.succ);
    inDegree.set(e.succ, (inDegree.get(e.succ) ?? 0) + 1);
  }
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited += 1;
    for (const next of adj.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  return visited !== nodes.size;
}

/** Explicit `vendor` of a member's generation (current when `gen` is null); never inferred from model names. */
function generationVendor(
  tx: SwarmTx,
  missionId: string,
  member: string,
  gen: number | null,
): { found: boolean; vendor: string | undefined; model: string } {
  const memberRow = tx
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, member)))
    .get();
  if (memberRow === undefined) return { found: false, vendor: undefined, model: "unknown" };
  const row = tx
    .select()
    .from(swarmGenerationsTable)
    .where(
      and(
        eq(swarmGenerationsTable.m, missionId),
        eq(swarmGenerationsTable.member, memberRow.id),
        gen === null ? eq(swarmGenerationsTable.isCurrent, 1) : eq(swarmGenerationsTable.gen, gen),
      ),
    )
    .get();
  if (row === undefined) return { found: false, vendor: undefined, model: "unknown" };
  const spec = JSON.parse(row.model) as { model?: string; vendor?: string };
  return { found: true, vendor: spec.vendor?.trim().toLowerCase(), model: spec.model ?? "unknown" };
}

function resolveWorkspaceGitContextInTx(
  tx: SwarmTx,
  missionId: string,
  memberName: string | null,
  targetBranchRef?: string,
): {
  ownedPaths: string[];
  workspacePath: string | null;
  baseRef: string | null;
  targetBranchRef: string | undefined;
  isGit: boolean;
} {
  let ownedPaths: string[] = [];
  let workspaceId = "ws_root";
  if (memberName !== null) {
    const memberRow = tx
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, memberName)))
      .get();
    if (memberRow !== undefined) {
      workspaceId = memberRow.workspace;
      try {
        const pol = JSON.parse(memberRow.policy) as { ownedPaths?: unknown };
        if (Array.isArray(pol.ownedPaths)) {
          ownedPaths = pol.ownedPaths.filter((p): p is string => typeof p === "string");
        }
      } catch {
        // Ignore malformed legacy policy
      }
    }
  }
  const ws = tx
    .select()
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, workspaceId)))
    .get();
  if (ws === undefined) {
    return { ownedPaths, workspacePath: null, baseRef: null, targetBranchRef, isGit: false };
  }
  const isGit = isGitWorktree(ws.pathRef);
  return {
    ownedPaths,
    workspacePath: ws.pathRef,
    baseRef: ws.base,
    targetBranchRef,
    isGit,
  };
}

function getReviewerSessionInTx(
  tx: SwarmTx,
  missionId: string,
  reviewer: AuthenticatedReviewer,
): string | null {
  if (reviewer.generation === null) return null;
  const memberRow = tx
    .select({ id: swarmMembersTable.id })
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, reviewer.name)))
    .get();
  if (memberRow === undefined) return null;
  const genRow = tx
    .select({ session: swarmGenerationsTable.session })
    .from(swarmGenerationsTable)
    .where(
      and(
        eq(swarmGenerationsTable.m, missionId),
        eq(swarmGenerationsTable.member, memberRow.id),
        eq(swarmGenerationsTable.gen, reviewer.generation),
      ),
    )
    .get();
  return genRow?.session ?? null;
}

/** Validate independent review gate: writer != reviewer, matching candidate & reviewed digests (or chained clean-rebase waiver via matching patch-id), optional distinct model families, and artifact owner-only acceptance. */
export function assertIndependentReviewGate(params: {
  tx: SwarmTx;
  missionId: string;
  policy: MissionPolicy;
  node: typeof swarmNodesTable.$inferSelect;
  /** Authenticated reviewer (see `authenticatedReviewer`); never a payload-supplied name. */
  reviewer: AuthenticatedReviewer;
  /** Authenticated actor kind (used for `missionKind === "artifact"` owner-only acceptance). */
  reviewerActorKind?: SwarmActor["kind"];
  missionKind?: MissionKind;
  candidateDigest: string;
  reviewedDigest: string;
  currentPatchId?: string | null;
  evidenceRefs: readonly string[];
}): CleanRebaseWaiverResult {
  const { tx, missionId, policy, node, candidateDigest, reviewedDigest, evidenceRefs } = params;
  const reviewer = params.reviewer.name;
  const missionKind = params.missionKind ?? policy.missionKind ?? "build";
  if (
    missionKind === "artifact" &&
    params.reviewerActorKind !== undefined &&
    params.reviewerActorKind !== "owner"
  ) {
    throw new SwarmDeniedError(
      "artifact-owner-acceptance-only",
      `Artifact mission node "${node.id}" requires explicit owner acceptance`,
    );
  }
  const existingEvidence = JSON.parse(node.evidence) as EvidenceEntry[];
  const waiver = verifyCleanRebaseWaiver({
    evidence: existingEvidence,
    candidateDigest,
    reviewedDigest,
    nodeDigest: node.digest,
    currentPatchId: params.currentPatchId,
  });
  if (!waiver.matched) {
    if (candidateDigest !== reviewedDigest) {
      throw new SwarmDomainError({
        status: "conflict",
        code: "review-digest-mismatch",
        message: `Reviewed digest (${reviewedDigest}) does not match candidate digest (${candidateDigest})`,
      });
    }
    throw new SwarmDomainError({
      status: "conflict",
      code: "stale-review-digest",
      message: `Node "${node.id}" digest changed to ${node.digest}; review of ${candidateDigest} is stale`,
    });
  }
  if (evidenceRefs.length === 0) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "review-evidence-required",
      message: "Acceptance requires at least one evidence ref",
    });
  }
  if (policy.requireIndependentReview && node.owner !== null && node.owner === reviewer) {
    throw new SwarmDomainError({
      status: "blocked",
      code: "self-approval-forbidden",
      message: `Writer "${node.owner}" cannot approve their own node "${node.id}"; independent reviewer required`,
    });
  }
  if (policy.requireDistinctModelFamilyForReview && node.owner !== null) {
    const reviewerIsMember =
      tx
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, reviewer)))
        .get() !== undefined;
    // Non-member reviewers (the human owner) have no model vendor to collide with.
    if (reviewerIsMember) {
      const author = generationVendor(tx, missionId, node.owner, null);
      const verified = generationVendor(tx, missionId, reviewer, params.reviewer.generation);
      if (!author.found || !verified.found || author.vendor === undefined || verified.vendor === undefined) {
        throw new SwarmDomainError({
          status: "blocked",
          code: "review-vendor-unverifiable",
          message: `Mission policy requires distinct model vendors; both writer "${node.owner}" and reviewer "${reviewer}" generations need an explicit vendor`,
        });
      }
      if (author.vendor === verified.vendor) {
        throw new SwarmDomainError({
          status: "blocked",
          code: "same-model-family-review",
          message: `Mission policy requires distinct model vendors for writer (${author.model}) and reviewer (${verified.model})`,
        });
      }
    }
  }
  return waiver;
}

/**
 * Atomically apply a versioned plan patch (Section 3.6):
 * - Enforces `baseRev` CAS, per-node `expectedRev`, cycle freedom, no retroactive dependencies on started nodes,
 *   owner-only waivers, and digest-bound independent review on `accept`.
 */
export function applyPlanPatchInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  actor: SwarmActor;
  baseRev: number;
  ops: readonly PlanPatchOp[];
  reason: string;
  journal?: SubagentJournalLike;
  now: number;
}): { rev: number; planRev: number; changes: string[] } {
  const { tx, artifacts, missionId, actor, baseRev, ops, reason, journal, now } = params;
  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  if (mission.planRev !== baseRev) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "plan-revision-mismatch",
      message: `Plan baseRev mismatch: expected ${baseRev}, current planRev is ${mission.planRev}`,
      currentRev: mission.planRev,
    });
  }

  const policy: MissionPolicy = {
    ...DEFAULT_MISSION_POLICY,
    ...(JSON.parse(mission.policy) as Partial<MissionPolicy>),
  };

  const nextPlanRev = mission.planRev + 1;
  const nextMissionRev = mission.rev + 1;
  const changes: string[] = [];

  for (const op of ops) {
    switch (op.op) {
      case "goal": {
        const prevGoal = JSON.parse(mission.goal) as Goal;
        const nextGoal: Goal = {
          ...prevGoal,
          title: op.title,
          ...(op.badge !== undefined ? { badge: op.badge } : {}),
          ...(op.line !== undefined ? { line: op.line } : {}),
          ...(op.details !== undefined ? { details: op.details } : {}),
        };
        tx.update(swarmMissionsTable)
          .set({ goal: JSON.stringify(nextGoal) })
          .where(eq(swarmMissionsTable.id, missionId))
          .run();
        changes.push(`goal:${op.title}`);
        break;
      }

      case "phase": {
        const existing = tx
          .select()
          .from(swarmPhasesTable)
          .where(and(eq(swarmPhasesTable.m, missionId), eq(swarmPhasesTable.id, op.id)))
          .get();
        if (existing === undefined) {
          tx.insert(swarmPhasesTable)
            .values({ m: missionId, id: op.id, title: op.title, ordinal: op.ordinal })
            .run();
        } else {
          tx.update(swarmPhasesTable)
            .set({ title: op.title, ordinal: op.ordinal })
            .where(and(eq(swarmPhasesTable.m, missionId), eq(swarmPhasesTable.id, op.id)))
            .run();
        }
        changes.push(`phase:${op.id}`);
        break;
      }

      case "thread": {
        const existing = tx
          .select()
          .from(swarmThreadsTable)
          .where(and(eq(swarmThreadsTable.m, missionId), eq(swarmThreadsTable.id, op.id)))
          .get();
        if (existing === undefined) {
          tx.insert(swarmThreadsTable)
            .values({
              m: missionId,
              id: op.id,
              phase: op.phase,
              ordinal: op.ordinal,
              title: op.title,
              goal: op.goal,
              criteria: JSON.stringify(op.criteria ?? []),
              rev: 1,
            })
            .run();
        } else {
          if (op.expectedRev !== undefined && existing.rev !== op.expectedRev) {
            throw new SwarmDomainError({
              status: "conflict",
              code: "thread-revision-mismatch",
              message: `Thread "${op.id}" rev mismatch: expected ${op.expectedRev}, got ${existing.rev}`,
              currentRev: existing.rev,
            });
          }
          tx.update(swarmThreadsTable)
            .set({
              phase: op.phase,
              ordinal: op.ordinal,
              title: op.title,
              goal: op.goal,
              criteria: JSON.stringify(op.criteria ?? JSON.parse(existing.criteria)),
              rev: existing.rev + 1,
            })
            .where(and(eq(swarmThreadsTable.m, missionId), eq(swarmThreadsTable.id, op.id)))
            .run();
        }
        changes.push(`thread:${op.id}`);
        break;
      }

      case "addNode": {
        if (op.id.startsWith("__coord:")) {
          throw new SwarmDomainError({
            status: "invalid",
            code: "reserved-node-id",
            message: "Reserved node id prefix __coord:",
          });
        }
        const thread = tx
          .select()
          .from(swarmThreadsTable)
          .where(and(eq(swarmThreadsTable.m, missionId), eq(swarmThreadsTable.id, op.thread)))
          .get();
        if (thread === undefined) {
          throw new SwarmDomainError({
            status: "invalid",
            code: "thread-not-found",
            message: `Thread "${op.thread}" does not exist`,
          });
        }
        const exists = tx
          .select()
          .from(swarmNodesTable)
          .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, op.id)))
          .get();
        if (exists !== undefined) {
          throw new SwarmDomainError({
            status: "conflict",
            code: "node-exists",
            message: `Node "${op.id}" already exists`,
            currentRev: exists.rev,
          });
        }
        const normalizedPaths = (op.paths ?? []).map((p) => normalizeOwnedPath(p).path);
        const kind: NodeKind = op.kind ?? "work";
        tx.insert(swarmNodesTable)
          .values({
            m: missionId,
            id: op.id,
            thread: op.thread,
            title: op.title,
            kind,
            estimate: kind === "barrier" ? null : (op.estimate ?? null),
            creditedRounds: 0,
            state: "ready",
            required: op.required === false ? 0 : 1,
            owner: op.owner ?? null,
            reviewer: null,
            paths: JSON.stringify(normalizedPaths),
            criteria: JSON.stringify(op.criteria ?? []),
            waits: "[]",
            evidence: "[]",
            digest: null,
            rev: 1,
          })
          .run();
        changes.push(`addNode:${op.id}`);
        break;
      }

      case "estimate": {
        const node = requireNodeInTx(tx, missionId, op.node, op.expectedRev);
        tx.update(swarmNodesTable)
          .set({ estimate: op.estimate, rev: node.rev + 1 })
          .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, op.node)))
          .run();
        changes.push(`estimate:${op.node}=${op.estimate}`);
        break;
      }

      case "link": {
        const pred = requireNodeInTx(tx, missionId, op.pred);
        const succ = requireNodeInTx(tx, missionId, op.succ);
        if (pred.id === succ.id) {
          throw new SwarmDomainError({
            status: "invalid",
            code: "self-edge-forbidden",
            message: `Cannot link node "${pred.id}" to itself`,
          });
        }
        // Section 3.6: No retroactive dependency insertion into started work!
        if (STARTED_NODE_STATES.has(succ.state as NodeState)) {
          throw new SwarmDomainError({
            status: "invalid",
            code: "retroactive-dependency-forbidden",
            message: `Cannot insert dependency into already started node "${succ.id}" (state: ${succ.state})`,
          });
        }
        const activeEdges = tx
          .select()
          .from(swarmEdgesTable)
          .where(and(eq(swarmEdgesTable.m, missionId), isNull(swarmEdgesTable.removed)))
          .all();
        const duplicate = activeEdges.some((e) => e.pred === op.pred && e.succ === op.succ);
        if (!duplicate) {
          const allNodeIds = tx
            .select({ id: swarmNodesTable.id })
            .from(swarmNodesTable)
            .where(eq(swarmNodesTable.m, missionId))
            .all()
            .map((r) => r.id);
          const candidateEdges = [
            ...activeEdges.map((e) => ({ pred: e.pred, succ: e.succ })),
            { pred: op.pred, succ: op.succ },
          ];
          if (hasCycle(allNodeIds, candidateEdges)) {
            throw new SwarmDomainError({
              status: "invalid",
              code: "cycle-detected",
              message: `Linking ${op.pred} -> ${op.succ} would create a cycle in the work graph`,
            });
          }
          tx.insert(swarmEdgesTable)
            .values({
              m: missionId,
              pred: op.pred,
              succ: op.succ,
              kind: op.kind ?? "depends",
              introduced: nextPlanRev,
              removed: null,
            })
            .run();
        }
        changes.push(`link:${op.pred}->${op.succ}`);
        break;
      }

      case "unlink": {
        tx.update(swarmEdgesTable)
          .set({ removed: nextPlanRev })
          .where(
            and(
              eq(swarmEdgesTable.m, missionId),
              eq(swarmEdgesTable.pred, op.pred),
              eq(swarmEdgesTable.succ, op.succ),
              isNull(swarmEdgesTable.removed),
            ),
          )
          .run();
        changes.push(`unlink:${op.pred}->${op.succ}`);
        break;
      }

      case "assign": {
        const node = requireNodeInTx(tx, missionId, op.node, op.expectedRev);
        if (op.owner !== null) {
          const member = tx
            .select()
            .from(swarmMembersTable)
            .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, op.owner)))
            .get();
          if (member === undefined || member.state === "killed") {
            throw new SwarmDomainError({
              status: "invalid",
              code: "assignee-not-found",
              message: `Active member "${op.owner}" not found`,
            });
          }
        }
        tx.update(swarmNodesTable)
          .set({ owner: op.owner, rev: node.rev + 1 })
          .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, op.node)))
          .run();
        changes.push(`assign:${op.node}=${op.owner ?? "none"}`);
        break;
      }

      case "split": {
        // Split a running/ready node at a checkpoint and append a residual node preserving execution prefix
        const node = requireNodeInTx(tx, missionId, op.node, op.expectedRev);
        const residualExists = tx
          .select()
          .from(swarmNodesTable)
          .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, op.residualId)))
          .get();
        if (residualExists !== undefined) {
          throw new SwarmDomainError({
            status: "conflict",
            code: "node-exists",
            message: `Residual node "${op.residualId}" already exists`,
          });
        }
        const checkpointEst = op.checkpointEstimate ?? Math.max(1, node.creditedRounds || 1);
        const residualEst =
          op.residualEstimate ?? Math.max(1, (node.estimate ?? 2) - checkpointEst);

        tx.update(swarmNodesTable)
          .set({ estimate: checkpointEst, rev: node.rev + 1 })
          .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, node.id)))
          .run();

        tx.insert(swarmNodesTable)
          .values({
            m: missionId,
            id: op.residualId,
            thread: node.thread,
            title: op.residualTitle,
            kind: node.kind,
            estimate: residualEst,
            creditedRounds: 0,
            state: "ready",
            required: node.required,
            owner: node.owner,
            reviewer: null,
            paths: node.paths,
            criteria: node.criteria,
            waits: "[]",
            evidence: "[]",
            digest: null,
            rev: 1,
          })
          .run();

        // Rewire outgoing edges of `node` to come from `residualId` and link `node -> residualId`
        const outgoing = tx
          .select()
          .from(swarmEdgesTable)
          .where(
            and(
              eq(swarmEdgesTable.m, missionId),
              eq(swarmEdgesTable.pred, node.id),
              isNull(swarmEdgesTable.removed),
            ),
          )
          .all();
        for (const edge of outgoing) {
          tx.update(swarmEdgesTable)
            .set({ removed: nextPlanRev })
            .where(
              and(
                eq(swarmEdgesTable.m, missionId),
                eq(swarmEdgesTable.pred, edge.pred),
                eq(swarmEdgesTable.succ, edge.succ),
                eq(swarmEdgesTable.introduced, edge.introduced),
              ),
            )
            .run();
          tx.insert(swarmEdgesTable)
            .values({
              m: missionId,
              pred: op.residualId,
              succ: edge.succ,
              kind: edge.kind,
              introduced: nextPlanRev,
              removed: null,
            })
            .run();
        }
        tx.insert(swarmEdgesTable)
          .values({
            m: missionId,
            pred: node.id,
            succ: op.residualId,
            kind: "depends",
            introduced: nextPlanRev,
            removed: null,
          })
          .run();

        changes.push(`split:${node.id}->${op.residualId}`);
        break;
      }

      case "waive": {
        // Section 3.8: Restrict waivers to owner by default!
        if (actor.kind !== "owner") {
          throw new SwarmDeniedError("waiver-owner-only", "Waiving a required node requires owner authority");
        }
        const node = requireNodeInTx(tx, missionId, op.node, op.expectedRev);
        const ev = JSON.parse(node.evidence) as EvidenceEntry[];
        ev.push({
          kind: "waiver",
          ref: op.evidenceRef ?? `waiver:${node.id}:${now}`,
          by: actor.badge,
          note: op.reason,
          at: now,
        });
        tx.update(swarmNodesTable)
          .set({ state: "dropped", required: 0, evidence: JSON.stringify(ev), rev: node.rev + 1 })
          .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, node.id)))
          .run();
        changes.push(`waive:${node.id}`);
        break;
      }

      case "replace": {
        const node = requireNodeInTx(tx, missionId, op.node, op.expectedRev);
        const replacementExists = tx
          .select()
          .from(swarmNodesTable)
          .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, op.replacementId)))
          .get();
        if (replacementExists !== undefined) {
          throw new SwarmDomainError({
            status: "conflict",
            code: "node-exists",
            message: `Replacement node "${op.replacementId}" already exists`,
          });
        }
        const ev = JSON.parse(node.evidence) as EvidenceEntry[];
        ev.push({
          kind: "superseded",
          ref: `node:${op.replacementId}`,
          by: actor.badge,
          note: op.reason,
          at: now,
        });
        tx.update(swarmNodesTable)
          .set({ state: "superseded", required: 0, evidence: JSON.stringify(ev), rev: node.rev + 1 })
          .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, node.id)))
          .run();

        tx.insert(swarmNodesTable)
          .values({
            m: missionId,
            id: op.replacementId,
            thread: node.thread,
            title: op.title,
            kind: node.kind,
            estimate: op.estimate ?? node.estimate,
            creditedRounds: 0,
            state: "ready",
            required: node.required,
            owner: node.owner,
            reviewer: null,
            paths: node.paths,
            criteria: node.criteria,
            waits: "[]",
            evidence: "[]",
            digest: null,
            rev: 1,
          })
          .run();

        // Transfer active incoming and outgoing edges cleanly
        const incoming = tx
          .select()
          .from(swarmEdgesTable)
          .where(and(eq(swarmEdgesTable.m, missionId), eq(swarmEdgesTable.succ, node.id), isNull(swarmEdgesTable.removed)))
          .all();
        for (const e of incoming) {
          tx.insert(swarmEdgesTable)
            .values({ m: missionId, pred: e.pred, succ: op.replacementId, kind: e.kind, introduced: nextPlanRev, removed: null })
            .run();
        }
        const outgoing = tx
          .select()
          .from(swarmEdgesTable)
          .where(and(eq(swarmEdgesTable.m, missionId), eq(swarmEdgesTable.pred, node.id), isNull(swarmEdgesTable.removed)))
          .all();
        for (const e of outgoing) {
          tx.update(swarmEdgesTable)
            .set({ removed: nextPlanRev })
            .where(and(eq(swarmEdgesTable.m, missionId), eq(swarmEdgesTable.pred, e.pred), eq(swarmEdgesTable.succ, e.succ), eq(swarmEdgesTable.introduced, e.introduced)))
            .run();
          tx.insert(swarmEdgesTable)
            .values({ m: missionId, pred: op.replacementId, succ: e.succ, kind: e.kind, introduced: nextPlanRev, removed: null })
            .run();
        }
        changes.push(`replace:${node.id}->${op.replacementId}`);
        break;
      }

      case "accept": {
        const node = requireNodeInTx(tx, missionId, op.node, op.expectedRev);
        const reviewer = authenticatedReviewer(actor, op.reviewer);
        const missionKind = missionKindOf(mission);

        // Block acceptance while reviewer or node has running jobs.
        const runningJobs = findRunningJobsInTx(tx, missionId, {
          member: reviewer.name,
          nodeId: node.id,
        });
        if (runningJobs.length > 0) {
          throw new SwarmDomainError({
            status: "blocked",
            code: "reviewer-job-running",
            message: `Cannot accept node "${node.id}" while job(s) are running: ${runningJobs.join(", ")}`,
            evidenceRefs: runningJobs,
          });
        }

        // Block acceptance while reviewer session has running delegated subagents.
        const reviewerSession = getReviewerSessionInTx(tx, missionId, reviewer);
        const runningSubagents = findRunningSubagentsInJournal(journal, reviewerSession);
        if (runningSubagents.length > 0) {
          throw new SwarmDomainError({
            status: "blocked",
            code: "reviewer-subagent-running",
            message: `Cannot accept node "${node.id}" while reviewer subagent(s) are running: ${runningSubagents.join(", ")}`,
            evidenceRefs: runningSubagents,
          });
        }

        // Host git diff --name-only scope enforcement & strict binding of reviewed SHA to HEAD.
        const nodePaths = JSON.parse(node.paths) as string[];
        const targetBranchRef = missionTargetBranchOf(mission);
        const gitCtx = resolveWorkspaceGitContextInTx(tx, missionId, node.owner, targetBranchRef);
        const existingEvidence = JSON.parse(node.evidence) as EvidenceEntry[];
        let currentPatchId: string | null = null;
        let scopeHeadSha: string | null = null;
        let reviewedViaChain = false;
        let reviewedChainOrigin: string | null = null;
        if (gitCtx.isGit && gitCtx.workspacePath && gitCtx.baseRef) {
          const scope = verifyGitScope({
            worktreePath: gitCtx.workspacePath,
            baseRef: gitCtx.baseRef,
            targetBranchRef: gitCtx.targetBranchRef,
            ownedPaths: gitCtx.ownedPaths,
            nodePaths,
            missionKind,
          });
          scopeHeadSha = scope.headSha;
          currentPatchId = scope.patchId;
          // Candidate digest must always match workspace HEAD when full SHA.
          if (isFullCommitSha(op.candidateDigest) && scope.headSha !== op.candidateDigest) {
            throw new SwarmDomainError({
              status: "conflict",
              code: "head-digest-mismatch",
              message: `Candidate digest ${op.candidateDigest.slice(0, 12)} does not match workspace HEAD ${scope.headSha.slice(0, 12)}`,
            });
          }
          // Reviewed digest may differ from HEAD ONLY via a host-verified unbroken clean-rebase chain
          // preserving the exact same non-empty patch-id.
          if (isFullCommitSha(op.reviewedDigest) && scope.headSha !== op.reviewedDigest) {
            const chain = verifyCleanRebaseChain({
              evidence: existingEvidence,
              anchorDigest: op.reviewedDigest,
              candidateDigest: scope.headSha,
              currentPatchId: scope.patchId,
            });
            if (!chain.matched) {
              throw new SwarmDomainError({
                status: "conflict",
                code: "head-digest-mismatch",
                message: `Reviewed digest ${op.reviewedDigest.slice(0, 12)} does not match workspace HEAD ${scope.headSha.slice(0, 12)} without a valid clean-rebase chain`,
              });
            }
            reviewedViaChain = true;
            reviewedChainOrigin = chain.originSha;
          }
          const submittedSha = lastSubmittedHeadSha(existingEvidence);
          if (submittedSha !== null && submittedSha !== scope.headSha) {
            const subWaiver = verifyCleanRebaseChain({
              evidence: existingEvidence,
              anchorDigest: submittedSha,
              candidateDigest: scope.headSha,
              currentPatchId: scope.patchId,
            });
            if (!subWaiver.matched) {
              throw new SwarmDomainError({
                status: "conflict",
                code: "head-digest-mismatch",
                message: `Workspace HEAD ${scope.headSha.slice(0, 12)} differs from submitted HEAD ${submittedSha.slice(0, 12)} without a valid clean-rebase waiver chain`,
              });
            }
          }
        }

        const effectiveReviewedForGate = reviewedViaChain ? op.candidateDigest : op.reviewedDigest;
        const waiver = assertIndependentReviewGate({
          tx,
          missionId,
          policy,
          node,
          reviewer,
          reviewerActorKind: actor.kind,
          missionKind,
          candidateDigest: op.candidateDigest,
          reviewedDigest: effectiveReviewedForGate,
          currentPatchId,
          evidenceRefs: op.evidenceRefs,
        });
        const acceptedDigest = reviewedViaChain ? op.candidateDigest : op.reviewedDigest;
        // Only stamp patchId onto acceptance evidence when HEAD actually matches the accepted SHA (or verified chain).
        const stampPatchId =
          reviewedViaChain ||
          waiver.viaWaiver ||
          (scopeHeadSha !== null && scopeHeadSha === acceptedDigest)
            ? (waiver.patchId ?? currentPatchId)
            : null;
        const ev = existingEvidence;
        for (const ref of op.evidenceRefs) {
          ev.push({
            kind: "acceptance",
            ref,
            digest: acceptedDigest,
            ...(stampPatchId ? { patchId: stampPatchId } : {}),
            ...(scopeHeadSha !== null && scopeHeadSha === acceptedDigest ? { toSha: scopeHeadSha } : {}),
            ...(reviewedViaChain && reviewedChainOrigin ? { fromSha: reviewedChainOrigin } : {}),
            by: reviewer.name,
            at: now,
          });
        }
        if (waiver.viaWaiver && waiver.patchId && waiver.originSha) {
          ev.push({
            kind: "rebase-waiver",
            ref: `waiver:rebase:${node.id}:${acceptedDigest.slice(0, 12)}`,
            digest: acceptedDigest,
            patchId: waiver.patchId,
            fromSha: waiver.originSha,
            toSha: acceptedDigest,
            by: reviewer.name,
            note: `Chained clean-rebase waiver (depth ${waiver.chainLength})`,
            at: now,
          });
        }
        tx.update(swarmNodesTable)
          .set({
            state: "accepted",
            reviewer: reviewer.name,
            digest: acceptedDigest,
            evidence: JSON.stringify(ev),
            rev: node.rev + 1,
          })
          .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, node.id)))
          .run();
        changes.push(`accept:${node.id}`);
        break;
      }
    }
  }

  // Persist versioned plan snapshot
  const patchText = JSON.stringify({ baseRev, planRev: nextPlanRev, reason, ops }, null, 2);
  const patchArt = artifacts.storeTextInTx(tx, {
    mission: missionId,
    owner: actor.principalId,
    rootId: mission.rootId,
    purpose: "patch",
    text: patchText,
    mime: "application/json",
    now,
  });

  const baseline = computeBaselineSummaryInTx(tx, missionId);
  tx.insert(swarmPlansTable)
    .values({
      m: missionId,
      rev: nextPlanRev,
      baseRev,
      patch: JSON.stringify(ops),
      author: actor.badge,
      reason,
      baseline: JSON.stringify(baseline),
      at: now,
    })
    .run();

  tx.update(swarmMissionsTable)
    .set({ planRev: nextPlanRev, rev: nextMissionRev, updated: now, lastActivityAt: now })
    .where(eq(swarmMissionsTable.id, missionId))
    .run();

  emitSwarmRecord(
    tx,
    SwarmPlanChanged,
    {
      v: 1,
      mission: missionId,
      rev: nextMissionRev,
      at: now,
      actorId: actor.principalId,
      epoch: mission.epoch,
      baseRev,
      planRev: nextPlanRev,
      patchRef: patchArt.ref,
    },
    {
      mission: missionId,
      rev: nextMissionRev,
      at: now,
      actorId: actor.principalId,
      epoch: mission.epoch,
      sections: ["plan", "metrics", "overview"],
      entityIds: changes,
      actionable: true,
    },
  );

  return { rev: nextMissionRev, planRev: nextPlanRev, changes };
}

/**
 * Report node work progress, submission, rejection (unrolling fix + re-review nodes), or acceptance (`swarm.work.report`).
 */
export function reportWorkInTx(params: {
  tx: SwarmTx;
  missionId: string;
  actor: SwarmActor;
  nodeId: string;
  state: NodeState;
  refs?: readonly string[];
  digest?: string;
  waitingOn?: readonly string[];
  note?: string;
  reviewer?: string;
  creditedRounds?: number;
  journal?: SubagentJournalLike;
  now: number;
}): { rev: number; planRev: number; node: NodeView } {
  const { tx, missionId, actor, nodeId, state, now } = params;
  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const node = requireNodeInTx(tx, missionId, nodeId);
  const policy: MissionPolicy = {
    ...DEFAULT_MISSION_POLICY,
    ...(JSON.parse(mission.policy) as Partial<MissionPolicy>),
  };
  const missionKind = missionKindOf(mission);

  // ACL: workers can only report on their own assigned node or review a node they don't own
  if (actor.kind === "member" && actor.role !== "coordinator") {
    const isOwner = node.owner === actor.memberName;
    const isReviewerReport =
      (state === "accepted" || state === "rejected") && node.owner !== actor.memberName;
    if (!isOwner && !isReviewerReport) {
      throw new SwarmDeniedError("not-assigned-node", `Member "${actor.memberName}" cannot report on node "${nodeId}"`);
    }
  }

  // Reviewer identity comes from the authenticated caller only; a payload `reviewer` is never trusted.
  const reviewer = state === "accepted" ? authenticatedReviewer(actor, params.reviewer) : null;
  const nodePaths = JSON.parse(node.paths) as string[];
  const targetBranchRef = missionTargetBranchOf(mission);
  const existingEvidence = JSON.parse(node.evidence) as EvidenceEntry[];
  let currentPatchId: string | null = null;
  let scopeHeadSha: string | null = null;
  let hostRebaseHop: { fromSha: string; toSha: string; patchId: string } | null = null;
  let acceptanceWaiver: CleanRebaseWaiverResult | null = null;

  // Enforce submit gates: unread non-channel mentions, running jobs, and host git diff scope.
  if (state === "submitted") {
    const submitter = actor.kind === "member" ? actor.memberName : node.owner;
    if (submitter !== null) {
      const unreadMentions = findUnreadNonChannelMentionsInTx(tx, missionId, submitter);
      if (unreadMentions.length > 0) {
        throw new SwarmDomainError({
          status: "blocked",
          code: "unread-mentions",
          message: `Cannot submit node "${nodeId}" with unread non-channel mention(s): ${unreadMentions.map((s) => `#${s}`).join(", ")}`,
          evidenceRefs: unreadMentions.map((s) => `post:${s}`),
        });
      }
    }
    const runningJobs = findRunningJobsInTx(tx, missionId, {
      member: submitter,
      nodeId,
    });
    if (runningJobs.length > 0) {
      throw new SwarmDomainError({
        status: "blocked",
        code: "running-jobs-block-submit",
        message: `Cannot submit node "${nodeId}" while job(s) are running: ${runningJobs.join(", ")}`,
        evidenceRefs: runningJobs,
      });
    }
    const gitCtx = resolveWorkspaceGitContextInTx(tx, missionId, submitter, targetBranchRef);
    if (gitCtx.isGit && gitCtx.workspacePath && gitCtx.baseRef) {
      const scope = verifyGitScope({
        worktreePath: gitCtx.workspacePath,
        baseRef: gitCtx.baseRef,
        targetBranchRef: gitCtx.targetBranchRef,
        ownedPaths: gitCtx.ownedPaths,
        nodePaths,
        missionKind,
      });
      scopeHeadSha = scope.headSha;
      currentPatchId = scope.patchId;
      if (isFullCommitSha(params.digest) && scope.headSha !== params.digest) {
        throw new SwarmDomainError({
          status: "conflict",
          code: "head-digest-mismatch",
          message: `Submitted digest ${params.digest.slice(0, 12)} does not match workspace HEAD ${scope.headSha.slice(0, 12)}`,
        });
      }
      // Host-verified clean-rebase hop producer: when a new commit SHA preserves the EXACT same
      // non-empty patch-id as the latest host-recorded commit on this node, append a verified
      // `rebase-waiver` edge so chains (A -> B -> C) stay auditable end-to-end.
      if (scope.patchId !== null) {
        const prevAnchor = latestVerifiedCommitWithPatchId(existingEvidence);
        if (
          prevAnchor !== null &&
          prevAnchor.sha !== scope.headSha &&
          prevAnchor.patchId === scope.patchId
        ) {
          hostRebaseHop = {
            fromSha: prevAnchor.sha,
            toSha: scope.headSha,
            patchId: scope.patchId,
          };
        }
      }
    }
  }

  // Enforce independent review gate, running reviewer jobs/subagents, and git diff scope on acceptance!
  if (reviewer !== null) {
    if (missionKind === "artifact" && actor.kind !== "owner") {
      throw new SwarmDeniedError(
        "artifact-owner-acceptance-only",
        `Artifact mission node "${node.id}" requires explicit owner acceptance`,
      );
    }
    const runningJobs = findRunningJobsInTx(tx, missionId, {
      member: reviewer.name,
      nodeId,
    });
    if (runningJobs.length > 0) {
      throw new SwarmDomainError({
        status: "blocked",
        code: "reviewer-job-running",
        message: `Cannot accept node "${nodeId}" while job(s) are running: ${runningJobs.join(", ")}`,
        evidenceRefs: runningJobs,
      });
    }
    const reviewerSession = getReviewerSessionInTx(tx, missionId, reviewer);
    const runningSubagents = findRunningSubagentsInJournal(params.journal, reviewerSession);
    if (runningSubagents.length > 0) {
      throw new SwarmDomainError({
        status: "blocked",
        code: "reviewer-subagent-running",
        message: `Cannot accept node "${nodeId}" while reviewer subagent(s) are running: ${runningSubagents.join(", ")}`,
        evidenceRefs: runningSubagents,
      });
    }
    const candidateDigest = node.digest ?? params.digest;
    const reviewedDigest = params.digest ?? node.digest;
    if (!candidateDigest || !reviewedDigest) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "digest-required-for-acceptance",
        message: "Accepting a work node requires a verified candidate and reviewed digest",
      });
    }
    let effectiveReviewed = reviewedDigest;
    const gitCtx = resolveWorkspaceGitContextInTx(tx, missionId, node.owner, targetBranchRef);
    if (gitCtx.isGit && gitCtx.workspacePath && gitCtx.baseRef) {
      const scope = verifyGitScope({
        worktreePath: gitCtx.workspacePath,
        baseRef: gitCtx.baseRef,
        targetBranchRef: gitCtx.targetBranchRef,
        ownedPaths: gitCtx.ownedPaths,
        nodePaths,
        missionKind,
      });
      scopeHeadSha = scope.headSha;
      currentPatchId = scope.patchId;
      // Candidate digest must always match workspace HEAD when full SHA.
      if (isFullCommitSha(candidateDigest) && scope.headSha !== candidateDigest) {
        throw new SwarmDomainError({
          status: "conflict",
          code: "head-digest-mismatch",
          message: `Candidate digest ${candidateDigest.slice(0, 12)} does not match workspace HEAD ${scope.headSha.slice(0, 12)}`,
        });
      }
      // Reviewed digest may reference an earlier commit A ONLY when there is a host-verified
      // unbroken clean-rebase chain A -> ... -> HEAD matching the exact same non-empty patch-id.
      if (isFullCommitSha(reviewedDigest) && scope.headSha !== reviewedDigest) {
        const chain = verifyCleanRebaseChain({
          evidence: existingEvidence,
          anchorDigest: reviewedDigest,
          candidateDigest: scope.headSha,
          currentPatchId: scope.patchId,
        });
        if (!chain.matched) {
          throw new SwarmDomainError({
            status: "conflict",
            code: "head-digest-mismatch",
            message: `Reviewed digest ${reviewedDigest.slice(0, 12)} does not match workspace HEAD ${scope.headSha.slice(0, 12)} without a valid clean-rebase chain`,
          });
        }
        effectiveReviewed = scope.headSha;
      }
      const submittedSha = lastSubmittedHeadSha(existingEvidence);
      if (submittedSha !== null && submittedSha !== scope.headSha) {
        const subWaiver = verifyCleanRebaseChain({
          evidence: existingEvidence,
          anchorDigest: submittedSha,
          candidateDigest: scope.headSha,
          currentPatchId: scope.patchId,
        });
        if (!subWaiver.matched) {
          throw new SwarmDomainError({
            status: "conflict",
            code: "head-digest-mismatch",
            message: `Workspace HEAD ${scope.headSha.slice(0, 12)} differs from submitted HEAD ${submittedSha.slice(0, 12)} without a valid clean-rebase waiver chain`,
          });
        }
      }
    }
    acceptanceWaiver = assertIndependentReviewGate({
      tx,
      missionId,
      policy,
      node,
      reviewer,
      reviewerActorKind: actor.kind,
      missionKind,
      candidateDigest,
      reviewedDigest: effectiveReviewed,
      currentPatchId,
      evidenceRefs: params.refs ?? existingEvidence.map((e) => e.ref),
    });
  }

  const evidence = existingEvidence;
  const effectiveReviewedDigest = scopeHeadSha ?? params.digest ?? node.digest ?? null;
  // Never stamp a patch-id computed from HEAD B onto submitted/accepted digest A.
  const canStampPatchId =
    state === "submitted"
      ? scopeHeadSha !== null && (!isFullCommitSha(params.digest) || scopeHeadSha === params.digest)
      : reviewer !== null
        ? Boolean(acceptanceWaiver?.viaWaiver) ||
          (scopeHeadSha !== null && effectiveReviewedDigest !== null && scopeHeadSha === effectiveReviewedDigest)
        : false;
  const recordPatchId = canStampPatchId ? (acceptanceWaiver?.patchId ?? currentPatchId) : null;
  const recordToSha =
    scopeHeadSha !== null &&
    ((state === "submitted" && (!isFullCommitSha(params.digest) || scopeHeadSha === params.digest)) ||
      (reviewer !== null && effectiveReviewedDigest !== null && scopeHeadSha === effectiveReviewedDigest))
      ? scopeHeadSha
      : null;
  for (const ref of params.refs ?? []) {
    evidence.push({
      kind: state,
      ref,
      ...(params.digest === undefined ? {} : { digest: params.digest }),
      ...(recordPatchId ? { patchId: recordPatchId } : {}),
      ...(recordToSha ? { toSha: recordToSha } : {}),
      by: actor.badge,
      ...(params.note === undefined ? {} : { note: params.note }),
      at: now,
    });
  }
  if ((params.refs === undefined || params.refs.length === 0) && state === "submitted" && (currentPatchId || scopeHeadSha)) {
    evidence.push({
      kind: "submitted",
      ref: `patch:${nodeId}:${(currentPatchId ?? scopeHeadSha ?? "head").slice(0, 12)}`,
      ...(params.digest === undefined ? {} : { digest: params.digest }),
      ...(recordPatchId ? { patchId: recordPatchId } : {}),
      ...(recordToSha ? { toSha: recordToSha } : {}),
      by: actor.badge,
      at: now,
    });
  }
  if (hostRebaseHop !== null) {
    evidence.push({
      kind: "rebase-waiver",
      ref: `waiver:rebase:${nodeId}:${hostRebaseHop.fromSha.slice(0, 12)}-${hostRebaseHop.toSha.slice(0, 12)}`,
      digest: hostRebaseHop.toSha,
      patchId: hostRebaseHop.patchId,
      fromSha: hostRebaseHop.fromSha,
      toSha: hostRebaseHop.toSha,
      by: actor.badge,
      note: "Host-verified clean rebase matching patch-id",
      at: now,
    });
  }
  if (acceptanceWaiver?.viaWaiver && acceptanceWaiver.patchId && acceptanceWaiver.originSha && reviewer !== null) {
    const toSha = params.digest ?? node.digest ?? "";
    evidence.push({
      kind: "rebase-waiver",
      ref: `waiver:rebase:${nodeId}:${toSha.slice(0, 12)}`,
      digest: toSha,
      patchId: acceptanceWaiver.patchId,
      fromSha: acceptanceWaiver.originSha,
      toSha,
      by: reviewer.name,
      note: `Chained clean-rebase waiver (depth ${acceptanceWaiver.chainLength})`,
      at: now,
    });
  }

  const nextNodeRev = node.rev + 1;
  const nextMissionRev = mission.rev + 1;
  let nextPlanRev = mission.planRev;
  const nextCredited =
    params.creditedRounds !== undefined
      ? Math.max(node.creditedRounds, params.creditedRounds)
      : node.creditedRounds;

  tx.update(swarmNodesTable)
    .set({
      state,
      ...(params.digest !== undefined ? { digest: params.digest } : {}),
      ...(params.waitingOn !== undefined ? { waits: JSON.stringify(params.waitingOn) } : {}),
      ...(reviewer !== null
        ? { reviewer: reviewer.name }
        : {}),
      creditedRounds: nextCredited,
      evidence: JSON.stringify(evidence),
      rev: nextNodeRev,
    })
    .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, nodeId)))
    .run();

  // On rejection, unroll follow-up fix + re-review nodes forward (NEVER a back edge! Section 3.6)
  if (state === "rejected") {
    nextPlanRev = mission.planRev + 1;
    const fixId = `${node.id}-fix-r${nextPlanRev}`;
    const reviewId = `${node.id}-review-r${nextPlanRev}`;
    tx.insert(swarmNodesTable)
      .values({
        m: missionId,
        id: fixId,
        thread: node.thread,
        title: `Fix: ${node.title}`.slice(0, 200),
        kind: "fix",
        estimate: 1,
        creditedRounds: 0,
        state: "ready",
        required: node.required,
        owner: node.owner, // Same pinned writer fixes the reviewed candidate! (Section 5: 2E)
        reviewer: null,
        paths: node.paths,
        criteria: node.criteria,
        waits: "[]",
        evidence: "[]",
        digest: null,
        rev: 1,
      })
      .run();
    tx.insert(swarmNodesTable)
      .values({
        m: missionId,
        id: reviewId,
        thread: node.thread,
        title: `Re-review: ${node.title}`.slice(0, 200),
        kind: "review",
        estimate: 1,
        creditedRounds: 0,
        state: "ready",
        required: node.required,
        owner: actor.kind === "member" && actor.memberName !== node.owner ? actor.memberName : null,
        reviewer: null,
        paths: "[]",
        criteria: node.criteria,
        waits: "[]",
        evidence: "[]",
        digest: null,
        rev: 1,
      })
      .run();

    // Forward-only unrolled edges: node -> fix -> re-review
    tx.insert(swarmEdgesTable)
      .values({ m: missionId, pred: node.id, succ: fixId, kind: "review", introduced: nextPlanRev, removed: null })
      .run();
    tx.insert(swarmEdgesTable)
      .values({ m: missionId, pred: fixId, succ: reviewId, kind: "review", introduced: nextPlanRev, removed: null })
      .run();

    // Mark original rejected node as no longer directly blocking final gate since fix+review carry the gate
    tx.update(swarmNodesTable)
      .set({ required: 0 })
      .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, node.id)))
      .run();
  }

  tx.update(swarmMissionsTable)
    .set({ rev: nextMissionRev, planRev: nextPlanRev, updated: now, lastActivityAt: now })
    .where(eq(swarmMissionsTable.id, missionId))
    .run();

  emitSwarmRecord(
    tx,
    SwarmNodeChanged,
    {
      v: 1,
      mission: missionId,
      rev: nextMissionRev,
      at: now,
      actorId: actor.principalId,
      epoch: mission.epoch,
      node: nodeId,
      nodeRev: nextNodeRev,
      state,
      ...(node.owner === null ? {} : { member: node.owner }),
    },
    {
      mission: missionId,
      rev: nextMissionRev,
      at: now,
      actorId: actor.principalId,
      epoch: mission.epoch,
      sections: ["plan", "metrics", "overview"],
      entityIds: [`node:${nodeId}`],
      actionable: true,
    },
  );

  if (params.refs !== undefined && params.refs.length > 0) {
    tx.emit(SwarmEvidenceAdded, {
      v: 1,
      mission: missionId,
      rev: nextMissionRev,
      at: now,
      actorId: actor.principalId,
      epoch: mission.epoch,
      node: nodeId,
      digest: params.digest ?? node.digest ?? "none",
      ref: params.refs[0]!,
    });
  }

  const updated = tx
    .select()
    .from(swarmNodesTable)
    .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, nodeId)))
    .get()!;

  return {
    rev: nextMissionRev,
    planRev: nextPlanRev,
    node: toNodeView(updated),
  };
}

export function requireNodeInTx(
  tx: SwarmTx,
  missionId: string,
  nodeId: string,
  expectedRev?: number,
) {
  const node = tx
    .select()
    .from(swarmNodesTable)
    .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, nodeId)))
    .get();
  if (node === undefined) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "node-not-found",
      message: `Work node "${nodeId}" does not exist in this mission`,
    });
  }
  if (expectedRev !== undefined && node.rev !== expectedRev) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "node-revision-mismatch",
      message: `Node "${nodeId}" rev mismatch: expected ${expectedRev}, current is ${node.rev}`,
      currentRev: node.rev,
    });
  }
  return node;
}

export function computeResidualWeight(node: typeof swarmNodesTable.$inferSelect): number | null {
  const state = node.state as NodeState;
  if (state === "accepted" || state === "superseded" || state === "dropped") return 0;
  if (node.kind === "barrier") return 0;
  if (node.estimate === null) return null;
  // Last positive step persists until acceptance! (Section 3.6)
  return Math.max(1, node.estimate - Math.min(node.estimate - 1, node.creditedRounds));
}

export function toNodeView(row: typeof swarmNodesTable.$inferSelect): NodeView {
  return {
    id: row.id,
    thread: row.thread,
    title: row.title,
    kind: row.kind as NodeKind,
    estimate: row.estimate,
    creditedRounds: row.creditedRounds,
    residual: computeResidualWeight(row),
    state: row.state as NodeState,
    required: row.required === 1,
    owner: row.owner,
    reviewer: row.reviewer,
    paths: JSON.parse(row.paths) as string[],
    criteria: JSON.parse(row.criteria) as string[],
    waits: JSON.parse(row.waits) as string[],
    evidence: JSON.parse(row.evidence) as EvidenceEntry[],
    digest: row.digest,
    rev: row.rev,
  };
}

function computeBaselineSummaryInTx(tx: SwarmTx, missionId: string) {
  const nodes = tx
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all()
    .filter((n) => n.kind !== "coordination" && n.state !== "superseded" && n.state !== "dropped");
  const edges = tx
    .select()
    .from(swarmEdgesTable)
    .where(and(eq(swarmEdgesTable.m, missionId), isNull(swarmEdgesTable.removed)))
    .all();

  const complete = nodes.length > 0 && nodes.every((n) => n.kind === "barrier" || n.estimate !== null);
  if (!complete) return { baselineSpan: null, nodeCount: nodes.length };

  const nodeIds = new Set(nodes.map((n) => n.id));
  const weightOf = new Map(nodes.map((n) => [n.id, n.kind === "barrier" ? 0 : (n.estimate ?? 0)]));
  const longest = longestPathLength(
    [...nodeIds],
    edges.filter((e) => nodeIds.has(e.pred) && nodeIds.has(e.succ)),
    (id) => weightOf.get(id) ?? 0,
  );
  return { baselineSpan: longest, nodeCount: nodes.length };
}

export function longestPathLength(
  nodeIds: readonly string[],
  edges: readonly { pred: string; succ: string }[],
  weight: (id: string) => number,
): number {
  const set = new Set(nodeIds);
  const inDeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const preds = new Map<string, string[]>();
  for (const id of set) {
    inDeg.set(id, 0);
    adj.set(id, []);
    preds.set(id, []);
  }
  for (const e of edges) {
    if (!set.has(e.pred) || !set.has(e.succ) || e.pred === e.succ) continue;
    adj.get(e.pred)!.push(e.succ);
    preds.get(e.succ)!.push(e.pred);
    inDeg.set(e.succ, (inDeg.get(e.succ) ?? 0) + 1);
  }
  const queue: string[] = [];
  for (const [id, d] of inDeg) {
    if (d === 0) queue.push(id);
  }
  const earliest = new Map<string, number>();
  let maxVal = 0;
  while (queue.length > 0) {
    const u = queue.shift()!;
    let bestPred = 0;
    for (const p of preds.get(u) ?? []) {
      bestPred = Math.max(bestPred, earliest.get(p) ?? 0);
    }
    const val = bestPred + weight(u);
    earliest.set(u, val);
    if (val > maxVal) maxVal = val;
    for (const v of adj.get(u) ?? []) {
      const nd = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nd);
      if (nd === 0) queue.push(v);
    }
  }
  return maxVal;
}

/** Check finish gates: every required node must be accepted with evidence! */
export function checkFinishGates(
  dbOrTx: PluginDb | SwarmTx,
  missionId: string,
): { ready: boolean; missingGates: string[] } {
  const client = "client" in dbOrTx ? dbOrTx.client : dbOrTx;
  const nodes = client
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all()
    .filter((n) => n.kind !== "coordination" && n.required === 1);

  const missingGates: string[] = [];
  for (const n of nodes) {
    if (n.state !== "accepted") {
      missingGates.push(`Node "${n.id}" (${n.title}) is ${n.state}, not accepted`);
    } else {
      const ev = JSON.parse(n.evidence) as EvidenceEntry[];
      if (ev.length === 0) {
        missingGates.push(`Node "${n.id}" lacks acceptance evidence`);
      }
    }
  }
  return { ready: missingGates.length === 0, missingGates };
}

export function buildThreadViews(db: PluginDb, missionId: string): ThreadView[] {
  const threads = db.client
    .select()
    .from(swarmThreadsTable)
    .where(eq(swarmThreadsTable.m, missionId))
    .orderBy(asc(swarmThreadsTable.ordinal), asc(swarmThreadsTable.id))
    .all();
  const nodes = db.client
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all()
    .filter((n) => n.kind !== "coordination");

  return threads.map((t) => {
    const tNodes = nodes.filter((n) => n.thread === t.id && n.state !== "superseded" && n.state !== "dropped");
    const required = tNodes.filter((n) => n.required === 1);
    const accepted = required.filter((n) => n.state === "accepted");
    const blocked = tNodes.filter((n) => n.state === "blocked" || n.state === "rejected");
    const active = tNodes.filter((n) => n.state === "running" || n.state === "claimed" || n.state === "submitted");

    const state: ThreadView["state"] =
      required.length > 0 && accepted.length === required.length
        ? "accepted"
        : blocked.length > 0
          ? "blocked"
          : active.length > 0
            ? "active"
            : "pending";

    const ownedPaths = [...new Set(tNodes.flatMap((n) => JSON.parse(n.paths) as string[]))].sort();
    const evidenceRefs = [
      ...new Set(tNodes.flatMap((n) => (JSON.parse(n.evidence) as EvidenceEntry[]).map((e) => e.ref))),
    ].slice(0, 16);
    const writer = tNodes.find((n) => n.owner !== null)?.owner ?? undefined;
    const reviewer = tNodes.find((n) => n.reviewer !== null)?.reviewer ?? undefined;
    const currentDigest = [...tNodes].reverse().find((n) => n.digest !== null)?.digest ?? null;
    const nextPending = tNodes.find((n) => n.state !== "accepted");

    return {
      id: t.id,
      phase: t.phase,
      ordinal: t.ordinal,
      title: t.title,
      goal: t.goal,
      criteria: JSON.parse(t.criteria) as string[],
      state,
      nodeCount: tNodes.length,
      acceptedCount: accepted.length,
      requiredCount: required.length,
      ownedPaths,
      reviewerPair: writer || reviewer ? { ...(writer ? { writer } : {}), ...(reviewer ? { reviewer } : {}) } : null,
      currentDigest,
      nextGate: nextPending ? `${nextPending.title} (${nextPending.state})` : null,
      blockers: blocked.map((b) => `${b.id}: ${b.title}`),
      evidenceRefs,
      rev: t.rev,
    };
  });
}

export function getPlanView(params: {
  db: PluginDb;
  missionId: string;
  threadFilter?: string;
  now: number;
}) {
  const { db, missionId, threadFilter, now } = params;
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const goal = JSON.parse(mission.goal) as Goal;
  const phases = db.client
    .select()
    .from(swarmPhasesTable)
    .where(eq(swarmPhasesTable.m, missionId))
    .orderBy(asc(swarmPhasesTable.ordinal), asc(swarmPhasesTable.id))
    .all()
    .map((p) => ({ id: p.id, title: p.title, ordinal: p.ordinal }));

  const allThreads = buildThreadViews(db, missionId);
  const threads = threadFilter ? allThreads.filter((t) => t.id === threadFilter) : allThreads;

  const rawNodes = db.client
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .orderBy(asc(swarmNodesTable.id))
    .all()
    .filter((n) => n.kind !== "coordination" && (threadFilter === undefined || n.thread === threadFilter));
  const nodes = rawNodes.map(toNodeView);
  const nodeIdSet = new Set(nodes.map((n) => n.id));

  const rawEdges = db.client
    .select()
    .from(swarmEdgesTable)
    .where(and(eq(swarmEdgesTable.m, missionId), isNull(swarmEdgesTable.removed)))
    .all()
    .filter((e) => nodeIdSet.has(e.pred) && nodeIdSet.has(e.succ));
  const edges: EdgeView[] = rawEdges.map((e) => ({
    pred: e.pred,
    succ: e.succ,
    kind: e.kind as EdgeKind,
    introduced: e.introduced,
    removed: e.removed,
  }));

  // Read-only AGY-compatible plan.json export (Section 3.6)
  const predsByNode = new Map<string, string[]>();
  for (const e of edges) {
    const list = predsByNode.get(e.succ) ?? [];
    list.push(e.pred);
    predsByNode.set(e.succ, list);
  }
  const agyPlanJson: AgyPlanJson = {
    goal: goal.title,
    planRev: mission.planRev,
    threads: threads.map((t) => ({
      id: t.id,
      title: t.title,
      phase: t.phase,
      tasks: nodes
        .filter((n) => n.thread === t.id)
        .map((n) => ({
          id: n.id,
          title: n.title,
          state: n.state,
          owner: n.owner,
          dependsOn: (predsByNode.get(n.id) ?? []).sort(),
        })),
    })),
  };

  return {
    mission: missionId,
    planRev: mission.planRev,
    goal,
    phases,
    threads,
    nodes,
    edges,
    agyPlanJson,
    asOf: now,
    rev: mission.rev,
  };
}
