/**
 * Typed Conditional Return Triggers with 3-valued logic (`true | false | unknown`)
 * (Specification Sections 5.1, 9.1, 12.2).
 *
 * - Evaluates `all` / `any` of 1–8 `fact`, `artifact`, `commitment`, `time`, `semantic` atoms.
 * - Strict scope isolation: facts and artifacts in another scope NEVER match.
 * - Manual `semantic` triggers return `UNAVAILABLE`; auto-extracted ambiguous triggers stay `candidate`.
 * - Retraction/revocation transitions `matched`/`fired` back to `armed` and signals clearing.
 */

import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";

import {
  Condition,
  canonicalSha256,
  decodeSignedCursor,
  encodeSignedCursor,
  fault,
  sha256Hex,
} from "./contracts.ts";
import type {
  Atom,
  Fact,
  Page,
  TrState,
  Trigger,
  Truth,
} from "./contracts.ts";
import { makeId, publishEvent } from "./journal.ts";
import type { ContinuityTx } from "./journal.ts";
import {
  continuityEvidenceLinksTable,
  continuityEvidenceTable,
  continuityFactVersionsTable,
  continuityPointsTable,
  continuityReturnTriggersTable,
  continuityTriggerKeysTable,
  continuityWorkstreamsTable,
} from "./schema.ts";
import { currentContinuitySeq, recordChange } from "./workstreams.ts";

export interface TriggerEvalStored {
  readonly truth: Truth;
  readonly why: string;
  readonly refs: string[];
  readonly matchRefs: string[];
  readonly needsConfirmation: boolean;
}

export type CommitmentStatusValue = "open" | "due" | "missed" | "kept" | "kept-late" | "cancelled";

export interface CommitmentLookup {
  getStatus(scope: string, ref: string): CommitmentStatusValue | undefined;
}

export function canonicalFactKey(subject: string, key: string, context: string): string {
  return `${subject}|${key}|${context}`;
}

export function conditionContainsSemantic(condition: Condition): boolean {
  const atoms = "all" in condition ? condition.all : condition.any;
  return atoms.some((a) => a.kind === "semantic");
}

export function extractConditionLookupKeys(condition: Condition): string[] {
  const atoms = "all" in condition ? condition.all : condition.any;
  const keys = new Set<string>();
  for (const atom of atoms) {
    if (atom.kind === "fact") {
      keys.add(`fact:${canonicalFactKey(atom.subject, atom.key, atom.context)}`);
    } else if (atom.kind === "artifact") {
      keys.add(`artifact:${atom.ref}`);
    } else if (atom.kind === "commitment") {
      keys.add(`commitment:${atom.ref}`);
    } else if (atom.kind === "time") {
      keys.add(`time:${atom.at}`);
    } else {
      keys.add(`semantic:${sha256Hex(`${atom.query}|${atom.criterion}`).slice(0, 16)}`);
    }
  }
  return [...keys];
}

export function toTriggerView(row: typeof continuityReturnTriggersTable.$inferSelect): Trigger {
  const evalState = JSON.parse(row.evalJson) as TriggerEvalStored;
  return {
    id: row.id,
    stream: row.streamId,
    rev: row.rev,
    intent: row.intent,
    condition: Condition.parse(JSON.parse(row.conditionJson)),
    state: row.state as TrState,
    refs: evalState.refs.slice(0, 64),
    truth: evalState.truth,
    why: evalState.why.slice(0, 1000),
    matchRefs: evalState.matchRefs.slice(0, 64),
    expiresAt: row.expiresAt,
    needsConfirmation: evalState.needsConfirmation,
    updatedAt: row.updatedAt,
  };
}

/** Collect available evidence IDs backing a point (filtering out missing/changed/revoked evidence). */
function availableEvidenceIdsForPoint(client: ContinuityTx | PluginDb["client"], pointId: string): string[] {
  const rows = client
    .select({
      evidenceId: continuityEvidenceLinksTable.evidenceId,
      status: continuityEvidenceTable.status,
    })
    .from(continuityEvidenceLinksTable)
    .innerJoin(continuityEvidenceTable, eq(continuityEvidenceLinksTable.evidenceId, continuityEvidenceTable.id))
    .where(
      and(
        eq(continuityEvidenceLinksTable.targetKind, "point"),
        eq(continuityEvidenceLinksTable.targetId, pointId),
        eq(continuityEvidenceLinksTable.polarity, "supports"),
      ),
    )
    .all();
  return rows.filter((r) => r.status === "available").map((r) => r.evidenceId);
}

