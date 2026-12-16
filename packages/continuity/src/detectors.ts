/**
 * Four MVP Attention Detectors & Signal Lifecycle (Specification Sections 5.2, 9.1, 12.2):
 * - `return`: verified trigger transition + retraction clearing
 * - `contradiction`: two incompatible values on same canonical key & overlapping interval with BOTH primary citations
 * - `promise`: overdue open commitment without closing receipt, deduped by commitment ID
 * - `unverified`: completion claim ("готово"/"done") against concrete criterion without passing receipt
 */

import { and, asc, desc, eq, inArray, lte } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";

import {
  canonicalSha256,
  decodeSignedCursor,
  encodeSignedCursor,
  fault,
  sha256Hex,
} from "./contracts.ts";
import type {
  Detector,
  Fact,
  Page,
  Signal,
  SignalState,
} from "./contracts.ts";
import { makeId, publishEvent } from "./journal.ts";
import type { ContinuityTx } from "./journal.ts";
import {
  canonicalFactKey,
  evaluateCondition,
  resolveTrigger,
} from "./returns.ts";
import type {
  CommitmentLookup,
  CommitmentStatusValue,
  TriggerEvalStored,
  TriggerTransitionEvent,
} from "./returns.ts";
import {
  continuityCapsulesTable,
  continuityEvidenceLinksTable,
  continuityEvidenceTable,
  continuityPointsTable,
  continuityReturnTriggersTable,
  continuitySignalRefsTable,
  continuityWorkstreamLinksTable,
  continuityWorkstreamsTable,
} from "./schema.ts";
import { currentContinuitySeq, rebuildWorkstreamProjection, recordChange } from "./workstreams.ts";
import { Condition } from "./contracts.ts";

export interface StoredSignalView {
  readonly title: string;
  readonly why: string;
  readonly refs: string[];
  readonly trigger: string | null;
  readonly epoch: number;
}

export interface ObservedCommitment {
  readonly id: string;
  readonly scope: string;
  readonly streamId?: string;
  readonly text: string;
  readonly dueAt: number | null;
  readonly status: CommitmentStatusValue;
  readonly evidenceRef?: string;
}

export function signalDedupKey(scope: string, detector: Detector, subject: string, epoch: number): string {
  return sha256Hex(`${scope}|${detector}|${subject}|${epoch}`);
}

export function toSignalView(row: typeof continuitySignalRefsTable.$inferSelect): Signal {
  const view = JSON.parse(row.viewJson) as StoredSignalView;
  return {
    id: row.id,
    rev: row.rev,
    stream: row.streamId,
    detector: row.detector as Detector,
    title: view.title.slice(0, 240),
    why: view.why.slice(0, 1000),
    refs: view.refs.slice(0, 64),
    trigger: view.trigger,
    state: row.state as SignalState,
    until: row.snoozeUntil,
    changedAt: row.changedAt,
  };
}

/** Ensure every signal has at least one valid opaque reference per Section 9 (`Refs = Ids.min(1)`). */
function ensureSignalRefs(tx: ContinuityTx, scope: string, streamId: string, refs: readonly string[], now: number): string[] {
  const unique = [...new Set(refs.filter((r) => r.length > 0))].slice(0, 64);
  if (unique.length > 0) return unique;

  // Fall back to latest available evidence on the stream, or mint a deterministic system anchor.
  const pts = tx
    .select({ ref: continuityWorkstreamLinksTable.ref })
    .from(continuityWorkstreamLinksTable)
    .where(and(eq(continuityWorkstreamLinksTable.streamId, streamId), eq(continuityWorkstreamLinksTable.kind, "point")))
    .limit(5)
    .all();
  if (pts.length > 0) {
    const ev = tx
      .select({ evidenceId: continuityEvidenceLinksTable.evidenceId })
      .from(continuityEvidenceLinksTable)
      .where(
        and(
          eq(continuityEvidenceLinksTable.targetKind, "point"),
          inArray(continuityEvidenceLinksTable.targetId, pts.map((p) => p.ref)),
        ),
      )
      .limit(4)
      .all()
      .map((r) => r.evidenceId);
    if (ev.length > 0) return ev;
  }

  const evId = makeId("ev");
  const digest = sha256Hex(`system:${scope}:${streamId}:${now}`);
  tx.insert(continuityEvidenceTable)
    .values({
      id: evId,
      scope,
      sourceId: null,
      refKind: "system",
      recordId: `sys:${streamId}`,
      actor: "system",
      occurred: now,
      startByte: 0,
      endByte: 1,
      digest,
      rootId: evId,
      status: "available",
    })
    .run();
  return [evId];
}

