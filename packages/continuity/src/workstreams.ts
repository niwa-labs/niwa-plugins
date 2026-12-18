/**
 * Living Blackboard Workstreams & Overview Projection (Specification Sections 4, 9.1).
 *
 * - Point-level stream attribution so one session can span multiple goals and two
 *   independent sessions with the same goal/object converge automatically.
 * - Never auto-merges on cwd alone or ambiguous candidates.
 * - Persistent `excluded` disposition on manual unlink so replay never re-attaches.
 * - Zero-LLM reads with portable signed cursors and consistent `at` snapshots.
 */

import { and, asc, desc, eq, gt, inArray, lte, or } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";

import {
  canonicalSha256,
  decodeSignedCursor,
  encodeSignedCursor,
  fault,
} from "./contracts.ts";
import type {
  Actor,
  Board,
  CapsuleHandoff,
  Change,
  ChangeKind,
  DistillPath,
  Fact,
  Health,
  Line,
  Link,
  LinkKind,
  Page,
  Point,
  PointKind,
  PointStatus,
  Run,
  Signal,
  Source,
  SourceKind,
  Ws,
  WsDetail,
  WsState,
} from "./contracts.ts";
import { isMachineNoise, sanitizeDisplayLine } from "./distill.ts";
import type { ExtractedPointDraft } from "./distill.ts";
import { makeId, publishEvent } from "./journal.ts";
import type { ContinuityTx } from "./journal.ts";
import {
  continuityCapsulesTable,
  continuityChangesTable,
  continuityDistillJobsTable,
  continuityEvidenceLinksTable,
  continuityOffsetsTable,
  continuityPointsTable,
  continuityReturnTriggersTable,
  continuitySignalRefsTable,
  continuitySourceAliasesTable,
  continuitySourceDetailsTable,
  continuitySourcesTable,
  continuityWorkstreamLinksTable,
  continuityWorkstreamsTable,
} from "./schema.ts";
import { toSourceView, resolveScopeFromVerifiedRoot } from "./sources.ts";
import type { z } from "zod";
import type { SwarmRollup } from "@niwa-labs/niwa-swarm/records";

export interface StoredWorkstreamSummary {
  readonly delta: Line | null;
  readonly understanding: Line[];
  readonly openLoops: number;
  readonly sessionCount: number;
  readonly disputed: boolean;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "then", "have", "will", "been",
  "are", "was", "were", "not", "but", "all", "any", "can", "use", "using", "work", "task", "session",
  "для", "что", "как", "или", "при", "над", "под", "без", "это", "все", "уже", "еще", "ещё", "после",
]);

function significantTokens(text: string): Set<string> {
  const tokens = text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}_:-]{3,}/gu) ?? [];
  const out = new Set<string>();
  for (const t of tokens) {
    if (!STOP_WORDS.has(t)) out.add(t);
  }
  return out;
}

function tokenOverlapScore(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) {
    if (b.has(t)) shared += 1;
  }
  return shared / Math.min(a.size, b.size);
}

/** Record an indexed change item visible in `continuity.changes.list` and `continuity.overview`. */
export function recordChange(
  tx: ContinuityTx,
  params: {
    readonly scope: string;
    readonly seq: number;
    readonly streamId: string | null;
    readonly at: number;
    readonly text: string;
    readonly refs: readonly string[];
    readonly kind: ChangeKind;
  },
): string {
  const id = makeId("chg");
  tx.insert(continuityChangesTable)
    .values({
      id,
      scope: params.scope,
      seq: params.seq,
      streamId: params.streamId,
      atMs: params.at,
      text: params.text.trim().slice(0, 240) || params.kind,
      refsJson: JSON.stringify(params.refs.slice(0, 64)),
      kind: params.kind,
    })
    .run();
  return id;
}

/** Build `Ws` summary DTO from DB row. */
export function toWsView(row: typeof continuityWorkstreamsTable.$inferSelect): Ws {
  const summary = JSON.parse(row.summaryJson) as StoredWorkstreamSummary;
  return {
    id: row.id,
    scope: row.scope,
    title: row.title,
    goal: row.goal,
    state: row.state as WsState,
    rev: row.rev,
    changedAt: row.changedAt,
    delta: summary.delta,
    openLoops: summary.openLoops,
    sessionCount: summary.sessionCount,
    disputed: summary.disputed,
  };
}

/** Load evidence refs for a point id. */
export function getPointEvidenceRefs(
  client: ContinuityTx | PluginDb["client"],
  pointId: string,
): string[] {
  return client
    .select({ evidenceId: continuityEvidenceLinksTable.evidenceId })
    .from(continuityEvidenceLinksTable)
    .where(and(eq(continuityEvidenceLinksTable.targetKind, "point"), eq(continuityEvidenceLinksTable.targetId, pointId)))
    .all()
    .map((r) => r.evidenceId)
    .slice(0, 64);
}

