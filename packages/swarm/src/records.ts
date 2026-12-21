import { z } from "zod";
import { record } from "@niwa-labs/niwa/core";
import {
  CommandStateSchema,
  MemberRoleSchema,
  MemberStateSchema,
  MetricsCoverageSchema,
  MissionIdSchema,
  MissionStateSchema,
  ModelSpecSchema,
  NodeStateSchema,
  PostKindSchema,
  WorkspaceModeSchema,
} from "./contracts.ts";

export * from "./contracts.ts";
export * from "./actions.ts";

const SwarmRecordBase = {
  v: z.literal(1),
  mission: MissionIdSchema,
  rev: z.number().int().nonnegative(),
  at: z.number().int().nonnegative(),
  actorId: z.string().min(1).max(128),
  commandId: z.string().min(1).max(128).optional(),
  epoch: z.number().int().positive(),
};

const providerOpts = { providerOnly: "swarm" } as const;

export const SwarmCreated = record(
  "swarm.created",
  z.strictObject({
    ...SwarmRecordBase,
    rootId: z.string().min(1).max(128),
    profile: z.string().min(1).max(128),
    goalRef: z.string().min(1).max(256),
  }),
  providerOpts,
);

export const SwarmBound = record(
  "swarm.bound",
  z.strictObject({
    ...SwarmRecordBase,
    run: z.string().min(1).max(128),
    prior: z.string().min(1).max(128).optional(),
  }),
  providerOpts,
);

export const SwarmCheckpointed = record(
  "swarm.checkpointed",
  z.strictObject({
    ...SwarmRecordBase,
    nextEpoch: z.number().int().positive(),
    checkpointRef: z.string().min(1).max(256),
  }),
  providerOpts,
);

export const SwarmStateChanged = record(
  "swarm.state-changed",
  z.strictObject({
    ...SwarmRecordBase,
    from: MissionStateSchema,
    to: MissionStateSchema,
    reason: z.string().max(500).optional(),
  }),
  providerOpts,
);

export const SwarmMemberAdded = record(
  "swarm.member-added",
  z.strictObject({
    ...SwarmRecordBase,
    member: z.string().min(1).max(64),
    parent: z.string().min(1).max(64).optional(),
    role: MemberRoleSchema,
    briefSeq: z.number().int().nonnegative(),
  }),
  providerOpts,
);

export const SwarmMemberChanged = record(
  "swarm.member-changed",
  z.strictObject({
    ...SwarmRecordBase,
    member: z.string().min(1).max(64),
    gen: z.number().int().positive(),
    from: MemberStateSchema,
    to: MemberStateSchema,
    reason: z.string().max(500).optional(),
  }),
  providerOpts,
);

export const SwarmGenerationBound = record(
  "swarm.generation-bound",
  z.strictObject({
    ...SwarmRecordBase,
    member: z.string().min(1).max(64),
    gen: z.number().int().positive(),
    session: z.string().min(1).max(128),
    model: ModelSpecSchema,
    previous: z.number().int().positive().optional(),
    bundleRef: z.string().min(1).max(256).optional(),
  }),
  providerOpts,
);

export const SwarmChannelChanged = record(
  "swarm.channel-changed",
  z.strictObject({
    ...SwarmRecordBase,
    channel: z.string().min(1).max(64),
    op: z.enum(["create", "subscribe", "unsubscribe", "archive"]),
    member: z.string().min(1).max(64).optional(),
  }),
  providerOpts,
);

export const SwarmPosted = record(
  "swarm.posted",
  z.strictObject({
    ...SwarmRecordBase,
    seq: z.number().int().positive(),
    channel: z.string().min(1).max(64),
    kind: PostKindSchema,
    author: z.string().min(1).max(128),
    recipientCount: z.number().int().nonnegative(),
    replyTo: z.number().int().positive().optional(),
  }),
  providerOpts,
);

export const SwarmCursorAdvanced = record(
  "swarm.cursor-advanced",
  z.strictObject({
    ...SwarmRecordBase,
    member: z.string().min(1).max(64),
    filterHash: z.string().min(1).max(128),
    through: z.number().int().nonnegative(),
  }),
  providerOpts,
);

export const SwarmWaitChanged = record(
  "swarm.wait-changed",
  z.strictObject({
    ...SwarmRecordBase,
    member: z.string().min(1).max(64),
    gen: z.number().int().positive(),
    mode: z.enum(["mentions", "all", "cleared"]),
    since: z.number().int().nonnegative(),
  }),
  providerOpts,
);

export const SwarmCommandChanged = record(
  "swarm.command-changed",
  z.strictObject({
    ...SwarmRecordBase,
    id: z.string().min(1).max(128),
    kind: z.string().min(1).max(64),
    state: CommandStateSchema,
    fence: z.number().int().nonnegative(),
    resultRef: z.string().min(1).max(256).optional(),
  }),
  providerOpts,
);

export const SwarmWakeQueued = record(
  "swarm.wake-queued",
  z.strictObject({
    ...SwarmRecordBase,
    member: z.string().min(1).max(64),
    gen: z.number().int().positive(),
    op: z.string().min(1).max(256),
    seqs: z.array(z.number().int().positive()),
  }),
  providerOpts,
);

export const SwarmWorkspaceChanged = record(
  "swarm.workspace-changed",
  z.strictObject({
    ...SwarmRecordBase,
    workspace: z.string().min(1).max(128),
    mode: WorkspaceModeSchema,
    state: z.enum(["active", "retained", "landed", "removed", "dirty-retained"]),
    treeId: z.string().min(1).max(128).optional(),
  }),
  providerOpts,
);