/** Upsert a signal for `(scope, detector, subject, epoch)`, preserving `snoozed`/`closed` unless epoch advanced. */
export function upsertSignal(
  tx: ContinuityTx,
  params: {
    readonly scope: string;
    readonly streamId: string;
    readonly detector: Detector;
    readonly subject: string;
    readonly epoch: number;
    readonly title: string;
    readonly why: string;
    readonly refs: readonly string[];
    readonly triggerId: string | null;
    readonly now: number;
  },
): Signal {
  const dedupKey = signalDedupKey(params.scope, params.detector, params.subject, params.epoch);
  const refs = ensureSignalRefs(tx, params.scope, params.streamId, params.refs, params.now);
  const view: StoredSignalView = {
    title: params.title.trim().slice(0, 240) || params.detector,
    why: params.why.trim().slice(0, 1000) || params.title.slice(0, 1000),
    refs,
    trigger: params.triggerId,
    epoch: params.epoch,
  };

  const existing = tx
    .select()
    .from(continuitySignalRefsTable)
    .where(eq(continuitySignalRefsTable.dedupKey, dedupKey))
    .get();

  if (existing !== undefined) {
    // Do not resurface an explicitly closed occurrence for the same epoch; update view text/refs on visible/snoozed.
    if (existing.state === "closed") return toSignalView(existing);

    const prevView = JSON.parse(existing.viewJson) as StoredSignalView;
    const sameContent =
      prevView.title === view.title &&
      prevView.why === view.why &&
      JSON.stringify(prevView.refs) === JSON.stringify(view.refs) &&
      existing.state !== "cleared";
    if (sameContent) return toSignalView(existing);

    const nextState: SignalState = existing.state === "snoozed" ? "snoozed" : "visible";
    const nextRev = existing.rev + 1;
    const pub = publishEvent(tx, {
      type: "continuity.signal.changed",
      scope: params.scope,
      entityId: existing.id,
      rev: nextRev,
      at: params.now,
      data: { streamId: params.streamId, detector: params.detector, state: nextState },
    });

    tx.update(continuitySignalRefsTable)
      .set({
        state: nextState,
        viewJson: JSON.stringify(view),
        rev: nextRev,
        seq: pub.seq,
        changedAt: params.now,
      })
      .where(eq(continuitySignalRefsTable.id, existing.id))
      .run();

    publishEvent(tx, {
      type: "continuity.view.changed",
      scope: params.scope,
      entityId: existing.id,
      rev: nextRev,
      at: params.now,
      data: { sections: ["attention", "changes"], streamId: params.streamId },
    });

    return toSignalView({
      ...existing,
      state: nextState,
      viewJson: JSON.stringify(view),
      rev: nextRev,
      seq: pub.seq,
      changedAt: params.now,
    });
  }

  const id = makeId("sig");
  const pub = publishEvent(tx, {
    type: "continuity.signal.changed",
    scope: params.scope,
    entityId: id,
    rev: 1,
    at: params.now,
    data: { streamId: params.streamId, detector: params.detector, state: "visible" },
  });

  const row = {
    id,
    scope: params.scope,
    streamId: params.streamId,
    detector: params.detector,
    subject: params.subject,
    dedupKey,
    state: "visible",
    snoozeUntil: null,
    viewJson: JSON.stringify(view),
    rev: 1,
    seq: pub.seq,
    changedAt: params.now,
  };
  tx.insert(continuitySignalRefsTable).values(row).run();

  for (const evId of refs) {
    tx.insert(continuityEvidenceLinksTable)
      .values({ evidenceId: evId, targetKind: "signal", targetId: id, polarity: "supports" })
      .onConflictDoNothing()
      .run();
  }

  publishEvent(tx, {
    type: "continuity.view.changed",
    scope: params.scope,
    entityId: id,
    rev: 1,
    at: params.now,
    data: { sections: ["attention", "changes"], streamId: params.streamId },
  });

  return toSignalView(row);
}

