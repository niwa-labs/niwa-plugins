/**
 * Public `/records` entry for `@niwa-labs/niwa-continuity`.
 *
 * Exports the 12 metadata-only Section 8 journal records, all typed `continuity.*` action
 * references, and pure Zod contract schemas/types — no runtime, database, or server code.
 */

import { z } from "zod";
import { actionRef, record } from "@niwa-labs/niwa/core";

import {
  CapsuleQuality,
  CiteStatus,
  Detector,
  DistillPath,
  JobState,
  RunState,
  SignalState,
  SourceKind,
  TrState,
  continuityActions,
} from "./contracts.ts";

export * from "./contracts.ts";

const OpaqueId = z.string().min(1).max(256);
const NonNegInt = z.int().nonnegative();
const PosInt = z.int().positive();

/** Common metadata-only envelope for every Continuity journal record (Section 8). */
function continuityRecord<Data extends z.ZodType>(type: string, data: Data) {
  return record(
    type,
    z.strictObject({
      v: z.literal(1),
      eventId: OpaqueId,
      scopeId: OpaqueId,
      entityId: OpaqueId,
      rev: NonNegInt,
      at: NonNegInt,
      correlationId: OpaqueId,
      causationId: OpaqueId.nullable(),
      origin: z.literal("continuity"),
      data,
    }),
  );
}

export const ViewSection = z.enum(["attention", "streams", "changes", "dreams", "health"]);
export type ViewSection = z.output<typeof ViewSection>;

export const ContinuitySourceChanged = continuityRecord(
  "continuity.source.changed",
  z.strictObject({
    generation: NonNegInt,
    kind: SourceKind,
    protected: z.boolean(),
  }),
);

export const ContinuityDistillConfigured = continuityRecord(
  "continuity.distill.configured",
  z.strictObject({
    configRev: PosInt,
  }),
);

export const ContinuityDistillChanged = continuityRecord(
  "continuity.distill.changed",
  z.strictObject({
    sourceId: OpaqueId,
    state: JobState,
    path: DistillPath.nullable(),
    reasonCode: OpaqueId.nullable(),
  }),
);

export const ContinuityCapsuleCreated = continuityRecord(
  "continuity.capsule.created",
  z.strictObject({
    sourceId: OpaqueId,
    lo: NonNegInt,
    hi: PosInt,
    quality: CapsuleQuality,
    replacesId: OpaqueId.nullable(),
  }),
);

export const ContinuityWorkstreamChanged = continuityRecord(
  "continuity.workstream.changed",
  z.strictObject({
    change: z.enum(["created", "projection", "status", "link", "unlink"]),
  }),
);

export const ContinuityTriggerChanged = continuityRecord(
  "continuity.trigger.changed",
  z.strictObject({
    streamId: OpaqueId,
    state: TrState,
    epoch: NonNegInt,
  }),
);

export const ContinuitySignalChanged = continuityRecord(
  "continuity.signal.changed",
  z.strictObject({
    streamId: OpaqueId,
    detector: Detector,
    state: SignalState,
  }),
);

export const ContinuityDreamChanged = continuityRecord(
  "continuity.dream.changed",
  z.strictObject({
    state: RunState,
    throughSeq: NonNegInt,
    stagedCount: NonNegInt,
    blockedCount: NonNegInt,
  }),
);

export const ContinuityDreamDecided = continuityRecord(
  "continuity.dream.decided",
  z.strictObject({
    decisionId: OpaqueId,
    verb: z.enum(["apply", "reject"]),
    opIds: z.array(OpaqueId).max(30),
  }),
);

export const ContinuityDreamApplied = continuityRecord(
  "continuity.dream.applied",
  z.strictObject({
    decisionId: OpaqueId,
    receiptId: OpaqueId,
    opIds: z.array(OpaqueId).max(30),
  }),
);

export const ContinuityEvidenceChanged = continuityRecord(
  "continuity.evidence.changed",
  z.strictObject({
    status: CiteStatus,
  }),
);

export const ContinuityViewChanged = continuityRecord(
  "continuity.view.changed",
  z.strictObject({
    sections: z.array(ViewSection).min(1).max(5),
    streamId: OpaqueId.nullable(),
  }),
);