/** Rebuild a workstream's materialized summary (delta, understanding, openLoops, sessionCount, disputed). */
export function rebuildWorkstreamProjection(
  tx: ContinuityTx,
  streamId: string,
  now: number,
  changeType: "created" | "projection" | "status" | "link" | "unlink" = "projection",
): Ws {
  const ws = tx
    .select()
    .from(continuityWorkstreamsTable)
    .where(eq(continuityWorkstreamsTable.id, streamId))
    .get();
  if (ws === undefined) throw fault("NOT_FOUND", `Workstream ${streamId} not found`);

  const ptLinks = tx
    .select({ ref: continuityWorkstreamLinksTable.ref, disposition: continuityWorkstreamLinksTable.disposition })
    .from(continuityWorkstreamLinksTable)
    .where(
      and(
        eq(continuityWorkstreamLinksTable.streamId, streamId),
        eq(continuityWorkstreamLinksTable.kind, "point"),
        inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
      ),
    )
    .all();

  const ptIds = ptLinks.map((l) => l.ref);
  const points =
    ptIds.length === 0
      ? []
      : tx
          .select()
          .from(continuityPointsTable)
          .where(inArray(continuityPointsTable.id, ptIds))
          .orderBy(desc(continuityPointsTable.atMs), asc(continuityPointsTable.id))
          .all()
          .filter((p) => p.status !== "withdrawn");

  let delta: Line | null = null;
  const understanding: Line[] = [];
  let openLoops = 0;
  const capsuleIds = new Set<string>();
  const linkedEvidenceIds = new Set<string>();

  for (const pt of points) {
    if (pt.capsuleId) capsuleIds.add(pt.capsuleId);
    if (pt.kind === "loop" && pt.status === "open") openLoops += 1;
    const refs = getPointEvidenceRefs(tx, pt.id);
    if (refs.length === 0) continue;
    for (const r of refs) linkedEvidenceIds.add(r);
    if (delta === null && pt.actor !== "tool" && !isMachineNoise(pt.body)) {
      const cleanDelta = sanitizeDisplayLine(pt.body, 160);
      if (cleanDelta.length > 0) {
        delta = { text: cleanDelta, refs };
      }
    }
    if (
      understanding.length < 8 &&
      pt.actor !== "tool" &&
      !isMachineNoise(pt.body) &&
      (pt.kind === "decision" || pt.kind === "evidence" || pt.kind === "discovery" || pt.kind === "correction" || pt.kind === "intent")
    ) {
      const cleanLine = sanitizeDisplayLine(pt.body, 240);
      if (cleanLine.length > 0) {
        understanding.push({ text: cleanLine, refs });
      }
    }
  }

  // Prefer the latest linked capsule's clean `handoff.state` when that capsule belongs exclusively to this stream
  // (e.g. a crisp 1-sentence LLM observer or warm-handoff delta).
  const latestCapId = points[0]?.capsuleId ?? null;
  if (latestCapId !== null && linkedEvidenceIds.size > 0) {
    const capRow = tx
      .select({ handoffJson: continuityCapsulesTable.handoffJson })
      .from(continuityCapsulesTable)
      .where(eq(continuityCapsulesTable.id, latestCapId))
      .get();
    if (capRow !== undefined) {
      const capPts = tx
        .select({ id: continuityPointsTable.id })
        .from(continuityPointsTable)
        .where(eq(continuityPointsTable.capsuleId, latestCapId))
        .all()
        .map((r) => r.id);
      const capStreams =
        capPts.length === 0
          ? []
          : tx
              .select({ streamId: continuityWorkstreamLinksTable.streamId })
              .from(continuityWorkstreamLinksTable)
              .where(
                and(
                  eq(continuityWorkstreamLinksTable.kind, "point"),
                  inArray(continuityWorkstreamLinksTable.ref, capPts),
                  inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
                ),
              )
              .all();
      const distinctCapStreams = new Set(capStreams.map((s) => s.streamId));
      if (distinctCapStreams.size === 1 && distinctCapStreams.has(streamId)) {
        const parsedHandoff = JSON.parse(capRow.handoffJson) as { handoff?: CapsuleHandoff };
        const stateLine = parsedHandoff.handoff?.state;
        if (stateLine && !isMachineNoise(stateLine.text)) {
          const cleanState = sanitizeDisplayLine(stateLine.text, 160);
          const validRefs = stateLine.refs.filter((r) => linkedEvidenceIds.has(r));
          if (cleanState.length > 0 && validRefs.length > 0) {
            delta = { text: cleanState, refs: validRefs };
          }
        }
      }
    }
  }

  // Derive linked sessions from linked points' capsules + explicit session links.
  const sourceIds = new Set<string>();
  if (capsuleIds.size > 0) {
    const caps = tx
      .select({ sourceId: continuityCapsulesTable.sourceId })
      .from(continuityCapsulesTable)
      .where(inArray(continuityCapsulesTable.id, [...capsuleIds]))
      .all();
    for (const c of caps) sourceIds.add(c.sourceId);
  }
  const explicitSessions = tx
    .select({ ref: continuityWorkstreamLinksTable.ref })
    .from(continuityWorkstreamLinksTable)
    .where(
      and(
        eq(continuityWorkstreamLinksTable.streamId, streamId),
        eq(continuityWorkstreamLinksTable.kind, "session"),
        inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
      ),
    )
    .all();
  for (const s of explicitSessions) sourceIds.add(s.ref);

  // Sync derived session links on the workstream (preserving manual/excluded).
  for (const srcId of sourceIds) {
    const existing = tx
      .select({ disposition: continuityWorkstreamLinksTable.disposition })
      .from(continuityWorkstreamLinksTable)
      .where(
        and(
          eq(continuityWorkstreamLinksTable.streamId, streamId),
          eq(continuityWorkstreamLinksTable.kind, "session"),
          eq(continuityWorkstreamLinksTable.ref, srcId),
        ),
      )
      .get();
    if (existing === undefined) {
      tx.insert(continuityWorkstreamLinksTable)
        .values({
          streamId,
          kind: "session",
          ref: srcId,
          disposition: "auto",
          basisJson: JSON.stringify(["derived_from_points"]),
          seq: ws.seq,
        })
        .onConflictDoNothing()
        .run();
    }
  }

  // Check active contradiction signals -> disputed flag.
  const activeContradictions = tx
    .select({ id: continuitySignalRefsTable.id })
    .from(continuitySignalRefsTable)
    .where(
      and(
        eq(continuitySignalRefsTable.streamId, streamId),
        eq(continuitySignalRefsTable.detector, "contradiction"),
        inArray(continuitySignalRefsTable.state, ["visible", "snoozed"]),
      ),
    )
    .all();
  const disputed = activeContradictions.length > 0;

  // Automatic state transitions (NEVER auto-reopen `done` or touch `archived`).
  let nextState = ws.state as WsState;
  if (nextState !== "done" && nextState !== "archived") {
    const hasManualLink = ptLinks.some((l) => l.disposition === "manual");
    if (nextState === "provisional" && (hasManualLink || sourceIds.size >= 2 || capsuleIds.size >= 2)) {
      nextState = "active";
    }
    const armedTriggers = tx
      .select({ id: continuityReturnTriggersTable.id })
      .from(continuityReturnTriggersTable)
      .where(
        and(
          eq(continuityReturnTriggersTable.streamId, streamId),
          eq(continuityReturnTriggersTable.state, "armed"),
        ),
      )
      .all();
    if (nextState === "active" && (armedTriggers.length > 0 || openLoops > 0) && delta?.text.toLowerCase().includes("wait")) {
      nextState = "waiting";
    } else if (nextState === "active" && armedTriggers.length > 0 && points.length > 0 && points[0]!.kind === "condition") {
      nextState = "waiting";
    } else if (nextState === "waiting" && armedTriggers.length === 0 && openLoops === 0) {
      nextState = "active";
    }
  }

  const summary: StoredWorkstreamSummary = {
    delta,
    understanding,
    openLoops,
    sessionCount: sourceIds.size,
    disputed,
  };

  const nextRev = changeType === "created" ? ws.rev : ws.rev + 1;
  const pub = publishEvent(tx, {
    type: "continuity.workstream.changed",
    scope: ws.scope,
    entityId: streamId,
    rev: nextRev,
    at: now,
    data: { change: changeType },
  });

  tx.update(continuityWorkstreamsTable)
    .set({
      state: nextState,
      summaryJson: JSON.stringify(summary),
      rev: nextRev,
      changedAt: now,
      seq: pub.seq,
    })
    .where(eq(continuityWorkstreamsTable.id, streamId))
    .run();

  publishEvent(tx, {
    type: "continuity.view.changed",
    scope: ws.scope,
    entityId: streamId,
    rev: nextRev,
    at: now,
    data: { sections: ["streams", "changes"], streamId },
  });

  return {
    id: ws.id,
    scope: ws.scope,
    title: ws.title,
    goal: ws.goal,
    state: nextState,
    rev: nextRev,
    changedAt: now,
    delta,
    openLoops,
    sessionCount: sourceIds.size,
    disputed,
  };
}

/** Resolve a source reference (id, alias, or `"<harness> <native>"`/`<harness>:<native>` ref) within a scope. */
function resolveParentSourceRow(
  tx: ContinuityTx,
  scope: string,
  ref: string,
): typeof continuitySourcesTable.$inferSelect | undefined {
  const trimmed = ref.trim();
  if (trimmed.length === 0) return undefined;
  const direct = tx
    .select()
    .from(continuitySourcesTable)
    .where(and(eq(continuitySourcesTable.id, trimmed), eq(continuitySourcesTable.scope, scope)))
    .get();
  if (direct !== undefined) return direct;
  const alias = tx
    .select({ sourceId: continuitySourceAliasesTable.sourceId })
    .from(continuitySourceAliasesTable)
    .where(and(eq(continuitySourceAliasesTable.scope, scope), eq(continuitySourceAliasesTable.alias, trimmed)))
    .get();
  if (alias !== undefined) {
    const row = tx
      .select()
      .from(continuitySourcesTable)
      .where(and(eq(continuitySourcesTable.id, alias.sourceId), eq(continuitySourcesTable.scope, scope)))
      .get();
    if (row !== undefined) return row;
  }
  const separator = trimmed.includes(" ") ? " " : trimmed.includes(":") ? ":" : null;
  if (separator !== null) {
    const idx = trimmed.indexOf(separator);
    const installation = trimmed.slice(0, idx);
    const nativeId = trimmed.slice(idx + 1);
    if (installation.length > 0 && nativeId.length > 0) {
      const byNative = tx
        .select()
        .from(continuitySourcesTable)
        .where(
          and(
            eq(continuitySourcesTable.scope, scope),
            eq(continuitySourcesTable.installation, installation),
            eq(continuitySourcesTable.nativeId, nativeId),
          ),
        )
        .orderBy(desc(continuitySourcesTable.lastMeaningful), asc(continuitySourcesTable.id))
        .all();
      const active = byNative.find((row) => row.state === "active");
      if (active !== undefined) return active;
      if (byNative[0] !== undefined) return byNative[0];
    }
  }
  return undefined;
}

/** Collect all ancestor source rows through `parent_id` lineage (bounded depth, cycle-safe). */
function collectAncestorSources(
  tx: ContinuityTx,
  scope: string,
  sourceRow: typeof continuitySourcesTable.$inferSelect | undefined,
): { readonly ancestors: Array<typeof continuitySourcesTable.$inferSelect>; readonly directParent: typeof continuitySourcesTable.$inferSelect | undefined } {
  const ancestors: Array<typeof continuitySourcesTable.$inferSelect> = [];
  if (sourceRow === undefined) return { ancestors, directParent: undefined };
  const seen = new Set<string>([sourceRow.id]);
  let currentRef = sourceRow.parentId;
  let directParent: typeof continuitySourcesTable.$inferSelect | undefined;
  for (let depth = 0; depth < 8 && currentRef !== null && currentRef.trim().length > 0; depth++) {
    const parent = resolveParentSourceRow(tx, scope, currentRef);
    if (parent === undefined || seen.has(parent.id)) break;
    if (depth === 0) directParent = parent;
    seen.add(parent.id);
    ancestors.push(parent);
    currentRef = parent.parentId;
  }
  return { ancestors, directParent };
}

/** Workstreams already linked to any ancestor session (most recently changed first). */
function ancestorWorkstreamIds(
  tx: ContinuityTx,
  scope: string,
  ancestors: ReadonlyArray<typeof continuitySourcesTable.$inferSelect>,
): string[] {
  if (ancestors.length === 0) return [];
  const ancestorIds = ancestors.map((a) => a.id);
  const linkedStreamIds = [
    ...new Set(
      tx
        .select({ streamId: continuityWorkstreamLinksTable.streamId })
        .from(continuityWorkstreamLinksTable)
        .where(
          and(
            eq(continuityWorkstreamLinksTable.kind, "session"),
            inArray(continuityWorkstreamLinksTable.ref, ancestorIds),
            inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
          ),
        )
        .all()
        .map((r) => r.streamId),
    ),
  ];
  if (linkedStreamIds.length === 0) return [];
  return tx
    .select({ id: continuityWorkstreamsTable.id })
    .from(continuityWorkstreamsTable)
    .where(
      and(
        eq(continuityWorkstreamsTable.scope, scope),
        inArray(continuityWorkstreamsTable.id, linkedStreamIds),
        inArray(continuityWorkstreamsTable.state, ["provisional", "active", "waiting", "done"]),
      ),
    )
    .orderBy(desc(continuityWorkstreamsTable.changedAt), asc(continuityWorkstreamsTable.id))
    .all()
    .map((r) => r.id);
}