/** Clear all active (`visible`/`snoozed`) signals matching `(scope, detector, subject)`. */
export function clearSignalsBySubject(
  tx: ContinuityTx,
  scope: string,
  detector: Detector,
  subject: string,
  now: number,
  targetState: "cleared" | "closed" = "cleared",
): number {
  const rows = tx
    .select()
    .from(continuitySignalRefsTable)
    .where(
      and(
        eq(continuitySignalRefsTable.scope, scope),
        eq(continuitySignalRefsTable.detector, detector),
        eq(continuitySignalRefsTable.subject, subject),
        inArray(continuitySignalRefsTable.state, ["visible", "snoozed"]),
      ),
    )
    .all();

  for (const row of rows) {
    const nextRev = row.rev + 1;
    const pub = publishEvent(tx, {
      type: "continuity.signal.changed",
      scope,
      entityId: row.id,
      rev: nextRev,
      at: now,
      data: { streamId: row.streamId, detector, state: targetState },
    });
    tx.update(continuitySignalRefsTable)
      .set({
        state: targetState,
        snoozeUntil: null,
        rev: nextRev,
        seq: pub.seq,
        changedAt: now,
      })
      .where(eq(continuitySignalRefsTable.id, row.id))
      .run();
    publishEvent(tx, {
      type: "continuity.view.changed",
      scope,
      entityId: row.id,
      rev: nextRev,
      at: now,
      data: { sections: ["attention"], streamId: row.streamId },
    });
  }
  return rows.length;
}

/** Synchronize `return` detector signals from trigger transition events. */
export function applyTriggerTransitionToSignals(
  tx: ContinuityTx,
  ev: TriggerTransitionEvent,
  now: number,
): void {
  const trRow = tx
    .select({ epoch: continuityReturnTriggersTable.epoch })
    .from(continuityReturnTriggersTable)
    .where(eq(continuityReturnTriggersTable.id, ev.trigger.id))
    .get();
  const epoch = trRow?.epoch ?? 1;

  if (ev.firedNow) {
    upsertSignal(tx, {
      scope: ev.scope,
      streamId: ev.trigger.stream,
      detector: "return",
      subject: ev.trigger.id,
      epoch,
      title: `Ready to revisit: ${ev.trigger.intent}`.slice(0, 240),
      why: `${ev.trigger.intent} — ${ev.trigger.why}`.slice(0, 1000),
      refs: [...ev.trigger.matchRefs, ...ev.trigger.refs],
      triggerId: ev.trigger.id,
      now,
    });
  } else if (ev.retractedNow || ev.expiredNow || ev.cancelledNow) {
    clearSignalsBySubject(tx, ev.scope, "return", ev.trigger.id, now, "cleared");
  } else if (ev.resolvedNow) {
    clearSignalsBySubject(tx, ev.scope, "return", ev.trigger.id, now, "closed");
  }
}

function intervalsOverlap(
  aFrom: number | null,
  aTo: number | null,
  bFrom: number | null,
  bTo: number | null,
): boolean {
  const aBeforeBEnds = bTo === null || aFrom === null || aFrom < bTo;
  const bBeforeAEnds = aTo === null || bFrom === null || bFrom < aTo;
  return aBeforeBEnds && bBeforeAEnds;
}

/**
 * Run `contradiction`, `promise`, and `unverified` detectors across `scope`.
 * (`return` is also kept synchronized via `applyTriggerTransitionToSignals`).
 */