/** Evaluate a single typed Condition Atom strictly within `scope`. */
export function evaluateAtom(
  client: ContinuityTx | PluginDb["client"],
  scope: string,
  atom: Atom,
  now: number,
  commitments?: CommitmentLookup,
): { readonly truth: Truth; readonly matchRefs: string[]; readonly why: string } {
  if (atom.kind === "semantic") {
    return {
      truth: "unknown",
      matchRefs: [],
      why: "Semantic condition requires explicit owner confirmation",
    };
  }

  if (atom.kind === "time") {
    if (now >= atom.at) {
      return { truth: "true", matchRefs: [], why: `Scheduled time ${atom.at} reached` };
    }
    return { truth: "false", matchRefs: [], why: `Waiting until ${atom.at}` };
  }

  if (atom.kind === "commitment") {
    const status = commitments?.getStatus(scope, atom.ref);
    if (status === undefined) {
      return { truth: "unknown", matchRefs: [], why: `Commitment ${atom.ref} state unknown` };
    }
    if (status === atom.state) {
      return { truth: "true", matchRefs: [], why: `Commitment ${atom.ref} is ${status}` };
    }
    return { truth: "false", matchRefs: [], why: `Commitment ${atom.ref} is ${status}, expected ${atom.state}` };
  }

  if (atom.kind === "artifact") {
    // Check points in THIS scope matching exact artifact ref, latest verified first.
    const pts = client
      .select()
      .from(continuityPointsTable)
      .where(and(eq(continuityPointsTable.scope, scope)))
      .orderBy(desc(continuityPointsTable.atMs), desc(continuityPointsTable.seq), desc(continuityPointsTable.id))
      .all()
      .filter((p) => p.status !== "withdrawn" && p.factJson !== null);

    for (const pt of pts) {
      const fact = JSON.parse(pt.factJson!) as Fact;
      if (fact.subject !== atom.ref || fact.key !== "artifact.state") continue;
      if (fact.proof !== "verified" && fact.proof !== "owner") continue;
      const evIds = availableEvidenceIdsForPoint(client, pt.id);
      if (evIds.length === 0) continue;
      if (fact.value === atom.state) {
        return {
          truth: "true",
          matchRefs: evIds,
          why: `Verified artifact ${atom.ref} is ${atom.state}`,
        };
      }
      return {
        truth: "false",
        matchRefs: evIds,
        why: `Verified artifact ${atom.ref} is ${String(fact.value)}, expected ${atom.state}`,
      };
    }
    return { truth: "unknown", matchRefs: [], why: `No verified receipt for artifact ${atom.ref}` };
  }

  // atom.kind === "fact"
  const fKey = canonicalFactKey(atom.subject, atom.key, atom.context);
  const matchingValues = new Map<string, { value: Fact["value"]; refs: string[] }>();

  // 1. Check live bi-temporal committed fact versions in this scope.
  const committed = client
    .select()
    .from(continuityFactVersionsTable)
    .where(
      and(
        eq(continuityFactVersionsTable.scope, scope),
        eq(continuityFactVersionsTable.factKey, fKey),
        isNull(continuityFactVersionsTable.txTo),
      ),
    )
    .all();

  for (const row of committed) {
    if (row.validFrom !== null && row.validFrom > now) continue;
    if (row.validTo !== null && row.validTo <= now) continue;
    const val = JSON.parse(row.valueJson) as Fact["value"];
    const opEv = client
      .select({ evidenceId: continuityEvidenceLinksTable.evidenceId, status: continuityEvidenceTable.status })
      .from(continuityEvidenceLinksTable)
      .innerJoin(continuityEvidenceTable, eq(continuityEvidenceLinksTable.evidenceId, continuityEvidenceTable.id))
      .where(and(eq(continuityEvidenceLinksTable.targetKind, "op"), eq(continuityEvidenceLinksTable.targetId, row.opId)))
      .all()
      .filter((r) => r.status === "available")
      .map((r) => r.evidenceId);
    const valKey = JSON.stringify(val);
    const entry = matchingValues.get(valKey) ?? { value: val, refs: [] };
    entry.refs.push(...opEv);
    matchingValues.set(valKey, entry);
  }

  // 2. Check current non-withdrawn points in this scope with available evidence.
  const pts = client
    .select()
    .from(continuityPointsTable)
    .where(eq(continuityPointsTable.scope, scope))
    .orderBy(desc(continuityPointsTable.atMs), desc(continuityPointsTable.seq))
    .all()
    .filter((p) => p.status !== "withdrawn" && p.factJson !== null);

  for (const pt of pts) {
    const fact = JSON.parse(pt.factJson!) as Fact;
    if (fact.subject !== atom.subject || fact.key !== atom.key || fact.context !== atom.context) continue;
    if (fact.validFrom !== null && fact.validFrom > now) continue;
    if (fact.validTo !== null && fact.validTo <= now) continue;
    const proofOk =
      atom.proof === "owner" ? fact.proof === "owner" : fact.proof === "owner" || fact.proof === "verified";
    if (!proofOk) continue;
    const evIds = availableEvidenceIdsForPoint(client, pt.id);
    if (evIds.length === 0) continue;

    const valKey = JSON.stringify(fact.value);
    const entry = matchingValues.get(valKey) ?? { value: fact.value, refs: [] };
    entry.refs.push(...evIds);
    matchingValues.set(valKey, entry);
  }

  if (matchingValues.size === 0) {
    return {
      truth: "unknown",
      matchRefs: [],
      why: `No verified ${atom.subject}.${atom.key} (${atom.context}) observed yet`,
    };
  }
  if (matchingValues.size > 1) {
    return {
      truth: "unknown",
      matchRefs: [],
      why: `Conflicting values observed for ${atom.subject}.${atom.key} (${atom.context})`,
    };
  }

  const sole = [...matchingValues.values()][0]!;
  const uniqueRefs = [...new Set(sole.refs)].slice(0, 64);
  if (sole.value === atom.value) {
    return {
      truth: "true",
      matchRefs: uniqueRefs,
      why: `Verified ${atom.subject}.${atom.key} (${atom.context}) = ${String(sole.value)}`,
    };
  }
  return {
    truth: "false",
    matchRefs: uniqueRefs,
    why: `Observed ${atom.subject}.${atom.key} (${atom.context}) = ${String(sole.value)}, expected ${String(atom.value)}`,
  };
}