/** All aliases that identify a source row for parent matching. */
function aliasesOfSource(
  tx: ContinuityTx,
  scope: string,
  row: typeof continuitySourcesTable.$inferSelect,
): Set<string> {
  const aliases = new Set<string>([
    row.id,
    `${row.installation}:${row.nativeId}`,
    `${row.harness} ${row.nativeId}`,
    `${row.installation} ${row.nativeId}`,
  ]);
  for (const alias of tx
    .select({ alias: continuitySourceAliasesTable.alias })
    .from(continuitySourceAliasesTable)
    .where(and(eq(continuitySourceAliasesTable.scope, scope), eq(continuitySourceAliasesTable.sourceId, row.id)))
    .all()) {
    aliases.add(alias.alias);
  }
  if (row.harness !== row.installation) aliases.add(`${row.harness}:${row.nativeId}`);
  return aliases;
}

/** Bounded breadth-first lookup of child sources by `parent_id` aliases. */
function descendantSourceIds(
  tx: ContinuityTx,
  scope: string,
  parentRow: typeof continuitySourcesTable.$inferSelect,
): string[] {
  const found = new Set<string>();
  let frontier = aliasesOfSource(tx, scope, parentRow);
  for (let depth = 0; depth < 8 && frontier.size > 0; depth++) {
    const children = tx
      .select()
      .from(continuitySourcesTable)
      .where(
        and(
          eq(continuitySourcesTable.scope, scope),
          inArray(continuitySourcesTable.parentId, [...frontier]),
        ),
      )
      .all();
    const nextFrontier = new Set<string>();
    for (const child of children) {
      if (child.id === parentRow.id || found.has(child.id)) continue;
      found.add(child.id);
      for (const alias of aliasesOfSource(tx, scope, child)) nextFrontier.add(alias);
    }
    frontier = nextFrontier;
  }
  return [...found];
}

/**
 * Stitch already-distilled child/subagent capsule points into a parent workstream so a child that
 * was distilled before its parent never becomes or stays a standalone micro-workstream.
 */
function stitchDescendantPointsIntoWorkstream(
  tx: ContinuityTx,
  params: {
    readonly scope: string;
    readonly streamId: string;
    readonly parentRow: typeof continuitySourcesTable.$inferSelect;
    readonly now: number;
  },
): { readonly added: number; readonly affectedStreamIds: string[] } {
  const descendantIds = descendantSourceIds(tx, params.scope, params.parentRow);
  if (descendantIds.length === 0) return { added: 0, affectedStreamIds: [] };
  const capRows = tx
    .select({ id: continuityCapsulesTable.id })
    .from(continuityCapsulesTable)
    .where(inArray(continuityCapsulesTable.sourceId, descendantIds))
    .all();
  const capIds = capRows.map((c) => c.id);
  if (capIds.length === 0) return { added: 0, affectedStreamIds: [] };
  const points = tx
    .select({ id: continuityPointsTable.id, seq: continuityPointsTable.seq })
    .from(continuityPointsTable)
    .where(inArray(continuityPointsTable.capsuleId, capIds))
    .all();
  let added = 0;
  const affected = new Set<string>();
  for (const point of points) {
    const links = tx
      .select({
        streamId: continuityWorkstreamLinksTable.streamId,
        disposition: continuityWorkstreamLinksTable.disposition,
      })
      .from(continuityWorkstreamLinksTable)
      .where(
        and(
          eq(continuityWorkstreamLinksTable.kind, "point"),
          eq(continuityWorkstreamLinksTable.ref, point.id),
        ),
      )
      .all();
    if (links.some((l) => l.streamId === params.streamId && l.disposition === "excluded")) continue;
    if (links.some((l) => l.streamId === params.streamId && (l.disposition === "auto" || l.disposition === "manual"))) continue;
    if (links.some((l) => l.streamId !== params.streamId && l.disposition === "manual")) continue;
    for (const other of links) {
      if (other.streamId !== params.streamId && other.disposition === "auto") {
        tx.update(continuityWorkstreamLinksTable)
          .set({ disposition: "excluded", basisJson: JSON.stringify(["stitched_to_parent"]) })
          .where(
            and(
              eq(continuityWorkstreamLinksTable.streamId, other.streamId),
              eq(continuityWorkstreamLinksTable.kind, "point"),
              eq(continuityWorkstreamLinksTable.ref, point.id),
            ),
          )
          .run();
        affected.add(other.streamId);
      }
    }
    tx.insert(continuityWorkstreamLinksTable)
      .values({
        streamId: params.streamId,
        kind: "point",
        ref: point.id,
        disposition: "auto",
        basisJson: JSON.stringify(["parent_stitch"]),
        seq: point.seq,
      })
      .onConflictDoUpdate({
        target: [continuityWorkstreamLinksTable.streamId, continuityWorkstreamLinksTable.kind, continuityWorkstreamLinksTable.ref],
        set: { disposition: "auto", basisJson: JSON.stringify(["parent_stitch"]) },
      })
      .run();
    added += 1;
  }
  return { added, affectedStreamIds: [...affected] };
}

/**
 * Automatically link points from a newly created capsule to workstreams in the same scope.
 *
 * Rules (Section 4):
 * - Check exact task/run/artifact/fact-subject/parent links in the SAME scope first.
 * - Never auto-link excluded points (`disposition = "excluded"`).
 * - Never auto-merge on cwd alone or ambiguous candidates!
 * - Distinct standalone goals create `provisional` workstreams (`provisional -> active` on 2nd episode).
 */