export function runDetectorsForScope(
  tx: ContinuityTx,
  params: {
    readonly scope: string;
    readonly now: number;
    readonly commitments?: readonly ObservedCommitment[];
    readonly commitmentLookup?: CommitmentLookup;
  },
): void {
  const streams = tx
    .select()
    .from(continuityWorkstreamsTable)
    .where(eq(continuityWorkstreamsTable.scope, params.scope))
    .all();
  if (streams.length === 0) return;

  const streamById = new Map(streams.map((s) => [s.id, s]));
  const touchedStreams = new Set<string>();

  // --- Detector 2: Contradiction ---
  // Group current non-withdrawn facts with available evidence by canonical (subject|key|context).
  const pts = tx
    .select()
    .from(continuityPointsTable)
    .where(eq(continuityPointsTable.scope, params.scope))
    .orderBy(asc(continuityPointsTable.atMs), asc(continuityPointsTable.id))
    .all()
    .filter((p) => p.status !== "withdrawn" && p.factJson !== null);

  type FactEntry = {
    pointId: string;
    fact: Fact;
    refs: string[];
    streamId: string;
    body: string;
  };
  const factsByKey = new Map<string, FactEntry[]>();

  for (const pt of pts) {
    const fact = JSON.parse(pt.factJson!) as Fact;
    if (fact.key === "artifact.state" || fact.key === "completion.claimed") continue;
    const evRows = tx
      .select({ evidenceId: continuityEvidenceLinksTable.evidenceId, status: continuityEvidenceTable.status })
      .from(continuityEvidenceLinksTable)
      .innerJoin(continuityEvidenceTable, eq(continuityEvidenceLinksTable.evidenceId, continuityEvidenceTable.id))
      .where(and(eq(continuityEvidenceLinksTable.targetKind, "point"), eq(continuityEvidenceLinksTable.targetId, pt.id)))
      .all()
      .filter((r) => r.status === "available")
      .map((r) => r.evidenceId);
    if (evRows.length === 0) continue;

    const wsLink = tx
      .select({ streamId: continuityWorkstreamLinksTable.streamId })
      .from(continuityWorkstreamLinksTable)
      .where(
        and(
          eq(continuityWorkstreamLinksTable.kind, "point"),
          eq(continuityWorkstreamLinksTable.ref, pt.id),
          inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
        ),
      )
      .get();
    const streamId = wsLink?.streamId ?? streams[0]!.id;
    if (!streamById.has(streamId)) continue;

    const fKey = canonicalFactKey(fact.subject, fact.key, fact.context);
    const list = factsByKey.get(fKey) ?? [];
    list.push({ pointId: pt.id, fact, refs: evRows, streamId, body: pt.body });
    factsByKey.set(fKey, list);
  }

  const activeContradictionSubjects = new Set<string>();
  for (const [fKey, entries] of factsByKey) {
    let pair: [FactEntry, FactEntry] | null = null;
    for (let i = 0; i < entries.length && pair === null; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i]!;
        const b = entries[j]!;
        if (JSON.stringify(a.fact.value) === JSON.stringify(b.fact.value)) continue;
        if (intervalsOverlap(a.fact.validFrom, a.fact.validTo, b.fact.validFrom, b.fact.validTo)) {
          pair = [a, b];
          break;
        }
      }
    }
    if (pair !== null) {
      const [a, b] = pair;
      activeContradictionSubjects.add(fKey);
      const prevClearedCount = tx
        .select({ id: continuitySignalRefsTable.id })
        .from(continuitySignalRefsTable)
        .where(
          and(
            eq(continuitySignalRefsTable.scope, params.scope),
            eq(continuitySignalRefsTable.detector, "contradiction"),
            eq(continuitySignalRefsTable.subject, fKey),
            eq(continuitySignalRefsTable.state, "cleared"),
          ),
        )
        .all().length;
      const epoch = prevClearedCount + 1;
      upsertSignal(tx, {
        scope: params.scope,
        streamId: b.streamId,
        detector: "contradiction",
        subject: fKey,
        epoch,
        title: `Conflicting values for ${a.fact.subject}.${a.fact.key} (${a.fact.context})`.slice(0, 240),
        why: `Primary source 1 states ${String(a.fact.value)}; primary source 2 states ${String(b.fact.value)} in the same context.`.slice(0, 1000),
        refs: [...a.refs, ...b.refs],
        triggerId: null,
        now: params.now,
      });
      touchedStreams.add(b.streamId);
    }
  }

  // Clear resolved contradictions.
  const existingContradictions = tx
    .select({ subject: continuitySignalRefsTable.subject, streamId: continuitySignalRefsTable.streamId })
    .from(continuitySignalRefsTable)
    .where(
      and(
        eq(continuitySignalRefsTable.scope, params.scope),
        eq(continuitySignalRefsTable.detector, "contradiction"),
        inArray(continuitySignalRefsTable.state, ["visible", "snoozed"]),
      ),
    )
    .all();
  for (const sig of existingContradictions) {
    if (!activeContradictionSubjects.has(sig.subject)) {
      clearSignalsBySubject(tx, params.scope, "contradiction", sig.subject, params.now, "cleared");
      touchedStreams.add(sig.streamId);
    }
  }

  // --- Detector 3: Promise ---
  const activePromiseIds = new Set<string>();
  for (const c of params.commitments ?? []) {
    if (c.scope !== params.scope) continue;
    const isOverdue =
      c.status === "due" ||
      c.status === "missed" ||
      (c.status === "open" && c.dueAt !== null && params.now >= c.dueAt);
    if (!isOverdue) continue;
    activePromiseIds.add(c.id);
    const streamId = c.streamId && streamById.has(c.streamId) ? c.streamId : streams[0]!.id;
    const prevCleared = tx
      .select({ id: continuitySignalRefsTable.id })
      .from(continuitySignalRefsTable)
      .where(
        and(
          eq(continuitySignalRefsTable.scope, params.scope),
          eq(continuitySignalRefsTable.detector, "promise"),
          eq(continuitySignalRefsTable.subject, c.id),
          eq(continuitySignalRefsTable.state, "cleared"),
        ),
      )
      .all().length;
    upsertSignal(tx, {
      scope: params.scope,
      streamId,
      detector: "promise",
      subject: c.id,
      epoch: prevCleared + 1,
      title: `Promise past due: ${c.text}`.slice(0, 240),
      why: `Commitment ${c.id} is ${c.status} without a closing receipt.`.slice(0, 1000),
      refs: c.evidenceRef ? [c.evidenceRef] : [],
      triggerId: null,
      now: params.now,
    });
  }

  const existingPromises = tx
    .select({ subject: continuitySignalRefsTable.subject })
    .from(continuitySignalRefsTable)
    .where(
      and(
        eq(continuitySignalRefsTable.scope, params.scope),
        eq(continuitySignalRefsTable.detector, "promise"),
        inArray(continuitySignalRefsTable.state, ["visible", "snoozed"]),
      ),
    )
    .all();
  for (const sig of existingPromises) {
    if (!activePromiseIds.has(sig.subject)) {
      clearSignalsBySubject(tx, params.scope, "promise", sig.subject, params.now, "cleared");
    }
  }

  // --- Detector 4: Unverified ---
  // Check each workstream for a completion claim ("готово"/"done") against concrete criteria without a passing receipt.
  for (const ws of streams) {
    const linkedPointIds = tx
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

    if (linkedPointIds.length === 0) continue;

    const wsPoints = tx
      .select()
      .from(continuityPointsTable)
      .where(inArray(continuityPointsTable.id, linkedPointIds))
      .orderBy(desc(continuityPointsTable.atMs), desc(continuityPointsTable.id))
      .all()
      .filter((p) => p.status !== "withdrawn");

    // Check if there is a completion claim on this workstream.
    const claimPt = wsPoints.find((p) => {
      if (p.factJson) {
        const f = JSON.parse(p.factJson) as Fact;
        if (f.key === "completion.claimed" && f.value === true) return true;
      }
      return /(?<![\p{L}\p{N}_])(готово|done|completed|ready)(?![\p{L}\p{N}_])/iu.test(p.body);
    });

    if (claimPt === undefined) {
      clearSignalsBySubject(tx, params.scope, "unverified", ws.id, params.now, "cleared");
      continue;
    }

    // Check concrete criteria on this stream: any armed/matched trigger OR failed artifact receipt.
    const wsTriggers = tx
      .select()
      .from(continuityReturnTriggersTable)
      .where(
        and(
          eq(continuityReturnTriggersTable.streamId, ws.id),
          inArray(continuityReturnTriggersTable.state, ["armed", "matched", "fired"]),
        ),
      )
      .all();

    const failedArtifactPts = wsPoints.filter((p) => {
      if (!p.factJson) return false;
      const f = JSON.parse(p.factJson) as Fact;
      return f.key === "artifact.state" && f.value === "failed";
    });
    const passedArtifactPts = wsPoints.filter((p) => {
      if (!p.factJson) return false;
      const f = JSON.parse(p.factJson) as Fact;
      return f.key === "artifact.state" && f.value === "passed";
    });

    let unmetReason: string | null = null;
    const evidenceRefs: string[] = [];

    const claimEv = tx
      .select({ evidenceId: continuityEvidenceLinksTable.evidenceId })
      .from(continuityEvidenceLinksTable)
      .where(and(eq(continuityEvidenceLinksTable.targetKind, "point"), eq(continuityEvidenceLinksTable.targetId, claimPt.id)))
      .all()
      .map((r) => r.evidenceId);
    evidenceRefs.push(...claimEv);

    for (const tr of wsTriggers) {
      const cond = Condition.parse(JSON.parse(tr.conditionJson));
      const res = evaluateCondition(tx, params.scope, cond, params.now, params.commitmentLookup);
      if (res.truth !== "true") {
        unmetReason = `Claimed ready, but required condition is ${res.truth}: ${res.why}`;
        evidenceRefs.push(...res.matchRefs);
        const evalObj = JSON.parse(tr.evalJson) as TriggerEvalStored;
        evidenceRefs.push(...evalObj.refs);
        break;
      }
    }

    if (unmetReason === null && failedArtifactPts.length > 0) {
      const latestFailed = failedArtifactPts[0]!;
      const failedFact = JSON.parse(latestFailed.factJson!) as Fact;
      const supersededByPass = passedArtifactPts.some((p) => {
        const pf = JSON.parse(p.factJson!) as Fact;
        return pf.subject === failedFact.subject && p.atMs > latestFailed.atMs;
      });
      if (!supersededByPass) {
        unmetReason = `Claimed ready, but latest verification for ${failedFact.subject} failed.`;
        const failEv = tx
          .select({ evidenceId: continuityEvidenceLinksTable.evidenceId })
          .from(continuityEvidenceLinksTable)
          .where(and(eq(continuityEvidenceLinksTable.targetKind, "point"), eq(continuityEvidenceLinksTable.targetId, latestFailed.id)))
          .all()
          .map((r) => r.evidenceId);
        evidenceRefs.push(...failEv);
      }
    }

    if (unmetReason === null) {
      clearSignalsBySubject(tx, params.scope, "unverified", ws.id, params.now, "cleared");
      continue;
    }

    // Coverage check (Section 5.2): if history coverage for this stream is incomplete (`limited` capsule),
    // record a cautious note inside the stream without accusing via an unverified signal!
    const capIds = [...new Set(wsPoints.map((p) => p.capsuleId).filter((c): c is string => c !== null))];
    const hasIncompleteHistory =
      capIds.length > 0 &&
      tx
        .select({ quality: continuityCapsulesTable.quality })
        .from(continuityCapsulesTable)
        .where(inArray(continuityCapsulesTable.id, capIds))
        .all()
        .some((c) => c.quality === "limited");

    if (hasIncompleteHistory) {
      clearSignalsBySubject(tx, params.scope, "unverified", ws.id, params.now, "cleared");
      recordChange(tx, {
        scope: params.scope,
        seq: claimPt.seq,
        streamId: ws.id,
        at: params.now,
        text: "Cannot verify completion in available partial history",
        refs: evidenceRefs.slice(0, 64),
        kind: "evidence",
      });
      continue;
    }

    const prevCleared = tx
      .select({ id: continuitySignalRefsTable.id })
      .from(continuitySignalRefsTable)
      .where(
        and(
          eq(continuitySignalRefsTable.scope, params.scope),
          eq(continuitySignalRefsTable.detector, "unverified"),
          eq(continuitySignalRefsTable.subject, ws.id),
          eq(continuitySignalRefsTable.state, "cleared"),
        ),
      )
      .all().length;

    upsertSignal(tx, {
      scope: params.scope,
      streamId: ws.id,
      detector: "unverified",
      subject: ws.id,
      epoch: prevCleared + 1,
      title: `Unverified completion claim on ${ws.title}`.slice(0, 240),
      why: unmetReason.slice(0, 1000),
      refs: evidenceRefs,
      triggerId: wsTriggers[0]?.id ?? null,
      now: params.now,
    });
  }

  for (const wsId of touchedStreams) {
    rebuildWorkstreamProjection(tx, wsId, params.now, "projection");
  }
}