/** 3-valued evaluation of an `all` / `any` condition. */
export function evaluateCondition(
  client: ContinuityTx | PluginDb["client"],
  scope: string,
  condition: Condition,
  now: number,
  commitments?: CommitmentLookup,
): { readonly truth: Truth; readonly matchRefs: string[]; readonly why: string } {
  if ("all" in condition) {
    const results = condition.all.map((atom) => evaluateAtom(client, scope, atom, now, commitments));
    const firstFalse = results.find((r) => r.truth === "false");
    if (firstFalse !== undefined) {
      return { truth: "false", matchRefs: [], why: firstFalse.why };
    }
    const firstUnknown = results.find((r) => r.truth === "unknown");
    if (firstUnknown !== undefined) {
      return { truth: "unknown", matchRefs: [], why: firstUnknown.why };
    }
    const refs = [...new Set(results.flatMap((r) => r.matchRefs))].slice(0, 64);
    return { truth: "true", matchRefs: refs, why: results.map((r) => r.why).join("; ").slice(0, 1000) };
  }

  const results = condition.any.map((atom) => evaluateAtom(client, scope, atom, now, commitments));
  const firstTrue = results.find((r) => r.truth === "true");
  if (firstTrue !== undefined) {
    return { truth: "true", matchRefs: firstTrue.matchRefs, why: firstTrue.why };
  }
  const allFalse = results.every((r) => r.truth === "false");
  if (allFalse) {
    return { truth: "false", matchRefs: [], why: results.map((r) => r.why).join("; ").slice(0, 1000) };
  }
  const firstUnknown = results.find((r) => r.truth === "unknown")!;
  return { truth: "unknown", matchRefs: [], why: firstUnknown.why };
}

export interface TriggerTransitionEvent {
  readonly trigger: Trigger;
  readonly scope: string;
  readonly firedNow: boolean;
  readonly retractedNow: boolean;
  readonly expiredNow: boolean;
  readonly cancelledNow: boolean;
  readonly resolvedNow: boolean;
}

/** Manually create a typed conditional return trigger on a workstream (owner only). */
export function createTrigger(
  tx: ContinuityTx,
  db: PluginDb,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly streamId: string;
    readonly intent: string;
    readonly condition: Condition;
    readonly refs: readonly string[];
    readonly expiresAt: number | null;
    readonly now: number;
    readonly commitments?: CommitmentLookup;
  },
): TriggerTransitionEvent {
  if (conditionContainsSemantic(params.condition)) {
    throw fault("UNAVAILABLE", "Manual semantic return triggers are not enabled yet", { retryable: false });
  }
  if (params.expiresAt !== null && params.expiresAt <= params.now) {
    throw fault("INVALID", "Trigger expiresAt must be strictly in the future", { retryable: false });
  }

  const ws = tx
    .select()
    .from(continuityWorkstreamsTable)
    .where(eq(continuityWorkstreamsTable.id, params.streamId))
    .get();
  if (
    ws === undefined ||
    !params.allowedScopes.includes(ws.scope) ||
    (params.requestedScope !== undefined && ws.scope !== params.requestedScope)
  ) {
    throw fault("NOT_FOUND", `Workstream ${params.streamId} not found`);
  }

  const condition = Condition.parse(params.condition);
  const watermark = currentContinuitySeq(db, [ws.scope]);
  const initialEval = evaluateCondition(tx, ws.scope, condition, params.now, params.commitments);

  const alreadyTrue = initialEval.truth === "true";
  const initialState: TrState = alreadyTrue ? "fired" : "armed";
  const triggerId = makeId("tr");
  const originKey = `manual:${canonicalSha256({ intent: params.intent, condition, t: triggerId }).slice(0, 24)}`;
  const evalStored: TriggerEvalStored = {
    truth: initialEval.truth,
    why: alreadyTrue ? `Already satisfied: ${initialEval.why}`.slice(0, 1000) : initialEval.why.slice(0, 1000),
    refs: [...params.refs].slice(0, 64),
    matchRefs: initialEval.matchRefs,
    needsConfirmation: false,
  };

  const row = {
    id: triggerId,
    streamId: ws.id,
    intent: params.intent.trim().slice(0, 1000),
    conditionJson: JSON.stringify(condition),
    state: initialState,
    rev: 1,
    originKey,
    evalJson: JSON.stringify(evalStored),
    watermark,
    epoch: 1,
    expiresAt: params.expiresAt,
    updatedAt: params.now,
  };
  tx.insert(continuityReturnTriggersTable).values(row).run();

  for (const lookupKey of extractConditionLookupKeys(condition)) {
    tx.insert(continuityTriggerKeysTable)
      .values({ scope: ws.scope, lookupKey, triggerId })
      .onConflictDoNothing()
      .run();
  }

  for (const evId of params.refs) {
    tx.insert(continuityEvidenceLinksTable)
      .values({ evidenceId: evId, targetKind: "trigger", targetId: triggerId, polarity: "supports" })
      .onConflictDoNothing()
      .run();
  }

  const pub = publishEvent(tx, {
    type: "continuity.trigger.changed",
    scope: ws.scope,
    entityId: triggerId,
    rev: 1,
    at: params.now,
    data: { streamId: ws.id, state: initialState, epoch: 1 },
  });

  recordChange(tx, {
    scope: ws.scope,
    seq: pub.seq,
    streamId: ws.id,
    at: params.now,
    text: alreadyTrue ? `Condition already satisfied: ${row.intent}`.slice(0, 240) : `Watching condition: ${row.intent}`.slice(0, 240),
    refs: [...params.refs, ...initialEval.matchRefs].slice(0, 64),
    kind: "condition",
  });

  return {
    trigger: toTriggerView(row),
    scope: ws.scope,
    firedNow: alreadyTrue,
    retractedNow: false,
    expiredNow: false,
    cancelledNow: false,
    resolvedNow: false,
  };
}