export function projectCapsuleIntoWorkstreams(
  tx: ContinuityTx,
  params: {
    readonly scope: string;
    readonly capsuleId: string;
    readonly sourceId: string;
    readonly pointIds: readonly string[];
    readonly pointDrafts: readonly ExtractedPointDraft[];
    readonly now: number;
    readonly streamTitle?: string;
    readonly streamGoal?: string;
    readonly capsulePath?: DistillPath;
  },
): { readonly touchedStreamIds: string[]; readonly pointToStream: Map<string, string> } {
  const touched = new Set<string>();
  const pointToStream = new Map<string, string>();
  if (params.pointIds.length === 0) return { touchedStreamIds: [], pointToStream };

  const sourceRow = tx
    .select()
    .from(continuitySourcesTable)
    .where(eq(continuitySourcesTable.id, params.sourceId))
    .get();

  const { ancestors, directParent } = collectAncestorSources(tx, params.scope, sourceRow);
  const isChildSource = sourceRow?.parentId != null || ancestors.length > 0;
  const ancestorStreamIds = ancestorWorkstreamIds(tx, params.scope, ancestors);

  // Subagent, ephemeral, and receipt-only AI (`workflow`/`agent`) capsules NEVER create standalone
  // top-level Workstreams; they may only attach to matching existing human workstreams.
  const sourceKind = sourceRow?.kind as SourceKind | undefined;
  const isHumanTouched = (sourceRow?.humanTouched ?? 0) !== 0;
  const allowNewWorkstream =
    sourceKind !== "subagent" &&
    sourceKind !== "ephemeral" &&
    !isChildSource &&
    // Non-human-touched AI workflow/agent sessions never create standalone micro-workstreams,
    // regardless of whether they were distilled through the observer or receipt path.
    !((sourceKind === "workflow" || sourceKind === "agent") && !isHumanTouched);

  // Detect whether this capsule explicitly splits into multiple distinct goals (e.g. multi-topic chat).
  const distinctGoalHints = params.pointDrafts
    .map((d) => (d.goalHint ? sanitizeDisplayLine(d.goalHint, 240) : ""))
    .filter((g) => g.length > 0);
  let hasMultipleDistinctGoals = false;
  if (distinctGoalHints.length >= 2) {
    const firstTokens = significantTokens(distinctGoalHints[0]!);
    for (let g = 1; g < distinctGoalHints.length; g++) {
      if (tokenOverlapScore(firstTokens, significantTokens(distinctGoalHints[g]!)) < 0.35) {
        hasMultipleDistinctGoals = true;
        break;
      }
    }
  }

  const explicitStreamTitle =
    params.streamTitle && !hasMultipleDistinctGoals ? sanitizeDisplayLine(params.streamTitle, 76) : "";
  const explicitStreamGoal =
    params.streamGoal && !hasMultipleDistinctGoals ? sanitizeDisplayLine(params.streamGoal, 1000) : "";

  // Load candidate active/waiting/provisional/done streams in the SAME scope (max 50 recent).
  const activeStreams = tx
    .select()
    .from(continuityWorkstreamsTable)
    .where(
      and(
        eq(continuityWorkstreamsTable.scope, params.scope),
        inArray(continuityWorkstreamsTable.state, ["provisional", "active", "waiting", "done"]),
      ),
    )
    .orderBy(desc(continuityWorkstreamsTable.changedAt), asc(continuityWorkstreamsTable.id))
    .limit(50)
    .all();

  // Track streams created during this capsule so closely-related points in the same episode join cleanly,
  // while distinct goals in the same chat still split cleanly!
  const pool = [...activeStreams];
  // Ensure ancestor streams (even older than the recent-50 window) participate in stitching.
  for (const streamId of ancestorStreamIds) {
    if (pool.some((w) => w.id === streamId)) continue;
    const ancestorStream = tx
      .select()
      .from(continuityWorkstreamsTable)
      .where(eq(continuityWorkstreamsTable.id, streamId))
      .get();
    if (ancestorStream !== undefined) pool.unshift(ancestorStream);
  }
  let capsulePrimaryStreamId: string | null = null;

  for (let i = 0; i < params.pointIds.length; i++) {
    const pointId = params.pointIds[i]!;
    const draft = params.pointDrafts[i]!;
    const refs = getPointEvidenceRefs(tx, pointId);

    // Collect excluded streams for this point.
    const excludedStreams = new Set(
      tx
        .select({ streamId: continuityWorkstreamLinksTable.streamId })
        .from(continuityWorkstreamLinksTable)
        .where(
          and(
            eq(continuityWorkstreamLinksTable.kind, "point"),
            eq(continuityWorkstreamLinksTable.ref, pointId),
            eq(continuityWorkstreamLinksTable.disposition, "excluded"),
          ),
        )
        .all()
        .map((r) => r.streamId),
    );

    // Extract concrete entity anchors on this point (never cwd!).
    const entityAnchors: Array<{ kind: LinkKind; ref: string }> = [];
    if (draft.taskRef) entityAnchors.push({ kind: "task", ref: draft.taskRef });
    if (draft.runRef || sourceRow?.runId) entityAnchors.push({ kind: "run", ref: (draft.runRef ?? sourceRow!.runId!) });
    if (draft.artifactRef) entityAnchors.push({ kind: "artifact", ref: draft.artifactRef });
    if (draft.conditionHint?.artifactRef) entityAnchors.push({ kind: "artifact", ref: draft.conditionHint.artifactRef });

    // Subject key anchor from fact or condition.
    const subjectAnchor = draft.fact?.subject && draft.fact.subject !== "workstream"
      ? draft.fact.subject
      : draft.conditionHint?.subject;

    // 1. Check exact entity link matches in the SAME scope (task/run/artifact).
    let matchedStreamId: string | null = null;
    let matchBasis: string[] = [];
    let isAmbiguous = false;

    const exactStreamScores = new Map<string, { score: number; basis: string[] }>();
    const addScore = (streamId: string, pts: number, reason: string) => {
      if (excludedStreams.has(streamId)) return;
      const ws = pool.find((w) => w.id === streamId);
      if (ws === undefined || ws.scope !== params.scope) return;
      const cur = exactStreamScores.get(streamId) ?? { score: 0, basis: [] };
      cur.score += pts;
      if (!cur.basis.includes(reason)) cur.basis.push(reason);
      exactStreamScores.set(streamId, cur);
    };

    // Child sessions and short subagents stitch into their parent/ancestor workstream with top priority.
    for (let ancestorIdx = 0; ancestorIdx < ancestorStreamIds.length; ancestorIdx++) {
      addScore(
        ancestorStreamIds[ancestorIdx]!,
        30 - Math.min(ancestorIdx, 5),
        `parent_stitch:${directParent?.id ?? "ancestor"}`,
      );
    }

    for (const anchor of entityAnchors) {
      const links = tx
        .select({ streamId: continuityWorkstreamLinksTable.streamId })
        .from(continuityWorkstreamLinksTable)
        .where(
          and(
            eq(continuityWorkstreamLinksTable.kind, anchor.kind),
            eq(continuityWorkstreamLinksTable.ref, anchor.ref),
            inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
          ),
        )
        .all();
      for (const l of links) addScore(l.streamId, 10, `exact:${anchor.kind}:${anchor.ref}`);
    }

    // Check armed trigger lookup keys referencing same artifact or subject in this scope!
    if (subjectAnchor || draft.artifactRef) {
      const targetKey = draft.artifactRef ? `artifact:${draft.artifactRef}` : `fact:${subjectAnchor}`;
      const triggers = tx
        .select({ streamId: continuityReturnTriggersTable.streamId, conditionJson: continuityReturnTriggersTable.conditionJson })
        .from(continuityReturnTriggersTable)
        .all();
      for (const tr of triggers) {
        if (!pool.some((w) => w.id === tr.streamId)) continue;
        if (
          (draft.artifactRef && tr.conditionJson.includes(draft.artifactRef)) ||
          (subjectAnchor && tr.conditionJson.includes(`"subject":"${subjectAnchor}"`))
        ) {
          addScore(tr.streamId, 9, `trigger_match:${targetKey}`);
        }
      }
    }

    // Check existing session / parent link as a weak candidate signal (NEVER sufficient alone when goals conflict!).
    const ptTokens = significantTokens(
      `${draft.goalHint ?? ""} ${explicitStreamTitle} ${draft.text} ${subjectAnchor ?? ""}`,
    );
    for (const ws of pool) {
      if (excludedStreams.has(ws.id)) continue;
      if (ws.state === "archived") continue;
      const wsTokens = significantTokens(`${ws.title} ${ws.goal}`);
      const overlap = tokenOverlapScore(ptTokens, wsTokens);
      if (overlap >= 0.45) {
        addScore(ws.id, Math.max(5, Math.round(overlap * 10)), "goal_token_overlap");
      } else if (subjectAnchor && wsTokens.has(subjectAnchor.toLowerCase())) {
        addScore(ws.id, 6, `subject:${subjectAnchor}`);
      }
    }

    // If this episode already established a primary stream and this follow-up point has no explicit distinct goal
    // or distinct entity anchor, keep it attached to the capsule's primary stream instead of splintering per turn.
    if (
      (explicitStreamTitle.length > 0 || (draft.goalHint === undefined && entityAnchors.length === 0)) &&
      capsulePrimaryStreamId !== null &&
      exactStreamScores.size === 0 &&
      !excludedStreams.has(capsulePrimaryStreamId)
    ) {
      addScore(capsulePrimaryStreamId, 6, "same_capsule_stream");
    }

    // If this is a continuation point (e.g., generic "готово" / action without its own distinct goal) in a session
    // that already contributed to a SINGLE stream in this scope, associate with that stream.
    const isGenericContinuation =
      draft.goalHint === undefined &&
      draft.kind !== "intent" &&
      draft.kind !== "condition" &&
      entityAnchors.length === 0 &&
      subjectAnchor === undefined;

    if (isGenericContinuation && exactStreamScores.size === 0) {
      const sessionStreams = tx
        .select({ streamId: continuityWorkstreamLinksTable.streamId })
        .from(continuityWorkstreamLinksTable)
        .where(
          and(
            eq(continuityWorkstreamLinksTable.kind, "session"),
            eq(continuityWorkstreamLinksTable.ref, params.sourceId),
            inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
          ),
        )
        .all()
        .map((r) => r.streamId)
        .filter((sid) => !excludedStreams.has(sid) && pool.some((w) => w.id === sid));

      const uniqueSessionStreams = [...new Set(sessionStreams)];
      if (uniqueSessionStreams.length === 1) {
        addScore(uniqueSessionStreams[0]!, 5, "same_session_continuation");
      } else if (uniqueSessionStreams.length > 1) {
        isAmbiguous = true;
      } else if (pool.length === 1 && pool[0]!.state !== "done" && !excludedStreams.has(pool[0]!.id)) {
        // Fallback when only one non-done active/waiting/provisional stream exists in scope for a completion claim like "готово".
        if (draft.fact?.key === "completion.claimed") {
          addScore(pool[0]!.id, 5, "single_active_stream_claim");
        }
      }
    }

    // Rank candidates (top 5).
    const ranked = [...exactStreamScores.entries()]
      .sort((a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : 1))
      .slice(0, 5);

    if (ranked.length >= 2 && ranked[0]![1].score - ranked[1]![1].score <= 1 && ranked[0]![1].score < 9) {
      // Ambiguous: NEVER auto-merge!
      isAmbiguous = true;
    } else if (ranked.length >= 1 && ranked[0]![1].score >= 5) {
      matchedStreamId = ranked[0]![0];
      matchBasis = ranked[0]![1].basis;
    }

    // Create a new provisional workstream ONLY for human/non-noise standalone goals (never for
    // subagent, ephemeral, receipt-only AI capsules, raw tool records, or machine noise).
    if (matchedStreamId === null && !isAmbiguous && allowNewWorkstream) {
      const candidateText = draft.goalHint ?? draft.text;
      const hasStandaloneGoal =
        draft.actor !== "tool" &&
        !isMachineNoise(candidateText) &&
        (draft.goalHint !== undefined ||
          draft.kind === "intent" ||
          draft.kind === "condition" ||
          draft.kind === "decision" ||
          draft.kind === "evidence" ||
          explicitStreamTitle.length > 0 ||
          entityAnchors.length > 0);

      if (hasStandaloneGoal) {
        const cleanTitle = explicitStreamTitle || sanitizeDisplayLine(candidateText, 76);
        const cleanGoal = explicitStreamGoal || sanitizeDisplayLine(candidateText, 1000);
        if (cleanTitle.length > 0 && cleanGoal.length > 0) {
          const wsId = makeId("ws");
          const cleanInitialDelta = sanitizeDisplayLine(draft.text, 160);
          const initialSummary: StoredWorkstreamSummary = {
            delta: refs.length > 0 && cleanInitialDelta.length > 0 ? { text: cleanInitialDelta, refs } : null,
            understanding: [],
            openLoops: draft.kind === "loop" ? 1 : 0,
            sessionCount: 1,
            disputed: false,
          };
          const pub = publishEvent(tx, {
            type: "continuity.workstream.changed",
            scope: params.scope,
            entityId: wsId,
            rev: 1,
            at: params.now,
            data: { change: "created" },
          });
          const createdRow = {
            id: wsId,
            scope: params.scope,
            title: cleanTitle,
            goal: cleanGoal,
            state: "provisional",
            summaryJson: JSON.stringify(initialSummary),
            rev: 1,
            changedAt: params.now,
            seq: pub.seq,
          };
          tx.insert(continuityWorkstreamsTable).values(createdRow).run();
          pool.unshift(createdRow);
          matchedStreamId = wsId;
          matchBasis = ["new_goal"];
        }
      }
    }

    if (matchedStreamId !== null) {
      if (capsulePrimaryStreamId === null && explicitStreamTitle.length > 0) {
        capsulePrimaryStreamId = matchedStreamId;
      }
      const targetWs = pool.find((w) => w.id === matchedStreamId)!;
      const pointRow = tx
        .select({ seq: continuityPointsTable.seq })
        .from(continuityPointsTable)
        .where(eq(continuityPointsTable.id, pointId))
        .get();
      const seq = pointRow?.seq ?? targetWs.seq;

      tx.insert(continuityWorkstreamLinksTable)
        .values({
          streamId: matchedStreamId,
          kind: "point",
          ref: pointId,
          disposition: "auto",
          basisJson: JSON.stringify(matchBasis),
          seq,
        })
        .onConflictDoNothing()
        .run();

      // Also link concrete entities (task, run, artifact) onto the workstream.
      for (const anchor of entityAnchors) {
        tx.insert(continuityWorkstreamLinksTable)
          .values({
            streamId: matchedStreamId,
            kind: anchor.kind,
            ref: anchor.ref,
            disposition: "auto",
            basisJson: JSON.stringify([pointId]),
            seq,
          })
          .onConflictDoNothing()
          .run();
      }

      // Record change item for `continuity.changes.list` (even on `done` streams without auto-reopening!).
      const changeKind: ChangeKind =
        draft.kind === "decision" || draft.kind === "rejection"
          ? "decision"
          : draft.kind === "correction"
            ? "correction"
            : draft.kind === "condition"
              ? "condition"
              : "evidence";
      const cleanChangeText = sanitizeDisplayLine(draft.text, 160);
      if (cleanChangeText.length > 0) {
        recordChange(tx, {
          scope: params.scope,
          seq,
          streamId: matchedStreamId,
          at: draft.at,
          text: cleanChangeText,
          refs,
          kind: changeKind,
        });
      }

      touched.add(matchedStreamId);
      pointToStream.set(pointId, matchedStreamId);
    }
  }

  // When a parent session projects, stitch any already-distilled descendant capsule points so
  // children distilled earlier never remain orphaned or standalone.
  if (sourceRow !== undefined) {
    for (const streamId of [...touched]) {
      const stitched = stitchDescendantPointsIntoWorkstream(tx, {
        scope: params.scope,
        streamId,
        parentRow: sourceRow,
        now: params.now,
      });
      for (const affected of stitched.affectedStreamIds) touched.add(affected);
    }
  }

  for (const wsId of touched) {
    rebuildWorkstreamProjection(tx, wsId, params.now, "projection");
  }

  return { touchedStreamIds: [...touched], pointToStream };
}