/** Snooze a signal until a strictly future timestamp (owner only). */
export function snoozeSignal(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
    readonly until: number;
    readonly now: number;
  },
): Signal {
  if (params.until <= params.now) {
    throw fault("INVALID", "Snooze until timestamp must be strictly in the future", { retryable: false });
  }
  const row = tx.select().from(continuitySignalRefsTable).where(eq(continuitySignalRefsTable.id, params.id)).get();
  if (
    row === undefined ||
    !params.allowedScopes.includes(row.scope) ||
    (params.requestedScope !== undefined && row.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Signal ${params.id} not found`);
  }
  if (row.rev !== params.rev) {
    throw fault("REVISION", `Signal rev mismatch: expected ${row.rev}, got ${params.rev}`, { currentRev: row.rev });
  }
  if (row.state === "closed" || row.state === "cleared") {
    throw fault("INVALID", `Cannot snooze a ${row.state} signal`);
  }
  const nextRev = row.rev + 1;
  const pub = publishEvent(tx, {
    type: "continuity.signal.changed",
    scope: row.scope,
    entityId: row.id,
    rev: nextRev,
    at: params.now,
    data: { streamId: row.streamId, detector: row.detector as Detector, state: "snoozed" },
  });
  tx.update(continuitySignalRefsTable)
    .set({
      state: "snoozed",
      snoozeUntil: params.until,
      rev: nextRev,
      seq: pub.seq,
      changedAt: params.now,
    })
    .where(eq(continuitySignalRefsTable.id, row.id))
    .run();
  publishEvent(tx, {
    type: "continuity.view.changed",
    scope: row.scope,
    entityId: row.id,
    rev: nextRev,
    at: params.now,
    data: { sections: ["attention"], streamId: row.streamId },
  });
  return toSignalView({
    ...row,
    state: "snoozed",
    snoozeUntil: params.until,
    rev: nextRev,
    seq: pub.seq,
    changedAt: params.now,
  });
}

/** Close a signal occurrence (owner only). Resolves linked fired one-shot return trigger. */
export function closeSignal(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
    readonly now: number;
  },
): Signal {
  const row = tx.select().from(continuitySignalRefsTable).where(eq(continuitySignalRefsTable.id, params.id)).get();
  if (
    row === undefined ||
    !params.allowedScopes.includes(row.scope) ||
    (params.requestedScope !== undefined && row.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Signal ${params.id} not found`);
  }
  if (row.rev !== params.rev) {
    throw fault("REVISION", `Signal rev mismatch: expected ${row.rev}, got ${params.rev}`, { currentRev: row.rev });
  }
  const nextRev = row.rev + 1;
  const pub = publishEvent(tx, {
    type: "continuity.signal.changed",
    scope: row.scope,
    entityId: row.id,
    rev: nextRev,
    at: params.now,
    data: { streamId: row.streamId, detector: row.detector as Detector, state: "closed" },
  });
  tx.update(continuitySignalRefsTable)
    .set({
      state: "closed",
      snoozeUntil: null,
      rev: nextRev,
      seq: pub.seq,
      changedAt: params.now,
    })
    .where(eq(continuitySignalRefsTable.id, row.id))
    .run();

  // If this was a fired one-shot return trigger card, mark the trigger resolved!
  const view = JSON.parse(row.viewJson) as StoredSignalView;
  if (row.detector === "return" && view.trigger !== null) {
    const tr = tx
      .select()
      .from(continuityReturnTriggersTable)
      .where(eq(continuityReturnTriggersTable.id, view.trigger))
      .get();
    if (tr !== undefined && tr.state === "fired") {
      resolveTrigger(tx, {
        allowedScopes: params.allowedScopes,
        requestedScope: row.scope,
        id: tr.id,
        rev: tr.rev,
        now: params.now,
      });
    }
  }

  publishEvent(tx, {
    type: "continuity.view.changed",
    scope: row.scope,
    entityId: row.id,
    rev: nextRev,
    at: params.now,
    data: { sections: ["attention"], streamId: row.streamId },
  });

  return toSignalView({
    ...row,
    state: "closed",
    snoozeUntil: null,
    rev: nextRev,
    seq: pub.seq,
    changedAt: params.now,
  });
}