/**
 * Auto-register a trigger from an extracted `condition` point.
 *
 * - Owner-voiced unambiguous typed condition -> `armed` (and evaluated immediately).
 * - Agent-voiced hypothesis OR ambiguous/semantic condition -> `candidate` (`needsConfirmation = true`).
 */
export function autoRegisterTriggerFromPoint(
  tx: ContinuityTx,
  db: PluginDb,
  params: {
    readonly scope: string;
    readonly streamId: string;
    readonly pointId: string;
    readonly intent: string;
    readonly condition: Condition;
    readonly refs: readonly string[];
    readonly ownerVoiced: boolean;
    readonly ambiguous: boolean;
    readonly now: number;
    readonly commitments?: CommitmentLookup;
  },
): TriggerTransitionEvent | null {
  const originKey = `auto:${canonicalSha256({ streamId: params.streamId, condition: params.condition }).slice(0, 24)}`;
  const existing = tx
    .select()
    .from(continuityReturnTriggersTable)
    .where(
      and(
        eq(continuityReturnTriggersTable.streamId, params.streamId),
        eq(continuityReturnTriggersTable.originKey, originKey),
      ),
    )
    .get();
  if (existing !== undefined) return null;

  const isSemantic = conditionContainsSemantic(params.condition);
  const autoArm = params.ownerVoiced && !params.ambiguous && !isSemantic;
  const watermark = currentContinuitySeq(db, [params.scope]);
  const initialEval = autoArm
    ? evaluateCondition(tx, params.scope, params.condition, params.now, params.commitments)
    : { truth: "unknown" as const, matchRefs: [] as string[], why: isSemantic || params.ambiguous ? "Ambiguous condition requires owner confirmation" : "Agent hypothesis awaits owner approval" };

  const firedNow = autoArm && initialEval.truth === "true";
  const state: TrState = !autoArm ? "candidate" : firedNow ? "fired" : "armed";
  const triggerId = makeId("tr");
  const evalStored: TriggerEvalStored = {
    truth: initialEval.truth,
    why: initialEval.why.slice(0, 1000),
    refs: [...params.refs].slice(0, 64),
    matchRefs: initialEval.matchRefs,
    needsConfirmation: !autoArm,
  };

  const row = {
    id: triggerId,
    streamId: params.streamId,
    intent: params.intent.trim().slice(0, 1000),
    conditionJson: JSON.stringify(params.condition),
    state,
    rev: 1,
    originKey,
    evalJson: JSON.stringify(evalStored),
    watermark,
    epoch: 1,
    expiresAt: null,
    updatedAt: params.now,
  };
  tx.insert(continuityReturnTriggersTable).values(row).run();

  for (const lookupKey of extractConditionLookupKeys(params.condition)) {
    tx.insert(continuityTriggerKeysTable)
      .values({ scope: params.scope, lookupKey, triggerId })
      .onConflictDoNothing()
      .run();
  }

  for (const evId of params.refs) {
    tx.insert(continuityEvidenceLinksTable)
      .values({ evidenceId: evId, targetKind: "trigger", targetId: triggerId, polarity: "supports" })
      .onConflictDoNothing()
      .run();
  }

  publishEvent(tx, {
    type: "continuity.trigger.changed",
    scope: params.scope,
    entityId: triggerId,
    rev: 1,
    at: params.now,
    data: { streamId: params.streamId, state, epoch: 1 },
  });

  return {
    trigger: toTriggerView(row),
    scope: params.scope,
    firedNow,
    retractedNow: false,
    expiredNow: false,
    cancelledNow: false,
    resolvedNow: false,
  };
}