/** Manually create a workstream (owner only). */
export function createWorkstream(
  tx: ContinuityTx,
  params: { readonly scope: string; readonly title: string; readonly goal: string; readonly now: number },
): Ws {
  const id = makeId("ws");
  const summary: StoredWorkstreamSummary = {
    delta: null,
    understanding: [],
    openLoops: 0,
    sessionCount: 0,
    disputed: false,
  };
  const pub = publishEvent(tx, {
    type: "continuity.workstream.changed",
    scope: params.scope,
    entityId: id,
    rev: 1,
    at: params.now,
    data: { change: "created" },
  });
  const row = {
    id,
    scope: params.scope,
    title: params.title.trim().slice(0, 240),
    goal: params.goal.trim().slice(0, 1000),
    state: "active",
    summaryJson: JSON.stringify(summary),
    rev: 1,
    changedAt: params.now,
    seq: pub.seq,
  };
  tx.insert(continuityWorkstreamsTable).values(row).run();
  recordChange(tx, {
    scope: params.scope,
    seq: pub.seq,
    streamId: id,
    at: params.now,
    text: `Workstream created: ${row.title}`.slice(0, 240),
    refs: [],
    kind: "status",
  });
  publishEvent(tx, {
    type: "continuity.view.changed",
    scope: params.scope,
    entityId: id,
    rev: 1,
    at: params.now,
    data: { sections: ["streams", "changes"], streamId: id },
  });
  return toWsView(row);
}

/** Update workstream title, goal, or state with revision CAS (owner only). */
export function updateWorkstream(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
    readonly title?: string;
    readonly goal?: string;
    readonly state?: WsState;
    readonly now: number;
  },
): Ws {
  const ws = tx.select().from(continuityWorkstreamsTable).where(eq(continuityWorkstreamsTable.id, params.id)).get();
  if (
    ws === undefined ||
    !params.allowedScopes.includes(ws.scope) ||
    (params.requestedScope !== undefined && ws.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Workstream ${params.id} not found`);
  }
  if (ws.rev !== params.rev) {
    throw fault("REVISION", `Workstream rev mismatch: expected ${ws.rev}, got ${params.rev}`, {
      currentRev: ws.rev,
      retryable: false,
    });
  }
  const nextTitle = params.title !== undefined ? params.title.trim().slice(0, 240) : ws.title;
  const nextGoal = params.goal !== undefined ? params.goal.trim().slice(0, 1000) : ws.goal;
  const nextState = params.state ?? (ws.state as WsState);
  const nextRev = ws.rev + 1;
  const change = params.state !== undefined && params.state !== ws.state ? "status" : "projection";

  const pub = publishEvent(tx, {
    type: "continuity.workstream.changed",
    scope: ws.scope,
    entityId: ws.id,
    rev: nextRev,
    at: params.now,
    data: { change },
  });

  tx.update(continuityWorkstreamsTable)
    .set({
      title: nextTitle,
      goal: nextGoal,
      state: nextState,
      rev: nextRev,
      changedAt: params.now,
      seq: pub.seq,
    })
    .where(eq(continuityWorkstreamsTable.id, ws.id))
    .run();

  if (change === "status") {
    recordChange(tx, {
      scope: ws.scope,
      seq: pub.seq,
      streamId: ws.id,
      at: params.now,
      text: `${nextTitle}: ${nextState}`.slice(0, 240),
      refs: [],
      kind: "status",
    });
  }

  publishEvent(tx, {
    type: "continuity.view.changed",
    scope: ws.scope,
    entityId: ws.id,
    rev: nextRev,
    at: params.now,
    data: { sections: ["streams", "changes"], streamId: ws.id },
  });

  return toWsView({
    ...ws,
    title: nextTitle,
    goal: nextGoal,
    state: nextState,
    rev: nextRev,
    changedAt: params.now,
    seq: pub.seq,
  });
}

/** Manually link a point to a workstream (owner only; excludes from previously auto-linked stream). */
export function linkPointToWorkstream(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
    readonly pointId: string;
    readonly now: number;
  },
): Ws {
  const ws = tx.select().from(continuityWorkstreamsTable).where(eq(continuityWorkstreamsTable.id, params.id)).get();
  if (
    ws === undefined ||
    !params.allowedScopes.includes(ws.scope) ||
    (params.requestedScope !== undefined && ws.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Workstream ${params.id} not found`);
  }
  if (ws.rev !== params.rev) {
    throw fault("REVISION", `Workstream rev mismatch: expected ${ws.rev}, got ${params.rev}`, {
      currentRev: ws.rev,
      retryable: false,
    });
  }
  const pt = tx
    .select()
    .from(continuityPointsTable)
    .where(and(eq(continuityPointsTable.id, params.pointId), eq(continuityPointsTable.scope, ws.scope)))
    .get();
  if (pt === undefined) throw fault("NOT_FOUND", `Point ${params.pointId} not found in scope`);

  // Mark any prior auto link on another stream as excluded so replay doesn't put it back.
  const otherLinks = tx
    .select({ streamId: continuityWorkstreamLinksTable.streamId, disposition: continuityWorkstreamLinksTable.disposition })
    .from(continuityWorkstreamLinksTable)
    .where(and(eq(continuityWorkstreamLinksTable.kind, "point"), eq(continuityWorkstreamLinksTable.ref, pt.id)))
    .all();

  const movedFrom: string[] = [];
  for (const other of otherLinks) {
    if (other.streamId !== ws.id && other.disposition === "auto") {
      tx.update(continuityWorkstreamLinksTable)
        .set({ disposition: "excluded", basisJson: JSON.stringify(["moved_by_owner"]) })
        .where(
          and(
            eq(continuityWorkstreamLinksTable.streamId, other.streamId),
            eq(continuityWorkstreamLinksTable.kind, "point"),
            eq(continuityWorkstreamLinksTable.ref, pt.id),
          ),
        )
        .run();
      movedFrom.push(other.streamId);
    }
  }

  tx.insert(continuityWorkstreamLinksTable)
    .values({
      streamId: ws.id,
      kind: "point",
      ref: pt.id,
      disposition: "manual",
      basisJson: JSON.stringify(["owner_linked"]),
      seq: pt.seq,
    })
    .onConflictDoUpdate({
      target: [continuityWorkstreamLinksTable.streamId, continuityWorkstreamLinksTable.kind, continuityWorkstreamLinksTable.ref],
      set: { disposition: "manual", basisJson: JSON.stringify(["owner_linked"]) },
    })
    .run();

  for (const oldStreamId of movedFrom) {
    rebuildWorkstreamProjection(tx, oldStreamId, params.now, "unlink");
  }
  return rebuildWorkstreamProjection(tx, ws.id, params.now, "link");
}