export const CONTINUITY_TYPES = [
  ContinuitySourceChanged,
  ContinuityDistillConfigured,
  ContinuityDistillChanged,
  ContinuityCapsuleCreated,
  ContinuityWorkstreamChanged,
  ContinuityTriggerChanged,
  ContinuitySignalChanged,
  ContinuityDreamChanged,
  ContinuityDreamDecided,
  ContinuityDreamApplied,
  ContinuityEvidenceChanged,
  ContinuityViewChanged,
] as const;

// Typed action references for all 37 `continuity.*` actions (Section 9).

export const continuityOverview = actionRef("continuity.overview", {
  description: "Read a consistent Living Blackboard snapshot of attention signals, active workstreams, recent changes, pending dream reviews, and health.",
  ...continuityActions["continuity.overview"],
});

export const continuityChangesList = actionRef("continuity.changes.list", {
  description: "List ordered Continuity changes after a sequence marker, optionally filtered by workstream.",
  ...continuityActions["continuity.changes.list"],
});

export const continuityEvidenceGet = actionRef("continuity.evidence.get", {
  description: "Read a verified byte-range evidence citation and its live quote if authorized and unchanged.",
  ...continuityActions["continuity.evidence.get"],
});

export const continuityWorkstreamList = actionRef("continuity.workstream.list", {
  description: "List workstreams in scope, optionally filtered by state, current status, or search query.",
  ...continuityActions["continuity.workstream.list"],
});

export const continuityWorkstreamGet = actionRef("continuity.workstream.get", {
  description: "Read full details of one workstream including understanding, decisions, rejections, loops, links, and sessions.",
  ...continuityActions["continuity.workstream.get"],
});

export const continuityWorkstreamPoints = actionRef("continuity.workstream.points", {
  description: "Paginate points belonging to a workstream, optionally filtered by point kind.",
  ...continuityActions["continuity.workstream.points"],
});

export const continuityWorkstreamLinks = actionRef("continuity.workstream.links", {
  description: "Paginate linked tasks, runs, artifacts, pages, commitments, streams, and sessions for a workstream.",
  ...continuityActions["continuity.workstream.links"],
});

export const continuityWorkstreamSessions = actionRef("continuity.workstream.sessions", {
  description: "Paginate observed session sources contributing to a workstream.",
  ...continuityActions["continuity.workstream.sessions"],
});

export const continuityWorkstreamCreate = actionRef("continuity.workstream.create", {
  description: "Create a new workstream manually in scope (owner only).",
  ...continuityActions["continuity.workstream.create"],
});

export const continuityWorkstreamUpdate = actionRef("continuity.workstream.update", {
  description: "Update a workstream's title, goal, or lifecycle state with revision check (owner only).",
  ...continuityActions["continuity.workstream.update"],
});

export const continuityWorkstreamLink = actionRef("continuity.workstream.link", {
  description: "Manually link a point to a workstream with revision check (owner only).",
  ...continuityActions["continuity.workstream.link"],
});

export const continuityWorkstreamUnlink = actionRef("continuity.workstream.unlink", {
  description: "Unlink a point from a workstream and permanently exclude it from automatic relinking (owner only).",
  ...continuityActions["continuity.workstream.unlink"],
});

export const continuityCapsuleList = actionRef("continuity.capsule.list", {
  description: "List session capsules in scope, optionally filtered by source, stream, or sequence.",
  ...continuityActions["continuity.capsule.list"],
});

export const continuityCapsuleGet = actionRef("continuity.capsule.get", {
  description: "Read a full session capsule including classification snapshot, handoff, and grounded points.",
  ...continuityActions["continuity.capsule.get"],
});

export const continuityDistillClassify = actionRef("continuity.distill.classify", {
  description: "Inspect deterministic source classification and protection flags without calling a model.",
  ...continuityActions["continuity.distill.classify"],
});

export const continuityDistillConfig = actionRef("continuity.distill.config", {
  description: "Read effective idle distillation configuration for a scope or the global @host installation.",
  ...continuityActions["continuity.distill.config"],
});

export const continuityDistillConfigure = actionRef("continuity.distill.configure", {
  description: "Replace idle distillation configuration for a scope or @host with revision check (owner only).",
  ...continuityActions["continuity.distill.configure"],
});

export const continuityDistillRun = actionRef("continuity.distill.run", {
  description: "Queue an immediate distillation job for a source (owner only; protected sources never use warm path).",
  ...continuityActions["continuity.distill.run"],
});

export const continuityDistillStatus = actionRef("continuity.distill.status", {
  description: "Read status and timing diagnostics of one distillation job.",
  ...continuityActions["continuity.distill.status"],
});