/** Re-evaluate snoozed signals whose `snooze_until <= now`: resurface if still valid, else clear. */
export function processDueSnoozes(
  tx: ContinuityTx,
  now: number,
  commitments?: CommitmentLookup,
): number {
  const due = tx
    .select()
    .from(continuitySignalRefsTable)
    .where(and(eq(continuitySignalRefsTable.state, "snoozed"), lte(continuitySignalRefsTable.snoozeUntil, now)))
    .all();

  let woken = 0;
  for (const row of due) {
    const view = JSON.parse(row.viewJson) as StoredSignalView;
    let stillValid = true;
    if (row.detector === "return" && view.trigger !== null) {
      const tr = tx
        .select()
        .from(continuityReturnTriggersTable)
        .where(eq(continuityReturnTriggersTable.id, view.trigger))
        .get();
      if (tr === undefined || (tr.state !== "fired" && tr.state !== "matched")) {
        stillValid = false;
      } else {
        const cond = Condition.parse(JSON.parse(tr.conditionJson));
        const res = evaluateCondition(tx, row.scope, cond, now, commitments);
        stillValid = res.truth === "true";
      }
    }
    const nextState: SignalState = stillValid ? "visible" : "cleared";
    const nextRev = row.rev + 1;
    const pub = publishEvent(tx, {
      type: "continuity.signal.changed",
      scope: row.scope,
      entityId: row.id,
      rev: nextRev,
      at: now,
      data: { streamId: row.streamId, detector: row.detector as Detector, state: nextState },
    });
    tx.update(continuitySignalRefsTable)
      .set({
        state: nextState,
        snoozeUntil: null,
        rev: nextRev,
        seq: pub.seq,
        changedAt: now,
      })
      .where(eq(continuitySignalRefsTable.id, row.id))
      .run();
    publishEvent(tx, {
      type: "continuity.view.changed",
      scope: row.scope,
      entityId: row.id,
      rev: nextRev,
      at: now,
      data: { sections: ["attention"], streamId: row.streamId },
    });
    woken += 1;
  }
  return woken;
}