/** Manually unlink a point from a workstream and persist `excluded` disposition (owner only). */
export function unlinkPointFromWorkstream(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
    readonly pointId: string;
    readonly now: number;
  },
): Ws {
  const ws = tx.select().from(continuityWorkstreamsTable).where(eq(continuityWorkstreamsTable.id, params.id)).get();
  if (
    ws === undefined ||
    !params.allowedScopes.includes(ws.scope) ||
    (params.requestedScope !== undefined && ws.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Workstream ${params.id} not found`);
  }
  if (ws.rev !== params.rev) {
    throw fault("REVISION", `Workstream rev mismatch: expected ${ws.rev}, got ${params.rev}`, {
      currentRev: ws.rev,
      retryable: false,
    });
  }
  const pt = tx
    .select()
    .from(continuityPointsTable)
    .where(and(eq(continuityPointsTable.id, params.pointId), eq(continuityPointsTable.scope, ws.scope)))
    .get();
  if (pt === undefined) throw fault("NOT_FOUND", `Point ${params.pointId} not found in scope`);

  tx.insert(continuityWorkstreamLinksTable)
    .values({
      streamId: ws.id,
      kind: "point",
      ref: pt.id,
      disposition: "excluded",
      basisJson: JSON.stringify(["owner_unlinked"]),
      seq: pt.seq,
    })
    .onConflictDoUpdate({
      target: [continuityWorkstreamLinksTable.streamId, continuityWorkstreamLinksTable.kind, continuityWorkstreamLinksTable.ref],
      set: { disposition: "excluded", basisJson: JSON.stringify(["owner_unlinked"]) },
    })
    .run();

  return rebuildWorkstreamProjection(tx, ws.id, params.now, "unlink");
}

/** Current highest published Continuity sequence marker (`at` snapshot). */
export function currentContinuitySeq(db: PluginDb, allowedScopes: readonly string[]): number {
  if (!db.open || allowedScopes.length === 0) return 0;
  const maxWs = db.client
    .select({ seq: continuityWorkstreamsTable.seq })
    .from(continuityWorkstreamsTable)
    .where(inArray(continuityWorkstreamsTable.scope, [...allowedScopes]))
    .orderBy(desc(continuityWorkstreamsTable.seq))
    .limit(1)
    .get()?.seq ?? 0;
  const maxSig = db.client
    .select({ seq: continuitySignalRefsTable.seq })
    .from(continuitySignalRefsTable)
    .where(inArray(continuitySignalRefsTable.scope, [...allowedScopes]))
    .orderBy(desc(continuitySignalRefsTable.seq))
    .limit(1)
    .get()?.seq ?? 0;
  const maxChg = db.client
    .select({ seq: continuityChangesTable.seq })
    .from(continuityChangesTable)
    .where(inArray(continuityChangesTable.scope, [...allowedScopes]))
    .orderBy(desc(continuityChangesTable.seq))
    .limit(1)
    .get()?.seq ?? 0;
  const maxCap = db.client
    .select({ seq: continuityCapsulesTable.seq })
    .from(continuityCapsulesTable)
    .orderBy(desc(continuityCapsulesTable.seq))
    .limit(1)
    .get()?.seq ?? 0;
  return Math.max(maxWs, maxSig, maxChg, maxCap);
}

/** Paginate workstreams ordered by changedAt DESC, id ASC. */
export function listWorkstreams(
  db: PluginDb,
  params: {
    readonly scopes: readonly string[];
    readonly principal: string;
    readonly cursorSecret: string;
    readonly state?: WsState;
    readonly q?: string;
    readonly current?: boolean;
    readonly limit: number;
    readonly cursor?: string;
    readonly pinnedAt?: number;
  },
): Page<Ws> {
  const scopeKey = [...params.scopes].sort().join(",");
  const filterHash = canonicalSha256({
    state: params.state ?? null,
    q: params.q ?? null,
    current: params.current ?? null,
  });
  let at = params.pinnedAt ?? currentContinuitySeq(db, params.scopes);
  let afterKey: [number, string] | undefined;

  if (params.cursor !== undefined) {
    const decoded = decodeSignedCursor<[number, string]>(
      params.cursor,
      { action: "continuity.workstream.list", principal: params.principal, scopeKey, filterHash, sort: "changed_desc_id_asc" },
      params.cursorSecret,
    );
    at = decoded.at;
    afterKey = decoded.k;
  }

  if (params.scopes.length === 0) return { items: [], nextCursor: null, at };

  const statesFilter: WsState[] | undefined =
    params.state !== undefined
      ? [params.state]
      : params.current === true
        ? ["provisional", "active", "waiting"]
        : undefined;

  let rows = db.client
    .select()
    .from(continuityWorkstreamsTable)
    .where(
      and(
        inArray(continuityWorkstreamsTable.scope, [...params.scopes]),
        lte(continuityWorkstreamsTable.seq, at),
        ...(statesFilter ? [inArray(continuityWorkstreamsTable.state, statesFilter)] : []),
      ),
    )
    .orderBy(desc(continuityWorkstreamsTable.changedAt), asc(continuityWorkstreamsTable.id))
    .all();

  if (params.q) {
    const qLower = params.q.toLowerCase();
    rows = rows.filter(
      (r) => r.title.toLowerCase().includes(qLower) || r.goal.toLowerCase().includes(qLower),
    );
  }

  if (afterKey !== undefined) {
    rows = rows.filter(
      (r) => r.changedAt < afterKey[0] || (r.changedAt === afterKey[0] && r.id > afterKey[1]),
    );
  }

  const hasMore = rows.length > params.limit;
  const pageRows = rows.slice(0, params.limit);
  const items = pageRows.map(toWsView);
  const last = pageRows.at(-1);

  return {
    items,
    nextCursor:
      hasMore && last !== undefined
        ? encodeSignedCursor(
            {
              a: "continuity.workstream.list",
              p: params.principal,
              s: scopeKey,
              f: filterHash,
              at,
              o: "changed_desc_id_asc",
              k: [last.changedAt, last.id],
            },
            params.cursorSecret,
          )
        : null,
    at,
  };
}

/** Paginate points of one workstream, optionally filtered by `kind`. */
export function listWorkstreamPoints(
  db: PluginDb,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly principal: string;
    readonly cursorSecret: string;
    readonly id: string;
    readonly kind?: PointKind;
    readonly limit: number;
    readonly cursor?: string;
    readonly pinnedAt?: number;
  },
): Page<Point> {
  const ws = db.client.select().from(continuityWorkstreamsTable).where(eq(continuityWorkstreamsTable.id, params.id)).get();
  if (
    ws === undefined ||
    !params.allowedScopes.includes(ws.scope) ||
    (params.requestedScope !== undefined && ws.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Workstream ${params.id} not found`);
  }

  const scopeKey = ws.scope;
  const filterHash = canonicalSha256({ id: ws.id, kind: params.kind ?? null });
  let at = params.pinnedAt ?? currentContinuitySeq(db, [ws.scope]);
  let afterKey: [number, string] | undefined;

  if (params.cursor !== undefined) {
    const decoded = decodeSignedCursor<[number, string]>(
      params.cursor,
      { action: "continuity.workstream.points", principal: params.principal, scopeKey, filterHash, sort: "at_desc_id_asc" },
      params.cursorSecret,
    );
    at = decoded.at;
    afterKey = decoded.k;
  }

  const linked = db.client
    .select({ ref: continuityWorkstreamLinksTable.ref })
    .from(continuityWorkstreamLinksTable)
    .where(
      and(
        eq(continuityWorkstreamLinksTable.streamId, ws.id),
        eq(continuityWorkstreamLinksTable.kind, "point"),
        inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
      ),
    )
    .all()
    .map((r) => r.ref);

  if (linked.length === 0) return { items: [], nextCursor: null, at };

  let pts = db.client
    .select()
    .from(continuityPointsTable)
    .where(
      and(
        inArray(continuityPointsTable.id, linked),
        lte(continuityPointsTable.seq, at),
        ...(params.kind ? [eq(continuityPointsTable.kind, params.kind)] : []),
      ),
    )
    .orderBy(desc(continuityPointsTable.atMs), asc(continuityPointsTable.id))
    .all()
    .filter((p) => p.status !== "withdrawn");

  if (afterKey !== undefined) {
    pts = pts.filter((p) => p.atMs < afterKey[0] || (p.atMs === afterKey[0] && p.id > afterKey[1]));
  }

  const hydrated: Point[] = [];
  for (const pt of pts) {
    const refs = getPointEvidenceRefs(db.client, pt.id);
    if (refs.length === 0) continue;
    hydrated.push({
      id: pt.id,
      kind: pt.kind as PointKind,
      text: pt.body,
      at: pt.atMs,
      actor: pt.actor as Actor,
      refs,
      fact: pt.factJson ? (JSON.parse(pt.factJson) as Fact) : null,
      status: pt.status as PointStatus,
    });
  }

  const hasMore = hydrated.length > params.limit;
  const items = hydrated.slice(0, params.limit);
  const last = items.at(-1);

  return {
    items,
    nextCursor:
      hasMore && last !== undefined
        ? encodeSignedCursor(
            {
              a: "continuity.workstream.points",
              p: params.principal,
              s: scopeKey,
              f: filterHash,
              at,
              o: "at_desc_id_asc",
              k: [last.at, last.id],
            },
            params.cursorSecret,
          )
        : null,
    at,
  };
}