export const continuityDistillList = actionRef("continuity.distill.list", {
  description: "List distillation jobs in scope, optionally filtered by source or job state.",
  ...continuityActions["continuity.distill.list"],
});

export const continuityTriggerList = actionRef("continuity.trigger.list", {
  description: "List conditional return triggers in scope, optionally filtered by stream or state.",
  ...continuityActions["continuity.trigger.list"],
});

export const continuityTriggerGet = actionRef("continuity.trigger.get", {
  description: "Read a single conditional return trigger and its latest 3-valued evaluation.",
  ...continuityActions["continuity.trigger.get"],
});

export const continuityTriggerCreate = actionRef("continuity.trigger.create", {
  description: "Create a typed conditional return trigger on a workstream (owner only).",
  ...continuityActions["continuity.trigger.create"],
});

export const continuityTriggerArm = actionRef("continuity.trigger.arm", {
  description: "Arm a candidate conditional return trigger (owner only).",
  ...continuityActions["continuity.trigger.arm"],
});

export const continuityTriggerConfirm = actionRef("continuity.trigger.confirm", {
  description: "Confirm a matched conditional return trigger against exact match references (owner only).",
  ...continuityActions["continuity.trigger.confirm"],
});

export const continuityTriggerCancel = actionRef("continuity.trigger.cancel", {
  description: "Cancel a non-terminal conditional return trigger (owner only).",
  ...continuityActions["continuity.trigger.cancel"],
});

export const continuityTriggerResolve = actionRef("continuity.trigger.resolve", {
  description: "Mark a fired conditional return trigger resolved (owner only).",
  ...continuityActions["continuity.trigger.resolve"],
});

export const continuitySignalList = actionRef("continuity.signal.list", {
  description: "List attention signals in scope, optionally filtered by stream and state.",
  ...continuityActions["continuity.signal.list"],
});

export const continuitySignalGet = actionRef("continuity.signal.get", {
  description: "Read a single attention signal and its primary citations.",
  ...continuityActions["continuity.signal.get"],
});

export const continuitySignalSnooze = actionRef("continuity.signal.snooze", {
  description: "Snooze an attention signal until a future timestamp and re-evaluate on wakeup (owner only).",
  ...continuityActions["continuity.signal.snooze"],
});

export const continuitySignalClose = actionRef("continuity.signal.close", {
  description: "Close an attention signal occurrence and resolve any linked one-shot trigger (owner only).",
  ...continuityActions["continuity.signal.close"],
});

export const continuityDreamRun = actionRef("continuity.dream.run", {
  description: "Start a 3-stage Light/REM/Deep memory consolidation preview run without modifying long-term memory (owner only).",
  ...continuityActions["continuity.dream.run"],
});

export const continuityDreamList = actionRef("continuity.dream.list", {
  description: "List sleep consolidation runs in scope, optionally filtered by state or reviewOnly.",
  ...continuityActions["continuity.dream.list"],
});

export const continuityDreamStatus = actionRef("continuity.dream.status", {
  description: "Read status, counts, digest, and apply capability of one dream run.",
  ...continuityActions["continuity.dream.status"],
});

export const continuityDreamRetry = actionRef("continuity.dream.retry", {
  description: "Retry a failed dream run from its last saved checkpoint preserving input boundaries (owner only).",
  ...continuityActions["continuity.dream.retry"],
});

export const continuityDreamCancel = actionRef("continuity.dream.cancel", {
  description: "Cancel a queued or running dream consolidation run (owner only).",
  ...continuityActions["continuity.dream.cancel"],
});

export const continuityDreamDiff = actionRef("continuity.dream.diff", {
  description: "Paginate topologically ordered proposed memory operations for a dream run revision.",
  ...continuityActions["continuity.dream.diff"],
});

export const continuityDreamApply = actionRef("continuity.dream.apply", {
  description: "Approve and atomically apply selected staged dream operations to bound memory (owner only).",
  ...continuityActions["continuity.dream.apply"],
});

export const continuityDreamReject = actionRef("continuity.dream.reject", {
  description: "Reject selected staged dream operations and suppress identical re-proposals until new evidence arrives (owner only).",
  ...continuityActions["continuity.dream.reject"],
});

export const continuityDreamDecision = actionRef("continuity.dream.decision", {
  description: "Read the durable decision record and commit receipt status for a dream apply or reject.",
  ...continuityActions["continuity.dream.decision"],
});
