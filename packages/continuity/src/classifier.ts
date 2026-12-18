/**
 * Deterministic source classifier (Specification Section 3.2).
 *
 * Uses strictly trusted launch & actor metadata (never transcript prose or style).
 * Precedence: human > ephemeral > subagent > workflow > agent > unknown.
 * Protected flag is fail-closed: human, external, unknown, humanTouched, mixed ownership,
 * owner change, or untrusted actor audit ALWAYS yields `protected = true`.
 */

import type { SourceKind, SourceOrigin } from "./contracts.ts";

export interface SourceClassificationInput {
  /** Whether the source is known to be Niwa-managed, discovered externally on disk, or undetermined. */
  readonly origin?: SourceOrigin;
  /** Trusted initiator recorded at launch time. */
  readonly initiator?: "owner" | "agent" | "system" | "workflow" | "unknown";
  /** Explicit interactive launch by owner (e.g. interactive terminal/UI session). */
  readonly interactiveOwnerLaunch?: boolean;
  /** Verified parent session ref (from trusted launch/delegation metadata). */
  readonly parentRef?: string | null;
  /** Trusted delegation flag (verified delegation record). */
  readonly delegated?: boolean;
  /** Trusted listing flag (`session.list` / `history.list` `isSubagent`). */
  readonly isSubagent?: boolean;
  /** Verified workflow run ref (`session.run` / trusted launch context). */
  readonly runRef?: string | null;
  /** Verified agent principal ref (`agent:*`) when started by or exclusively owned by that agent. */
  readonly agentRef?: string | null;
  /** Explicit exclusive AI ownership confirmed with trusted provenance (NOT mere attachment). */
  readonly exclusiveAiOwned?: boolean;
  /** True when launched with isolated context (`context: "isolated"`), an AI-launched hint. */
  readonly isolatedContext?: boolean;
  /** Mere attachment to an agent (e.g. `agent:rin` attached); NEVER proves AI authorship. */
  readonly attachedToAgent?: string | null;
  /** Explicit lifetime metadata (short-lived / disposable / internal executor). */
  readonly lifetime?: "ephemeral" | "disposable" | "persistent" | null;
  /** True when the session belongs to Continuity's own internal service contour (must be skipped). */
  readonly isContinuityInternal?: boolean;
  /** Observed human input or owner intervention during this incarnation. */
  readonly humanTouched?: boolean;
  /** Mixed human + AI ownership on the session. */
  readonly mixedOwnership?: boolean;
  /** Session ownership changed during this incarnation. */
  readonly ownerChanged?: boolean;
  /** Whether actor audit trail is trustworthy enough to rule out human participation. Default: true for managed trusted launches, false if explicitly false. */
  readonly actorAuditTrusted?: boolean;
  /** Explicitly flagged metadata conflict (e.g., contradictory launch provenance). */
  readonly conflictingMetadata?: boolean;
}

export interface PreviousClassification {
  readonly kind: SourceKind;
  readonly origin: SourceOrigin;
  readonly protected: boolean;
  readonly humanTouched: boolean;
  readonly classRev: number;
}

export interface ClassificationResult {
  readonly kind: SourceKind;
  readonly origin: SourceOrigin;
  readonly protected: boolean;
  readonly humanTouched: boolean;
  readonly reasons: string[];
  readonly classRev: number;
  readonly skip: boolean;
  /** Preserved lineage fields even when a higher-precedence kind wins. */
  readonly parentId: string | null;
  readonly runId: string | null;
  readonly agentId: string | null;
  readonly lifetime: string | null;
}