/** Paginate links of one workstream. */
export function listWorkstreamLinks(
  db: PluginDb,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly principal: string;
    readonly cursorSecret: string;
    readonly id: string;
    readonly limit: number;
    readonly cursor?: string;
    readonly pinnedAt?: number;
  },
): Page<Link> {
  const ws = db.client.select().from(continuityWorkstreamsTable).where(eq(continuityWorkstreamsTable.id, params.id)).get();
  if (
    ws === undefined ||
    !params.allowedScopes.includes(ws.scope) ||
    (params.requestedScope !== undefined && ws.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Workstream ${params.id} not found`);
  }

  const scopeKey = ws.scope;
  const filterHash = canonicalSha256({ id: ws.id });
  let at = params.pinnedAt ?? currentContinuitySeq(db, [ws.scope]);
  let afterKey: [string, string] | undefined;

  if (params.cursor !== undefined) {
    const decoded = decodeSignedCursor<[string, string]>(
      params.cursor,
      { action: "continuity.workstream.links", principal: params.principal, scopeKey, filterHash, sort: "kind_ref_asc" },
      params.cursorSecret,
    );
    at = decoded.at;
    afterKey = decoded.k;
  }

  let rows = db.client
    .select()
    .from(continuityWorkstreamLinksTable)
    .where(
      and(
        eq(continuityWorkstreamLinksTable.streamId, ws.id),
        inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual", "related"]),
      ),
    )
    .orderBy(asc(continuityWorkstreamLinksTable.kind), asc(continuityWorkstreamLinksTable.ref))
    .all();

  if (afterKey !== undefined) {
    rows = rows.filter(
      (r) => r.kind > afterKey[0] || (r.kind === afterKey[0] && r.ref > afterKey[1]),
    );
  }

  const hasMore = rows.length > params.limit;
  const pageRows = rows.slice(0, params.limit);
  const items: Link[] = pageRows.map((r) => ({
    kind: r.kind as LinkKind,
    ref: r.ref,
    label: `${r.kind}:${r.ref}`.slice(0, 240),
    basis: (JSON.parse(r.basisJson) as string[]).slice(0, 64),
    related: r.disposition === "related",
  }));
  const last = pageRows.at(-1);

  return {
    items,
    nextCursor:
      hasMore && last !== undefined
        ? encodeSignedCursor(
            {
              a: "continuity.workstream.links",
              p: params.principal,
              s: scopeKey,
              f: filterHash,
              at,
              o: "kind_ref_asc",
              k: [last.kind, last.ref],
            },
            params.cursorSecret,
          )
        : null,
    at,
  };
}

/** Paginate observed sessions linked to one workstream. */
export function listWorkstreamSessions(
  db: PluginDb,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly principal: string;
    readonly cursorSecret: string;
    readonly id: string;
    readonly limit: number;
    readonly cursor?: string;
    readonly pinnedAt?: number;
  },
): Page<Source> {
  const ws = db.client.select().from(continuityWorkstreamsTable).where(eq(continuityWorkstreamsTable.id, params.id)).get();
  if (
    ws === undefined ||
    !params.allowedScopes.includes(ws.scope) ||
    (params.requestedScope !== undefined && ws.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Workstream ${params.id} not found`);
  }

  const scopeKey = ws.scope;
  const filterHash = canonicalSha256({ id: ws.id });
  let at = params.pinnedAt ?? currentContinuitySeq(db, [ws.scope]);
  let afterKey: [number, string] | undefined;

  if (params.cursor !== undefined) {
    const decoded = decodeSignedCursor<[number, string]>(
      params.cursor,
      { action: "continuity.workstream.sessions", principal: params.principal, scopeKey, filterHash, sort: "last_desc_id_asc" },
      params.cursorSecret,
    );
    at = decoded.at;
    afterKey = decoded.k;
  }

  const sessionRefs = db.client
    .select({ ref: continuityWorkstreamLinksTable.ref })
    .from(continuityWorkstreamLinksTable)
    .where(
      and(
        eq(continuityWorkstreamLinksTable.streamId, ws.id),
        eq(continuityWorkstreamLinksTable.kind, "session"),
        inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
      ),
    )
    .all()
    .map((r) => r.ref);

  if (sessionRefs.length === 0) return { items: [], nextCursor: null, at };

  let rows = db.client
    .select()
    .from(continuitySourcesTable)
    .where(and(eq(continuitySourcesTable.scope, ws.scope), inArray(continuitySourcesTable.id, sessionRefs)))
    .orderBy(desc(continuitySourcesTable.lastMeaningful), asc(continuitySourcesTable.id))
    .all();

  if (afterKey !== undefined) {
    rows = rows.filter(
      (r) => r.lastMeaningful < afterKey[0] || (r.lastMeaningful === afterKey[0] && r.id > afterKey[1]),
    );
  }

  const hasMore = rows.length > params.limit;
  const pageRows = rows.slice(0, params.limit);
  const items = pageRows.map((row) => {
    const detail = db.client
      .select()
      .from(continuitySourceDetailsTable)
      .where(eq(continuitySourceDetailsTable.sourceId, row.id))
      .get();
    return toSourceView(row, detail);
  });
  const last = pageRows.at(-1);

  return {
    items,
    nextCursor:
      hasMore && last !== undefined
        ? encodeSignedCursor(
            {
              a: "continuity.workstream.sessions",
              p: params.principal,
              s: scopeKey,
              f: filterHash,
              at,
              o: "last_desc_id_asc",
              k: [last.lastMeaningful, last.id],
            },
            params.cursorSecret,
          )
        : null,
    at,
  };
}