/** Paginate signals ordered by changedAt DESC, id ASC. */
export function listSignals(
  db: PluginDb,
  params: {
    readonly scopes: readonly string[];
    readonly principal: string;
    readonly cursorSecret: string;
    readonly stream?: string;
    readonly state: SignalState;
    readonly limit: number;
    readonly cursor?: string;
    readonly pinnedAt?: number;
  },
): Page<Signal> {
  const scopeKey = [...params.scopes].sort().join(",");
  const filterHash = canonicalSha256({ stream: params.stream ?? null, state: params.state });
  let at = params.pinnedAt ?? currentContinuitySeq(db, params.scopes);
  let afterKey: [number, string] | undefined;

  if (params.cursor !== undefined) {
    const decoded = decodeSignedCursor<[number, string]>(
      params.cursor,
      { action: "continuity.signal.list", principal: params.principal, scopeKey, filterHash, sort: "changed_desc_id_asc" },
      params.cursorSecret,
    );
    at = decoded.at;
    afterKey = decoded.k;
  }

  if (params.scopes.length === 0) return { items: [], nextCursor: null, at };

  let rows = db.client
    .select()
    .from(continuitySignalRefsTable)
    .where(
      and(
        inArray(continuitySignalRefsTable.scope, [...params.scopes]),
        eq(continuitySignalRefsTable.state, params.state),
        lte(continuitySignalRefsTable.seq, at),
        ...(params.stream ? [eq(continuitySignalRefsTable.streamId, params.stream)] : []),
      ),
    )
    .orderBy(desc(continuitySignalRefsTable.changedAt), asc(continuitySignalRefsTable.id))
    .all();

  if (afterKey !== undefined) {
    rows = rows.filter((r) => r.changedAt < afterKey[0] || (r.changedAt === afterKey[0] && r.id > afterKey[1]));
  }

  const hasMore = rows.length > params.limit;
  const pageRows = rows.slice(0, params.limit);
  const last = pageRows.at(-1);

  return {
    items: pageRows.map(toSignalView),
    nextCursor:
      hasMore && last !== undefined
        ? encodeSignedCursor(
            {
              a: "continuity.signal.list",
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

/** Get a single signal verifying scope ACL. */
export function getSignal(
  db: PluginDb,
  allowedScopes: readonly string[],
  id: string,
  requestedScope?: string,
): Signal {
  const row = db.client.select().from(continuitySignalRefsTable).where(eq(continuitySignalRefsTable.id, id)).get();
  if (
    row === undefined ||
    !allowedScopes.includes(row.scope) ||
    (requestedScope !== undefined && row.scope !== requestedScope)
  ) {
    throw fault("NOT_FOUND", `Signal ${id} not found`);
  }
  return toSignalView(row);
}