export function classifySource(
  meta: SourceClassificationInput,
  previous?: PreviousClassification,
): ClassificationResult {
  const origin: SourceOrigin = meta.origin ?? "unknown";
  const reasons: string[] = [];

  const parentId = meta.parentRef ?? null;
  const runId = meta.runRef ?? null;
  const agentId = meta.agentRef ?? null;
  const lifetime = meta.lifetime ?? null;

  const isEphemeral =
    meta.isContinuityInternal === true ||
    lifetime === "ephemeral" ||
    lifetime === "disposable" ||
    meta.initiator === "system";
  const isSubagent = parentId !== null || meta.delegated === true || meta.isSubagent === true;
  const isWorkflow = runId !== null || meta.initiator === "workflow";
  const isAgent =
    (meta.initiator === "agent" && agentId !== null) ||
    (meta.exclusiveAiOwned === true && agentId !== null) ||
    meta.isolatedContext === true;
  const hasTrustedAiLineage = isEphemeral || isSubagent || isWorkflow || isAgent;

  // Detect contradictory launch claims (e.g., claims both interactive owner launch and exclusive AI ownership).
  const conflicting =
    meta.conflictingMetadata === true ||
    (meta.interactiveOwnerLaunch === true && meta.exclusiveAiOwned === true) ||
    (meta.initiator === "owner" && meta.exclusiveAiOwned === true && !isWorkflow && !isSubagent && !isEphemeral);

  let kind: SourceKind;

  if (conflicting) {
    kind = "unknown";
    reasons.push("conflict:contradictory_launch_metadata");
  } else if (
    // Rule 1: human — explicit interactive launch by owner without AI lineage, OR external without trusted AI lineage.
    ((meta.interactiveOwnerLaunch === true || meta.initiator === "owner") && !hasTrustedAiLineage) ||
    (origin === "external" && !hasTrustedAiLineage)
  ) {
    kind = "human";
    if (origin === "external") reasons.push("origin:external_without_ai_lineage");
    if (meta.interactiveOwnerLaunch === true) reasons.push("launch:interactive_owner");
    else if (meta.initiator === "owner") reasons.push("initiator:owner_without_ai_lineage");
  } else if (isEphemeral) {
    // Rule 2: ephemeral — short-lived/system/disposable/internal executor.
    kind = "ephemeral";
    if (meta.isContinuityInternal) reasons.push("internal:continuity_contour");
    if (lifetime === "ephemeral" || lifetime === "disposable") reasons.push(`lifetime:${lifetime}`);
    if (meta.initiator === "system") reasons.push("initiator:system");
  } else if (isSubagent) {
    // Rule 3: subagent — verified parentSession or delegation record.
    kind = "subagent";
    if (parentId !== null) reasons.push("lineage:verified_parent");
    if (meta.delegated === true) reasons.push("lineage:delegated");
    if (meta.isSubagent === true) reasons.push("lineage:is_subagent");
  } else if (isWorkflow) {
    // Rule 4: workflow — linked via session.run / trusted run ref.
    kind = "workflow";
    if (runId !== null) reasons.push("lineage:workflow_run");
    if (meta.initiator === "workflow") reasons.push("initiator:workflow");
  } else if (isAgent) {
    // Rule 5: agent — trusted start by agent:* principal, confirmed exclusive AI ownership, or isolated AI context.
    kind = "agent";
    if (meta.initiator === "agent") reasons.push("initiator:agent_principal");
    if (meta.exclusiveAiOwned === true) reasons.push("ownership:exclusive_ai");
    if (meta.isolatedContext === true) reasons.push("launch:isolated_context");
  } else {
    // Rule 6: unknown — incomplete or missing trustworthy metadata.
    kind = "unknown";
    reasons.push("metadata:incomplete_or_unverified");
  }

  // Record non-decisive observations transparently (attachment never upgrades to agent).
  if (meta.attachedToAgent) {
    reasons.push("attachment:non_decisive");
  }
  if (origin === "external" && !reasons.includes("origin:external_without_ai_lineage")) {
    reasons.push("origin:external");
  } else if (origin === "unknown") {
    reasons.push("origin:unknown");
  }

  // Sticky humanTouched per incarnation (never clears once set).
  const humanTouched =
    previous?.humanTouched === true ||
    meta.humanTouched === true ||
    (kind === "human" && (meta.interactiveOwnerLaunch === true || meta.initiator === "owner" || origin === "external"));
  if (humanTouched) {
    reasons.push(previous?.humanTouched ? "human_touched:sticky" : "human_touched:observed");
  }

  // Fail-closed protection check.
  const actorAuditUntrusted = meta.actorAuditTrusted === false;
  const isProtected =
    kind === "human" ||
    kind === "unknown" ||
    origin === "external" ||
    origin === "unknown" ||
    humanTouched ||
    meta.mixedOwnership === true ||
    meta.ownerChanged === true ||
    actorAuditUntrusted ||
    conflicting;

  if (meta.mixedOwnership) reasons.push("protected:mixed_ownership");
  if (meta.ownerChanged) reasons.push("protected:owner_changed");
  if (actorAuditUntrusted) reasons.push("protected:untrusted_actor_audit");
  if (isProtected) reasons.push("mode:observer_only");
  else reasons.push("mode:eligible_ai");

  const changed =
    previous !== undefined &&
    (previous.kind !== kind ||
      previous.origin !== origin ||
      previous.protected !== isProtected ||
      previous.humanTouched !== humanTouched);
  const classRev = previous === undefined ? 1 : changed ? previous.classRev + 1 : previous.classRev;

  return {
    kind,
    origin,
    protected: isProtected,
    humanTouched,
    reasons: [...new Set(reasons)].slice(0, 64),
    classRev,
    skip: meta.isContinuityInternal === true,
    parentId,
    runId,
    agentId,
    lifetime,
  };
}