/** Read full `WsDetail` with embedded paginated views (default limit 20). */
export function getWorkstreamDetail(
  db: PluginDb,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly principal: string;
    readonly cursorSecret: string;
    readonly id: string;
  },
): WsDetail {
  const ws = db.client.select().from(continuityWorkstreamsTable).where(eq(continuityWorkstreamsTable.id, params.id)).get();
  if (
    ws === undefined ||
    !params.allowedScopes.includes(ws.scope) ||
    (params.requestedScope !== undefined && ws.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Workstream ${params.id} not found`);
  }

  const pinnedAt = currentContinuitySeq(db, [ws.scope]);
  const summary = JSON.parse(ws.summaryJson) as StoredWorkstreamSummary;
  const base = toWsView(ws);

  const decisions = listWorkstreamPoints(db, {
    ...params,
    kind: "decision",
    limit: 20,
    pinnedAt,
  });
  const rejections = listWorkstreamPoints(db, {
    ...params,
    kind: "rejection",
    limit: 20,
    pinnedAt,
  });
  const loops = listWorkstreamPoints(db, {
    ...params,
    kind: "loop",
    limit: 20,
    pinnedAt,
  });
  const links = listWorkstreamLinks(db, {
    ...params,
    limit: 20,
    pinnedAt,
  });
  const sessions = listWorkstreamSessions(db, {
    ...params,
    limit: 20,
    pinnedAt,
  });

  return {
    ...base,
    understanding: summary.understanding.slice(0, 8),
    decisions,
    rejections,
    loops,
    links,
    sessions,
  };
}

/** Paginate ordered change entries (`seq > since && seq <= at`), newest first then id ASC. */
export function listChanges(
  db: PluginDb,
  params: {
    readonly scopes: readonly string[];
    readonly principal: string;
    readonly cursorSecret: string;
    readonly since: number;
    readonly stream?: string;
    readonly limit: number;
    readonly cursor?: string;
    readonly pinnedAt?: number;
  },
): Page<Change> {
  const scopeKey = [...params.scopes].sort().join(",");
  const filterHash = canonicalSha256({ since: params.since, stream: params.stream ?? null });
  let at = params.pinnedAt ?? currentContinuitySeq(db, params.scopes);
  let afterKey: [number, string] | undefined;

  if (params.cursor !== undefined) {
    const decoded = decodeSignedCursor<[number, string]>(
      params.cursor,
      { action: "continuity.changes.list", principal: params.principal, scopeKey, filterHash, sort: "at_desc_id_asc" },
      params.cursorSecret,
    );
    at = decoded.at;
    afterKey = decoded.k;
  }

  if (params.scopes.length === 0) return { items: [], nextCursor: null, at };

  let rows = db.client
    .select()
    .from(continuityChangesTable)
    .where(
      and(
        inArray(continuityChangesTable.scope, [...params.scopes]),
        gt(continuityChangesTable.seq, params.since),
        lte(continuityChangesTable.seq, at),
        ...(params.stream ? [eq(continuityChangesTable.streamId, params.stream)] : []),
      ),
    )
    .orderBy(desc(continuityChangesTable.atMs), asc(continuityChangesTable.id))
    .all();

  if (afterKey !== undefined) {
    rows = rows.filter((r) => r.atMs < afterKey[0] || (r.atMs === afterKey[0] && r.id > afterKey[1]));
  }

  const hasMore = rows.length > params.limit;
  const pageRows = rows.slice(0, params.limit);
  const items: Change[] = pageRows.map((r) => ({
    id: r.id,
    seq: r.seq,
    stream: r.streamId,
    at: r.atMs,
    text: r.text,
    refs: (JSON.parse(r.refsJson) as string[]).slice(0, 64),
    kind: r.kind as ChangeKind,
  }));
  const last = pageRows.at(-1);

  return {
    items,
    nextCursor:
      hasMore && last !== undefined
        ? encodeSignedCursor(
            {
              a: "continuity.changes.list",
              p: params.principal,
              s: scopeKey,
              f: filterHash,
              at,
              o: "at_desc_id_asc",
              k: [last.atMs, last.id],
            },
            params.cursorSecret,
          )
        : null,
    at,
  };
}

/** Compute default `since` = seq immediately before start of current local day (Section 9.1). */
export function defaultSinceSeqForDay(db: PluginDb, scopes: readonly string[], now: number): number {
  if (!db.open || scopes.length === 0) return 0;
  const d = new Date(now);
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  const prior = db.client
    .select({ seq: continuityChangesTable.seq })
    .from(continuityChangesTable)
    .where(and(inArray(continuityChangesTable.scope, [...scopes]), lte(continuityChangesTable.atMs, dayStart - 1)))
    .orderBy(desc(continuityChangesTable.seq))
    .limit(1)
    .get();
  return prior?.seq ?? 0;
}

/** Compute fast operational health summary from indexed queues and reconcile offset. */
export function computeHealth(db: PluginDb, scopes: readonly string[], now: number): Health {
  if (!db.open) {
    return { status: "offline", lastScan: null, pending: 0, delayed: 0, unreadable: 0, reason: "database_closed" };
  }
  const offsetRow = db.client
    .select()
    .from(continuityOffsetsTable)
    .where(and(eq(continuityOffsetsTable.scope, "@host"), eq(continuityOffsetsTable.consumer, "reconcile")))
    .get();
  const parsedOffset = offsetRow
    ? (JSON.parse(offsetRow.cursorJson) as { lastSyncAt?: number; unreadable?: number })
    : {};
  const lastScan = parsedOffset.lastSyncAt ?? null;
  const unreadable = parsedOffset.unreadable ?? 0;

  // Count pending/delayed distill jobs belonging to allowed scopes.
  const activeJobs = db.client
    .select({
      dueAt: continuityDistillJobsTable.dueAt,
      state: continuityDistillJobsTable.state,
      scope: continuitySourcesTable.scope,
    })
    .from(continuityDistillJobsTable)
    .innerJoin(continuitySourcesTable, eq(continuityDistillJobsTable.sourceId, continuitySourcesTable.id))
    .where(
      and(
        inArray(continuityDistillJobsTable.state, ["scheduled", "leased", "reading", "verifying"]),
        ...(scopes.length > 0 ? [inArray(continuitySourcesTable.scope, [...scopes])] : []),
      ),
    )
    .all();

  const pending = scopes.length === 0 ? 0 : activeJobs.length;
  const delayed =
    scopes.length === 0
      ? 0
      : activeJobs.filter((j) => j.state === "scheduled" && j.dueAt < now - 60_000).length;

  const status =
    unreadable > 0 || delayed > 0 ? "limited" : pending > 0 ? "syncing" : "ok";
  const reason =
    unreadable > 0
      ? "some_sources_unreadable"
      : delayed > 0
        ? "distill_queue_delayed"
        : null;

  return { status, lastScan, pending, delayed, unreadable, reason };
}

/** Build the complete `Board` snapshot for `continuity.overview` with consistent `at` and portable cursors. */
export function buildOverviewBoard(params: {
  readonly db: PluginDb;
  readonly scopes: readonly string[];
  readonly principal: string;
  readonly cursorSecret: string;
  readonly since?: number;
  readonly limit: number;
  readonly now: number;
  readonly listAttention: (at: number) => Page<Signal>;
  readonly listDreams: (at: number) => Page<Run>;
}): Board {
  const at = currentContinuitySeq(params.db, params.scopes);
  const since = params.since ?? defaultSinceSeqForDay(params.db, params.scopes, params.now);

  const attention = params.listAttention(at);
  const streams = listWorkstreams(params.db, {
    scopes: params.scopes,
    principal: params.principal,
    cursorSecret: params.cursorSecret,
    current: true,
    limit: params.limit,
    pinnedAt: at,
  });
  const changes = listChanges(params.db, {
    scopes: params.scopes,
    principal: params.principal,
    cursorSecret: params.cursorSecret,
    since,
    limit: params.limit,
    pinnedAt: at,
  });
  const dreams = params.listDreams(at);
  const health = computeHealth(params.db, params.scopes, params.now);

  return {
    v: 1,
    at,
    asOf: params.now,
    since,
    attention,
    streams,
    changes,
    dreams,
    health,
  };
}

type SwarmRollupData = z.output<typeof SwarmRollup.schema>;

function mapSwarmStateToWsState(state: SwarmRollupData["state"]): WsState {
  switch (state) {
    case "completed":
      return "done";
    case "cancelled":
    case "failed":
      return "archived";
    case "paused":
      return "waiting";
    case "creating":
    case "running":
    case "draining":
    case "closing":
      return "active";
  }
}

/**
 * Upsert ONE Continuity workstream anchor per Swarm mission from a verified `SwarmRollup` record
 * (Section 3.5 & 5: 2F).
 *
 * Resolves scope strictly from the verified `rootId` (never `basename(wt-...)`), stores zero
 * private board bodies, and never alters classification of unrelated sessions.
 */
export function upsertSwarmMissionAnchor(
  tx: ContinuityTx,
  rollup: SwarmRollupData,
  opts: { readonly now: number; readonly defaultScope?: string },
): Ws {
  const scope = resolveScopeFromVerifiedRoot(
    rollup.rootId,
    rollup.rootLabel,
    opts.defaultScope ?? "default",
  );
  const id = `ws_swarm_${canonicalSha256(rollup.mission).slice(0, 16)}`;
  const state = mapSwarmStateToWsState(rollup.state);
  const title = rollup.title.trim().slice(0, 240) || `Swarm ${rollup.mission}`;
  const goal = rollup.goal.trim().slice(0, 1000) || title;

  const refs = [
    rollup.anchor,
    ...(rollup.summaryRef ? [rollup.summaryRef] : []),
    ...(rollup.parentRef ? [rollup.parentRef] : []),
    ...(rollup.evidenceRefs ?? []),
  ].slice(0, 64);

  const deltaText = `Swarm ${rollup.state}${rollup.attentionCount > 0 ? ` (${rollup.attentionCount} attention)` : ""}: ${title}`.slice(
    0,
    1000,
  );

  const summary: StoredWorkstreamSummary = {
    delta: { text: deltaText, refs },
    understanding: [{ text: goal, refs: [rollup.anchor] }],
    openLoops: rollup.attentionCount,
    sessionCount: 0,
    disputed: false,
  };

  const existing = tx
    .select()
    .from(continuityWorkstreamsTable)
    .where(eq(continuityWorkstreamsTable.id, id))
    .get();

  if (existing === undefined) {
    const pub = publishEvent(tx, {
      type: "continuity.workstream.changed",
      scope,
      entityId: id,
      rev: 1,
      at: opts.now,
      data: { change: "created" },
    });
    const row = {
      id,
      scope,
      title,
      goal,
      state,
      summaryJson: JSON.stringify(summary),
      rev: 1,
      changedAt: opts.now,
      seq: pub.seq,
    };
    tx.insert(continuityWorkstreamsTable).values(row).run();
    recordChange(tx, {
      scope,
      seq: pub.seq,
      streamId: id,
      at: opts.now,
      text: deltaText.slice(0, 240),
      refs,
      kind: "status",
    });
    publishEvent(tx, {
      type: "continuity.view.changed",
      scope,
      entityId: id,
      rev: 1,
      at: opts.now,
      data: { sections: ["streams", "changes"], streamId: id },
    });
    return toWsView(row);
  }

  const nextRev = existing.rev + 1;
  const change = existing.state !== state ? "status" : "projection";
  const pub = publishEvent(tx, {
    type: "continuity.workstream.changed",
    scope: existing.scope,
    entityId: id,
    rev: nextRev,
    at: opts.now,
    data: { change },
  });

  tx.update(continuityWorkstreamsTable)
    .set({
      title,
      goal,
      state,
      summaryJson: JSON.stringify(summary),
      rev: nextRev,
      changedAt: opts.now,
      seq: pub.seq,
    })
    .where(eq(continuityWorkstreamsTable.id, id))
    .run();

  recordChange(tx, {
    scope: existing.scope,
    seq: pub.seq,
    streamId: id,
    at: opts.now,
    text: deltaText.slice(0, 240),
    refs,
    kind: "status",
  });
  publishEvent(tx, {
    type: "continuity.view.changed",
    scope: existing.scope,
    entityId: id,
    rev: nextRev,
    at: opts.now,
    data: { sections: ["streams", "changes"], streamId: id },
  });

  const updated = tx
    .select()
    .from(continuityWorkstreamsTable)
    .where(eq(continuityWorkstreamsTable.id, id))
    .get()!;
  return toWsView(updated);
}