function loadTriggerAuthorized(
  tx: ContinuityTx,
  allowedScopes: readonly string[],
  id: string,
  requestedScope?: string,
) {
  const row = tx
    .select()
    .from(continuityReturnTriggersTable)
    .where(eq(continuityReturnTriggersTable.id, id))
    .get();
  if (row === undefined) throw fault("NOT_FOUND", `Trigger ${id} not found`);
  const ws = tx
    .select({ scope: continuityWorkstreamsTable.scope })
    .from(continuityWorkstreamsTable)
    .where(eq(continuityWorkstreamsTable.id, row.streamId))
    .get();
  if (
    ws === undefined ||
    !allowedScopes.includes(ws.scope) ||
    (requestedScope !== undefined && ws.scope !== requestedScope)
  ) {
    throw fault("NOT_FOUND", `Trigger ${id} not found`);
  }
  return { row, scope: ws.scope };
}

/** Arm a `candidate` trigger (owner only; rejects semantic triggers in MVP with UNAVAILABLE). */
export function armTrigger(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
    readonly now: number;
    readonly commitments?: CommitmentLookup;
  },
): TriggerTransitionEvent {
  const { row, scope } = loadTriggerAuthorized(tx, params.allowedScopes, params.id, params.requestedScope);
  if (row.rev !== params.rev) {
    throw fault("REVISION", `Trigger rev mismatch: expected ${row.rev}, got ${params.rev}`, { currentRev: row.rev });
  }
  if (row.state !== "candidate") {
    throw fault("INVALID", `Only candidate triggers can be armed (current state: ${row.state})`);
  }
  const condition = Condition.parse(JSON.parse(row.conditionJson));
  if (conditionContainsSemantic(condition)) {
    throw fault("UNAVAILABLE", "Semantic return triggers cannot be armed yet");
  }
  const evalPrev = JSON.parse(row.evalJson) as TriggerEvalStored;
  const fresh = evaluateCondition(tx, scope, condition, params.now, params.commitments);
  const firedNow = fresh.truth === "true";
  const nextState: TrState = firedNow ? "fired" : "armed";
  const nextRev = row.rev + 1;
  const nextEval: TriggerEvalStored = {
    ...evalPrev,
    truth: fresh.truth,
    why: fresh.why.slice(0, 1000),
    matchRefs: fresh.matchRefs,
    needsConfirmation: false,
  };
  tx.update(continuityReturnTriggersTable)
    .set({ state: nextState, rev: nextRev, evalJson: JSON.stringify(nextEval), updatedAt: params.now })
    .where(eq(continuityReturnTriggersTable.id, row.id))
    .run();

  publishEvent(tx, {
    type: "continuity.trigger.changed",
    scope,
    entityId: row.id,
    rev: nextRev,
    at: params.now,
    data: { streamId: row.streamId, state: nextState, epoch: row.epoch },
  });

  return {
    trigger: toTriggerView({ ...row, state: nextState, rev: nextRev, evalJson: JSON.stringify(nextEval), updatedAt: params.now }),
    scope,
    firedNow,
    retractedNow: false,
    expiredNow: false,
    cancelledNow: false,
    resolvedNow: false,
  };
}

/** Confirm a `matched` trigger against exact `matchRefs` and `rev` (owner only). */
export function confirmTrigger(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
    readonly matchRefs: readonly string[];
    readonly now: number;
  },
): TriggerTransitionEvent {
  const { row, scope } = loadTriggerAuthorized(tx, params.allowedScopes, params.id, params.requestedScope);
  if (row.rev !== params.rev) {
    throw fault("REVISION", `Trigger rev mismatch: expected ${row.rev}, got ${params.rev}`, { currentRev: row.rev });
  }
  if (row.state !== "matched") {
    throw fault("INVALID", `Only matched triggers can be confirmed (current state: ${row.state})`);
  }
  const evalPrev = JSON.parse(row.evalJson) as TriggerEvalStored;
  const expectedSet = [...new Set(evalPrev.matchRefs)].sort();
  const givenSet = [...new Set(params.matchRefs)].sort();
  if (expectedSet.length !== givenSet.length || expectedSet.some((v, i) => v !== givenSet[i])) {
    throw fault("STALE", "matchRefs do not match current matched evidence; reload trigger", {
      currentRev: row.rev,
      ids: expectedSet,
    });
  }
  const nextRev = row.rev + 1;
  const nextEval: TriggerEvalStored = { ...evalPrev, needsConfirmation: false };
  tx.update(continuityReturnTriggersTable)
    .set({ state: "fired", rev: nextRev, evalJson: JSON.stringify(nextEval), updatedAt: params.now })
    .where(eq(continuityReturnTriggersTable.id, row.id))
    .run();

  publishEvent(tx, {
    type: "continuity.trigger.changed",
    scope,
    entityId: row.id,
    rev: nextRev,
    at: params.now,
    data: { streamId: row.streamId, state: "fired", epoch: row.epoch },
  });

  return {
    trigger: toTriggerView({ ...row, state: "fired", rev: nextRev, evalJson: JSON.stringify(nextEval), updatedAt: params.now }),
    scope,
    firedNow: true,
    retractedNow: false,
    expiredNow: false,
    cancelledNow: false,
    resolvedNow: false,
  };
}