export const SwarmClaimChanged = record(
  "swarm.claim-changed",
  z.strictObject({
    ...SwarmRecordBase,
    resourceDigest: z.string().min(1).max(128),
    node: z.string().min(1).max(128),
    fence: z.number().int().nonnegative(),
    state: z.enum(["acquired", "released", "blocked"]),
  }),
  providerOpts,
);

export const SwarmBuildFinished = record(
  "swarm.build-finished",
  z.strictObject({
    ...SwarmRecordBase,
    node: z.string().min(1).max(128),
    digest: z.string().min(1).max(128),
    resultRef: z.string().min(1).max(256),
    exit: z.number().int(),
  }),
  providerOpts,
);

export const SwarmPlanChanged = record(
  "swarm.plan-changed",
  z.strictObject({
    ...SwarmRecordBase,
    baseRev: z.number().int().nonnegative(),
    planRev: z.number().int().nonnegative(),
    patchRef: z.string().min(1).max(256),
  }),
  providerOpts,
);

export const SwarmNodeChanged = record(
  "swarm.node-changed",
  z.strictObject({
    ...SwarmRecordBase,
    node: z.string().min(1).max(128),
    nodeRev: z.number().int().nonnegative(),
    state: NodeStateSchema,
    member: z.string().min(1).max(64).optional(),
    op: z.string().min(1).max(256).optional(),
  }),
  providerOpts,
);

export const SwarmEvidenceAdded = record(
  "swarm.evidence-added",
  z.strictObject({
    ...SwarmRecordBase,
    node: z.string().min(1).max(128),
    digest: z.string().min(1).max(128),
    ref: z.string().min(1).max(256),
  }),
  providerOpts,
);

export const SwarmIncidentChanged = record(
  "swarm.incident-changed",
  z.strictObject({
    ...SwarmRecordBase,
    key: z.string().min(1).max(256),
    kind: z.enum([
      "unaddressed-result",
      "unread-coordinator",
      "unanswered-mention",
      "circular-wait",
      "whole-swarm-idle",
      "worker-turn-failure",
      "mcp-failure",
      "circuit-breaker",
    ]),
    state: z.enum(["opened", "pinged", "escalated", "resolved"]),
    refs: z.array(z.string()),
  }),
  providerOpts,
);

export const SwarmDecisionChanged = record(
  "swarm.decision-changed",
  z.strictObject({
    ...SwarmRecordBase,
    id: z.string().min(1).max(128),
    request: z.string().min(1).max(128).optional(),
    state: z.enum(["open", "answered", "cancelled", "expired"]),
  }),
  providerOpts,
);

export const SwarmCaptured = record(
  "swarm.captured",
  z.strictObject({
    ...SwarmRecordBase,
    id: z.string().min(1).max(128),
    seq: z.number().int().nonnegative(),
    node: z.string().min(1).max(128).optional(),
    digest: z.string().min(1).max(128),
  }),
  providerOpts,
);

export const SwarmTelemetry = record(
  "swarm.telemetry",
  z.strictObject({
    ...SwarmRecordBase,
    planRev: z.number().int().nonnegative(),
    throughSeq: z.number().int().nonnegative(),
    coverage: MetricsCoverageSchema,
    dirtyIds: z.array(z.string()),
  }),
  providerOpts,
);

export const SwarmChanged = record(
  "swarm.changed",
  z.strictObject({
    ...SwarmRecordBase,
    sections: z.array(z.string()),
    entityIds: z.array(z.string()),
    actionable: z.boolean(),
  }),
  providerOpts,
);

export const SwarmRollup = record(
  "swarm.rollup",
  z.strictObject({
    ...SwarmRecordBase,
    anchor: z.string().min(1).max(128),
    rootId: z.string().min(1).max(128),
    rootLabel: z.string().min(1).max(160).optional(),
    title: z.string().min(1).max(160),
    goal: z.string().max(1000),
    attentionCount: z.number().int().nonnegative(),
    parentRef: z.string().min(1).max(256).optional(),
    summaryRef: z.string().min(1).max(256).optional(),
    evidenceRefs: z.array(z.string()).optional(),
    state: MissionStateSchema,
  }),
  providerOpts,
);

export const SwarmClosed = record(
  "swarm.closed",
  z.strictObject({
    ...SwarmRecordBase,
    outcome: z.enum(["completed", "cancelled", "failed"]),
    receiptRef: z.string().min(1).max(256),
    retainedAssets: z.array(z.string()),
  }),
  providerOpts,
);

export const SWARM_TYPES = [
  SwarmCreated,
  SwarmBound,
  SwarmCheckpointed,
  SwarmStateChanged,
  SwarmMemberAdded,
  SwarmMemberChanged,
  SwarmGenerationBound,
  SwarmChannelChanged,
  SwarmPosted,
  SwarmCursorAdvanced,
  SwarmWaitChanged,
  SwarmCommandChanged,
  SwarmWakeQueued,
  SwarmWorkspaceChanged,
  SwarmClaimChanged,
  SwarmBuildFinished,
  SwarmPlanChanged,
  SwarmNodeChanged,
  SwarmEvidenceAdded,
  SwarmIncidentChanged,
  SwarmDecisionChanged,
  SwarmCaptured,
  SwarmTelemetry,
  SwarmChanged,
  SwarmRollup,
  SwarmClosed,
] as const;