/** Cancel any non-terminal trigger (owner only). */
export function cancelTrigger(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
    readonly now: number;
  },
): TriggerTransitionEvent {
  const { row, scope } = loadTriggerAuthorized(tx, params.allowedScopes, params.id, params.requestedScope);
  if (row.rev !== params.rev) {
    throw fault("REVISION", `Trigger rev mismatch: expected ${row.rev}, got ${params.rev}`, { currentRev: row.rev });
  }
  if (row.state === "resolved" || row.state === "cancelled" || row.state === "expired") {
    throw fault("INVALID", `Trigger is already terminal (${row.state})`);
  }
  const nextRev = row.rev + 1;
  tx.update(continuityReturnTriggersTable)
    .set({ state: "cancelled", rev: nextRev, updatedAt: params.now })
    .where(eq(continuityReturnTriggersTable.id, row.id))
    .run();

  publishEvent(tx, {
    type: "continuity.trigger.changed",
    scope,
    entityId: row.id,
    rev: nextRev,
    at: params.now,
    data: { streamId: row.streamId, state: "cancelled", epoch: row.epoch },
  });

  return {
    trigger: toTriggerView({ ...row, state: "cancelled", rev: nextRev, updatedAt: params.now }),
    scope,
    firedNow: false,
    retractedNow: false,
    expiredNow: false,
    cancelledNow: true,
    resolvedNow: false,
  };
}

/** Resolve a `fired` trigger (owner only; terminal for one-shot rule). */
export function resolveTrigger(
  tx: ContinuityTx,
  params: {
    readonly allowedScopes: readonly string[];
    readonly requestedScope?: string;
    readonly id: string;
    readonly rev: number;
    readonly now: number;
  },
): TriggerTransitionEvent {
  const { row, scope } = loadTriggerAuthorized(tx, params.allowedScopes, params.id, params.requestedScope);
  if (row.rev !== params.rev) {
    throw fault("REVISION", `Trigger rev mismatch: expected ${row.rev}, got ${params.rev}`, { currentRev: row.rev });
  }
  if (row.state !== "fired") {
    throw fault("INVALID", `Only fired triggers can be resolved (current state: ${row.state})`);
  }
  const nextRev = row.rev + 1;
  tx.update(continuityReturnTriggersTable)
    .set({ state: "resolved", rev: nextRev, updatedAt: params.now })
    .where(eq(continuityReturnTriggersTable.id, row.id))
    .run();

  publishEvent(tx, {
    type: "continuity.trigger.changed",
    scope,
    entityId: row.id,
    rev: nextRev,
    at: params.now,
    data: { streamId: row.streamId, state: "resolved", epoch: row.epoch },
  });

  return {
    trigger: toTriggerView({ ...row, state: "resolved", rev: nextRev, updatedAt: params.now }),
    scope,
    firedNow: false,
    retractedNow: false,
    expiredNow: false,
    cancelledNow: false,
    resolvedNow: true,
  };
}

/** Re-evaluate a single trigger row and apply any transition (fire / retract / expire). */
export function reevaluateOneTrigger(
  tx: ContinuityTx,
  row: typeof continuityReturnTriggersTable.$inferSelect,
  scope: string,
  now: number,
  commitments?: CommitmentLookup,
): TriggerTransitionEvent | null {
  if (row.state === "resolved" || row.state === "cancelled" || row.state === "expired") return null;

  // 1. Expiry check.
  if (row.expiresAt !== null && now >= row.expiresAt) {
    const nextRev = row.rev + 1;
    tx.update(continuityReturnTriggersTable)
      .set({ state: "expired", rev: nextRev, updatedAt: now })
      .where(eq(continuityReturnTriggersTable.id, row.id))
      .run();
    publishEvent(tx, {
      type: "continuity.trigger.changed",
      scope,
      entityId: row.id,
      rev: nextRev,
      at: now,
      data: { streamId: row.streamId, state: "expired", epoch: row.epoch },
    });
    return {
      trigger: toTriggerView({ ...row, state: "expired", rev: nextRev, updatedAt: now }),
      scope,
      firedNow: false,
      retractedNow: false,
      expiredNow: true,
      cancelledNow: false,
      resolvedNow: false,
    };
  }

  if (row.state === "candidate") return null;

  const condition = Condition.parse(JSON.parse(row.conditionJson));
  if (conditionContainsSemantic(condition)) return null;

  const evalPrev = JSON.parse(row.evalJson) as TriggerEvalStored;
  const fresh = evaluateCondition(tx, scope, condition, now, commitments);

  // Transition armed -> fired when condition becomes true.
  if (row.state === "armed" && fresh.truth === "true") {
    const nextRev = row.rev + 1;
    const nextEval: TriggerEvalStored = {
      ...evalPrev,
      truth: "true",
      why: fresh.why.slice(0, 1000),
      matchRefs: fresh.matchRefs,
      needsConfirmation: false,
    };
    tx.update(continuityReturnTriggersTable)
      .set({ state: "fired", rev: nextRev, evalJson: JSON.stringify(nextEval), updatedAt: now })
      .where(eq(continuityReturnTriggersTable.id, row.id))
      .run();

    const pub = publishEvent(tx, {
      type: "continuity.trigger.changed",
      scope,
      entityId: row.id,
      rev: nextRev,
      at: now,
      data: { streamId: row.streamId, state: "fired", epoch: row.epoch },
    });
    recordChange(tx, {
      scope,
      seq: pub.seq,
      streamId: row.streamId,
      at: now,
      text: `Condition satisfied: ${row.intent}`.slice(0, 240),
      refs: [...evalPrev.refs, ...fresh.matchRefs].slice(0, 64),
      kind: "condition",
    });

    return {
      trigger: toTriggerView({ ...row, state: "fired", rev: nextRev, evalJson: JSON.stringify(nextEval), updatedAt: now }),
      scope,
      firedNow: true,
      retractedNow: false,
      expiredNow: false,
      cancelledNow: false,
      resolvedNow: false,
    };
  }

  // Retraction: matched/fired loses proof -> returns to armed, increments epoch, clears signal!
  if ((row.state === "matched" || row.state === "fired") && fresh.truth !== "true") {
    const nextRev = row.rev + 1;
    const nextEpoch = row.epoch + 1;
    const nextEval: TriggerEvalStored = {
      ...evalPrev,
      truth: fresh.truth,
      why: fresh.why.slice(0, 1000),
      matchRefs: [],
      needsConfirmation: false,
    };
    tx.update(continuityReturnTriggersTable)
      .set({
        state: "armed",
        rev: nextRev,
        epoch: nextEpoch,
        evalJson: JSON.stringify(nextEval),
        updatedAt: now,
      })
      .where(eq(continuityReturnTriggersTable.id, row.id))
      .run();

    publishEvent(tx, {
      type: "continuity.trigger.changed",
      scope,
      entityId: row.id,
      rev: nextRev,
      at: now,
      data: { streamId: row.streamId, state: "armed", epoch: nextEpoch },
    });

    return {
      trigger: toTriggerView({
        ...row,
        state: "armed",
        rev: nextRev,
        epoch: nextEpoch,
        evalJson: JSON.stringify(nextEval),
        updatedAt: now,
      }),
      scope,
      firedNow: false,
      retractedNow: true,
      expiredNow: false,
      cancelledNow: false,
      resolvedNow: false,
    };
  }

  // Update cached truth/why without state transition if truth changed (e.g. unknown <-> false).
  if (evalPrev.truth !== fresh.truth || evalPrev.why !== fresh.why) {
    const nextEval: TriggerEvalStored = {
      ...evalPrev,
      truth: fresh.truth,
      why: fresh.why.slice(0, 1000),
      matchRefs: fresh.truth === "true" ? fresh.matchRefs : [],
    };
    tx.update(continuityReturnTriggersTable)
      .set({ evalJson: JSON.stringify(nextEval), updatedAt: now })
      .where(eq(continuityReturnTriggersTable.id, row.id))
      .run();
  }

  return null;
}

/** Re-evaluate only triggers indexed on `lookupKeys` in `scope`. */
export function evaluateTriggersForKeys(
  tx: ContinuityTx,
  scope: string,
  lookupKeys: readonly string[],
  now: number,
  commitments?: CommitmentLookup,
): TriggerTransitionEvent[] {
  if (lookupKeys.length === 0) return [];
  const keyRows = tx
    .select({ triggerId: continuityTriggerKeysTable.triggerId })
    .from(continuityTriggerKeysTable)
    .where(and(eq(continuityTriggerKeysTable.scope, scope), inArray(continuityTriggerKeysTable.lookupKey, [...lookupKeys])))
    .all();
  const ids = [...new Set(keyRows.map((r) => r.triggerId))];
  if (ids.length === 0) return [];

  const rows = tx
    .select()
    .from(continuityReturnTriggersTable)
    .where(inArray(continuityReturnTriggersTable.id, ids))
    .all();

  const events: TriggerTransitionEvent[] = [];
  for (const row of rows) {
    const ev = reevaluateOneTrigger(tx, row, scope, now, commitments);
    if (ev !== null) events.push(ev);
  }
  return events;
}

/** Sweep all live triggers in `scope` (handles time atoms, expiry, and revocation recovery). */
export function sweepTriggersInScope(
  tx: ContinuityTx,
  scope: string,
  now: number,
  commitments?: CommitmentLookup,
): TriggerTransitionEvent[] {
  const streams = tx
    .select({ id: continuityWorkstreamsTable.id })
    .from(continuityWorkstreamsTable)
    .where(eq(continuityWorkstreamsTable.scope, scope))
    .all();
  if (streams.length === 0) return [];

  const rows = tx
    .select()
    .from(continuityReturnTriggersTable)
    .where(
      and(
        inArray(continuityReturnTriggersTable.streamId, streams.map((s) => s.id)),
        inArray(continuityReturnTriggersTable.state, ["candidate", "armed", "matched", "fired"]),
      ),
    )
    .all();

  const events: TriggerTransitionEvent[] = [];
  for (const row of rows) {
    const ev = reevaluateOneTrigger(tx, row, scope, now, commitments);
    if (ev !== null) events.push(ev);
  }
  return events;
}

/** Paginate triggers in allowed scopes, ordered by updatedAt DESC, id ASC. */
export function listTriggers(
  db: PluginDb,
  params: {
    readonly scopes: readonly string[];
    readonly principal: string;
    readonly cursorSecret: string;
    readonly stream?: string;
    readonly state?: TrState;
    readonly limit: number;
    readonly cursor?: string;
    readonly pinnedAt?: number;
  },
): Page<Trigger> {
  const scopeKey = [...params.scopes].sort().join(",");
  const filterHash = canonicalSha256({ stream: params.stream ?? null, state: params.state ?? null });
  let at = params.pinnedAt ?? currentContinuitySeq(db, params.scopes);
  let afterKey: [number, string] | undefined;

  if (params.cursor !== undefined) {
    const decoded = decodeSignedCursor<[number, string]>(
      params.cursor,
      { action: "continuity.trigger.list", principal: params.principal, scopeKey, filterHash, sort: "updated_desc_id_asc" },
      params.cursorSecret,
    );
    at = decoded.at;
    afterKey = decoded.k;
  }

  if (params.scopes.length === 0) return { items: [], nextCursor: null, at };

  const wsRows = db.client
    .select({ id: continuityWorkstreamsTable.id })
    .from(continuityWorkstreamsTable)
    .where(inArray(continuityWorkstreamsTable.scope, [...params.scopes]))
    .all();
  const allowedStreams = wsRows.map((w) => w.id);
  if (allowedStreams.length === 0) return { items: [], nextCursor: null, at };

  if (params.stream !== undefined && !allowedStreams.includes(params.stream)) {
    return { items: [], nextCursor: null, at };
  }

  let rows = db.client
    .select()
    .from(continuityReturnTriggersTable)
    .where(
      and(
        params.stream
          ? eq(continuityReturnTriggersTable.streamId, params.stream)
          : inArray(continuityReturnTriggersTable.streamId, allowedStreams),
        ...(params.state ? [eq(continuityReturnTriggersTable.state, params.state)] : []),
      ),
    )
    .orderBy(desc(continuityReturnTriggersTable.updatedAt), asc(continuityReturnTriggersTable.id))
    .all();

  if (afterKey !== undefined) {
    rows = rows.filter((r) => r.updatedAt < afterKey[0] || (r.updatedAt === afterKey[0] && r.id > afterKey[1]));
  }

  const hasMore = rows.length > params.limit;
  const pageRows = rows.slice(0, params.limit);
  const last = pageRows.at(-1);

  return {
    items: pageRows.map(toTriggerView),
    nextCursor:
      hasMore && last !== undefined
        ? encodeSignedCursor(
            {
              a: "continuity.trigger.list",
              p: params.principal,
              s: scopeKey,
              f: filterHash,
              at,
              o: "updated_desc_id_asc",
              k: [last.updatedAt, last.id],
            },
            params.cursorSecret,
          )
        : null,
    at,
  };
}

/** Get a single trigger verifying scope ACL. */
export function getTrigger(
  db: PluginDb,
  allowedScopes: readonly string[],
  id: string,
  requestedScope?: string,
): Trigger {
  const row = db.client
    .select()
    .from(continuityReturnTriggersTable)
    .where(eq(continuityReturnTriggersTable.id, id))
    .get();
  if (row === undefined) throw fault("NOT_FOUND", `Trigger ${id} not found`);
  const ws = db.client
    .select({ scope: continuityWorkstreamsTable.scope })
    .from(continuityWorkstreamsTable)
    .where(eq(continuityWorkstreamsTable.id, row.streamId))
    .get();
  if (
    ws === undefined ||
    !allowedScopes.includes(ws.scope) ||
    (requestedScope !== undefined && ws.scope !== requestedScope)
  ) {
    throw fault("NOT_FOUND", `Trigger ${id} not found`);
  }
  return toTriggerView(row);
}
