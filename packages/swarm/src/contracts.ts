import { z } from "zod";
import { Address } from "@niwa-labs/niwa/core";

export const SWARM_PLUGIN_NAME = "swarm" as const;
export const SWARM_BUILTIN_WORKFLOW_NAME = "swarm-supervisor" as const;

export const INLINE_BODY_MAX_BYTES = 8 * 1024;
export const ARTIFACT_READ_MAX_BYTES = 24 * 1024;
export const DEFAULT_PAGE_LIMIT = 32;
export const MAX_PAGE_LIMIT = 100;
export const WAKE_BUNDLE_MAX_POSTS = 16;
export const WAKE_BUNDLE_MAX_BYTES = 12 * 1024;
/** Inline-byte budget of one sequential `swarm.read` page (the cursor only advances over returned posts). */
export const READ_PAGE_MAX_BYTES = 48 * 1024;

/** Preview sizes of `swarm.snapshot`: compact by default, full only on explicit `detail: "full"`. */
export const SNAPSHOT_PREVIEW_COMPACT = 4;
export const SNAPSHOT_PREVIEW_FULL = 12;

/** Where to fetch what the compact `swarm.status` / `swarm.snapshot` views leave out. */
export const RETRIEVAL_POINTERS: Readonly<Record<string, string>> = {
  board: "swarm.read",
  threads: "swarm.thread",
  artifacts: "swarm.artifact.read",
  plan: "swarm.plan.get",
};
export const SUPERVISOR_ROTATE_COMMANDS = 512;
export const SUPERVISOR_ROTATE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 3_600_000;
export const MONITOR_TICK_MS = 3 * 60 * 1000;
export const MONITOR_ALERT_SPACING_MS = 10 * 60 * 1000;
export const MONITOR_MAX_ALERTS = 3;
export const MONITOR_DORMANCY_MS = 15 * 60 * 1000;

export const MEMBER_NAME_RE = /^[a-z][a-z0-9-]{0,47}$/;
export const CHANNEL_NAME_RE = /^[a-z][a-z0-9-]{0,47}$/;
export const RESERVED_MEMBER_NAMES = new Set(["coordinator", "all", "monitor", "narrator"]);

export function openBoardPath(mission: string): string {
  return `/?target=${encodeURIComponent(`niwa://entity/mission/${mission}`)}`;
}

export const MissionIdSchema = z.string().min(1).max(128);
export const IdempotencyKeySchema = z.string().min(1).max(128);
export const MemberNameSchema = z.string().regex(MEMBER_NAME_RE, "lowercase ASCII [a-z][a-z0-9-]{0,47}");
export const ChannelNameSchema = z.string().regex(CHANNEL_NAME_RE, "lowercase ASCII [a-z][a-z0-9-]{0,47}");

export const RootPinSchema = z.strictObject({
  id: z.string().min(1).max(128),
  rev: z.number().int().positive(),
});
export type RootPin = z.infer<typeof RootPinSchema>;

export const MissionStateSchema = z.enum([
  "creating",
  "running",
  "paused",
  "draining",
  "completed",
  "closing",
  "cancelled",
  "failed",
]);
export type MissionState = z.infer<typeof MissionStateSchema>;

export const TERMINAL_MISSION_STATES: ReadonlySet<MissionState> = new Set([
  "completed",
  "cancelled",
  "failed",
]);

export const MemberStateSchema = z.enum([
  "provisioning",
  "waiting",
  "queued",
  "working",
  "operation-wait",
  "blocked",
  "switching",
  "stopped",
  "retiring",
  "killed",
]);
export type MemberState = z.infer<typeof MemberStateSchema>;

export const LegacyMemberStateSchema = z.enum(["waiting", "working", "stopped", "killed"]);
export type LegacyMemberState = z.infer<typeof LegacyMemberStateSchema>;

export function toLegacyMemberState(state: MemberState): LegacyMemberState {
  switch (state) {
    case "waiting":
    case "provisioning":
      return "waiting";
    case "queued":
    case "working":
    case "operation-wait":
    case "switching":
    case "retiring":
      return "working";
    case "blocked":
    case "stopped":
      return "stopped";
    case "killed":
      return "killed";
  }
}

export const MemberRoleSchema = z.enum(["coordinator", "worker", "verifier", "monitor", "narrator"]);
export type MemberRole = z.infer<typeof MemberRoleSchema>;

export const WorkspaceModeSchema = z.enum(["inherit", "share", "branch"]);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

export const CommandStateSchema = z.enum([
  "pending",
  "claimed",
  "acknowledged",
  "failed",
  "uncertain",
  "cancelled",
]);
export type CommandState = z.infer<typeof CommandStateSchema>;

export const SWARM_COMMAND_KINDS = [
  "provision",
  "wake",
  "steer",
  "interrupt",
  "kill",
  "decision",
  "switch-model",
  "land",
  "pause",
  "resume",
  "cancel",
  "cleanup",
  "build",
  "finish",
] as const;
export const SwarmCommandKindSchema = z.enum(SWARM_COMMAND_KINDS);
export type SwarmCommandKind = z.infer<typeof SwarmCommandKindSchema>;

export const MissionKindSchema = z.enum(["build", "survey", "artifact"]);
export type MissionKind = z.infer<typeof MissionKindSchema>;

/** Exhaustive compile-time and runtime guard for discriminated unions (e.g. `SwarmCommandKind`). */
export function assertNever(value: never, context = "Unexpected value"): never {
  throw new Error(`${context}: ${String(value)}`);
}

export const NodeStateSchema = z.enum([
  "draft",
  "ready",
  "claimed",
  "running",
  "submitted",
  "accepted",
  "blocked",
  "rejected",
  "superseded",
  "dropped",
]);
export type NodeState = z.infer<typeof NodeStateSchema>;

export const NodeKindSchema = z.enum([
  "work",
  "review",
  "integration",
  "synthesis",
  "checkpoint",
  "barrier",
  "coordination",
  "fix",
]);
export type NodeKind = z.infer<typeof NodeKindSchema>;

export const EdgeKindSchema = z.enum(["depends", "review", "barrier", "handoff"]);
export type EdgeKind = z.infer<typeof EdgeKindSchema>;

export const PostKindSchema = z.enum([
  "message",
  "brief",
  "result",
  "checkpoint",
  "done",
  "review",
  "contract",
  "rule",
  "alert",
  "decision",
  "capture",
  "system",
]);
export type PostKind = z.infer<typeof PostKindSchema>;

export const DomainOutcomeStatusSchema = z.enum(["ok", "conflict", "invalid", "blocked", "unavailable"]);
export type DomainOutcomeStatus = z.infer<typeof DomainOutcomeStatusSchema>;

export class SwarmDomainError extends Error {
  readonly status: Exclude<DomainOutcomeStatus, "ok">;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryCondition?: string;
  readonly currentRev?: number;
  readonly evidenceRefs?: readonly string[];

  constructor(opts: {
    status: Exclude<DomainOutcomeStatus, "ok">;
    code: string;
    message: string;
    retryable?: boolean;
    retryCondition?: string;
    currentRev?: number;
    evidenceRefs?: readonly string[];
  }) {
    super(opts.message);
    this.name = "SwarmDomainError";
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable ?? false;
    this.retryCondition = opts.retryCondition;
    this.currentRev = opts.currentRev;
    this.evidenceRefs = opts.evidenceRefs;
  }
}

export class SwarmDeniedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SwarmDeniedError";
    this.code = code;
  }
}

export const SessionModeSchema = z.enum(["ask", "auto", "full"]);
export type SessionMode = z.infer<typeof SessionModeSchema>;

export const ModelSpecSchema = z.strictObject({
  harness: z.string().min(1).max(128),
  model: z.string().min(1).max(128),
  effort: z.string().min(1).max(64).optional(),
  /** Host session profile forwarded as `profile` on `session.start`. */
  sessionProfile: z.string().min(1).max(128).optional(),
  /** Permission mode forwarded as `mode` on `session.start` when supported by the harness. */
  mode: SessionModeSchema.optional(),
  /** Explicit model vendor/generation (used for strict reviewer independence). */
  vendor: z.string().min(1).max(64).optional(),
  /** Harness-kind options block, e.g. `{ ncode: { mode, prompt } }` or `{ pi: {...} }`. */
  options: z.record(z.string().min(1).max(64), z.unknown()).optional(),
});
export type ModelSpec = z.infer<typeof ModelSpecSchema>;

export const MissionBudgetSchema = z.enum(["small", "medium", "large"]);
export type MissionBudget = z.infer<typeof MissionBudgetSchema>;

export const GoalSchema = z.strictObject({
  title: z.string().min(1).max(160),
  badge: z.string().trim().min(1).max(18).optional().describe("Ultra-short 1-2 word badge (<=18 chars) for status bars and compact UI slots."),
  line: z.string().max(240).optional(),
  details: z.string().max(8192).optional(),
  ref: z.string().min(1).max(256).optional(),
});
export type Goal = z.infer<typeof GoalSchema>;

export const GoalInputSchema = z.union([
  z.string().min(1).max(8192),
  z.strictObject({
    title: z.string().min(1).max(160),
    badge: z.string().trim().min(1).max(18).optional().describe("Ultra-short 1-2 word badge (<=18 chars) for status bars and compact UI slots."),
    line: z.string().max(240).optional(),
    details: z.string().max(8192).optional(),
  }),
]);
export type GoalInput = z.infer<typeof GoalInputSchema>;

export const ProjectBadgeSchema = z.strictObject({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(160),
});
export type ProjectBadge = z.infer<typeof ProjectBadgeSchema>;

export const MetricsUnitSchema = z.enum(["rounds", "turns", "lower-bound", "planning"]);
export type MetricsUnit = z.infer<typeof MetricsUnitSchema>;

export const MetricsCoverageSchema = z.enum(["exact", "turn-fallback", "lower-bound", "none"]);
export type MetricsCoverage = z.infer<typeof MetricsCoverageSchema>;

export const BottleneckSummarySchema = z.strictObject({
  nodeId: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  member: z.string().min(1).max(64).nullable(),
  state: NodeStateSchema,
  slack: z.number().nonnegative(),
  delayMs: z.number().int().nonnegative(),
  reason: z.string().max(240).optional(),
});
export type BottleneckSummary = z.infer<typeof BottleneckSummarySchema>;

export const ProgressSummarySchema = z.strictObject({
  fraction: z.number().min(0).max(1).nullable(),
  planRev: z.number().int().nonnegative(),
  unit: MetricsUnitSchema,
  criticalSteps: z.number().nonnegative().optional(),
  totalWork: z.number().nonnegative().optional(),
  toolCalls: z.number().int().nonnegative().optional(),
  parallelism: z.number().positive().nullable().optional(),
  activeWorkers: z.number().int().nonnegative().optional(),
  acceptedNodes: z.number().int().nonnegative().optional(),
  requiredNodes: z.number().int().nonnegative().optional(),
  bottleneck: BottleneckSummarySchema.nullable().optional(),
});
export type ProgressSummary = z.infer<typeof ProgressSummarySchema>;

export const MissionRowSchema = z.strictObject({
  mission: MissionIdSchema,
  title: z.string().min(1).max(160),
  badge: z.string().min(1).max(18).optional(),
  line: z.string().max(240).optional(),
  project: ProjectBadgeSchema,
  state: MissionStateSchema,
  activeWorkers: z.number().int().nonnegative(),
  progress: ProgressSummarySchema,
  attention: z.boolean(),
  attentionCount: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  created: z.number().int().nonnegative(),
  rev: z.number().int().nonnegative(),
  open_board: z.string().min(1).max(512),
  budget: MissionBudgetSchema.optional(),
});
export type MissionRow = z.infer<typeof MissionRowSchema>;

export const GenericWaitSchema = z.strictObject({
  waiting: z.boolean(),
  kind: z.enum(["operation-wait", "decision", "build", "dependency", "claim", "paused"]),
  operation: z.string().min(1).max(256).optional(),
  since: z.number().int().nonnegative(),
  label: z.string().min(1).max(160),
});
export type GenericWait = z.infer<typeof GenericWaitSchema>;

export const ActiveToolSchema = z.strictObject({
  tool: z.string().min(1).max(64),
  status: z.string().min(1).max(32),
  started: z.number().int().nonnegative(),
});
export type ActiveTool = z.infer<typeof ActiveToolSchema>;

export const RecentToolSchema = z.strictObject({
  tool: z.string().min(1).max(64),
  status: z.string().min(1).max(32),
  at: z.number().int().nonnegative(),
});
export type RecentTool = z.infer<typeof RecentToolSchema>;

export const MemberViewSchema = z.strictObject({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(64),
  displayLabel: z.string().min(1).max(200),
  role: MemberRoleSchema,
  parent: z.string().min(1).max(64).nullable(),
  groupId: z.string().min(1).max(64).nullable(),
  generation: z.number().int().positive(),
  model: ModelSpecSchema,
  state: MemberStateSchema,
  legacyState: LegacyMemberStateSchema,
  session: z.string().min(1).max(128).nullable(),
  workspaceId: z.string().min(1).max(128),
  workspaceMode: WorkspaceModeSchema,
  ownedPaths: z.array(z.string()),
  wait: GenericWaitSchema.nullable(),
  reason: z.string().max(500).nullable(),
  pendingInboxCount: z.number().int().nonnegative(),
  lastReadSeq: z.number().int().nonnegative(),
  lastPostSeq: z.number().int().positive().nullable(),
  lastActive: z.number().int().nonnegative(),
  rev: z.number().int().nonnegative(),
  handoffMode: z.enum(["native", "replayed", "summarized"]).nullable().optional(),
  currentNodeId: z.string().min(1).max(128).nullable().optional(),
  currentActivity: z.string().max(200).nullable().optional(),
  activeTool: ActiveToolSchema.nullable().optional(),
  recentTools: z.array(RecentToolSchema).max(4).optional(),
});
export type MemberView = z.infer<typeof MemberViewSchema>;

export const PostAddressesSchema = z.strictObject({
  members: z.array(z.string()),
  groups: z.array(z.string()),
  channels: z.array(z.string()),
  all: z.boolean(),
});
export type PostAddresses = z.infer<typeof PostAddressesSchema>;

export const PostViewSchema = z.strictObject({
  seq: z.number().int().positive(),
  channel: z.string().min(1).max(64),
  author: z.string().min(1).max(128),
  authorKind: z.enum(["member", "owner", "external", "system"]),
  generation: z.number().int().positive().nullable().optional(),
  kind: PostKindSchema,
  body: z.string().optional(),
  bodyRef: z.string().min(1).max(256).optional(),
  truncated: z.boolean().optional(),
  preview: z.string(),
  refs: z.array(z.number().int().positive()),
  addresses: PostAddressesSchema,
  replyTo: z.number().int().positive().nullable().optional(),
  rootSeq: z.number().int().positive().nullable().optional(),
  deliveryState: z.enum(["accepted", "pending", "delivered", "seen"]).optional(),
  recipientCount: z.number().int().nonnegative(),
  created: z.number().int().nonnegative(),
});
export type PostView = z.infer<typeof PostViewSchema>;

export const ChannelViewSchema = z.strictObject({
  name: ChannelNameSchema,
  state: z.enum(["active", "archived"]),
  creator: z.string().min(1).max(128),
  subscribers: z.array(z.string()),
  unreadCount: z.number().int().nonnegative().optional(),
  rev: z.number().int().nonnegative(),
});
export type ChannelView = z.infer<typeof ChannelViewSchema>;

export const EvidenceEntrySchema = z.strictObject({
  kind: z.string().min(1).max(64),
  ref: z.string().min(1).max(256),
  digest: z.string().min(1).max(128).optional(),
  patchId: z.string().min(1).max(128).optional(),
  fromSha: z.string().min(1).max(128).optional(),
  toSha: z.string().min(1).max(128).optional(),
  by: z.string().min(1).max(128).optional(),
  note: z.string().max(1000).optional(),
  at: z.number().int().nonnegative(),
});
export type EvidenceEntry = z.infer<typeof EvidenceEntrySchema>;

export const NodeViewSchema = z.strictObject({
  id: z.string().min(1).max(128),
  thread: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  kind: NodeKindSchema,
  estimate: z.number().int().positive().nullable(),
  creditedRounds: z.number().int().nonnegative(),
  residual: z.number().int().nonnegative().nullable(),
  state: NodeStateSchema,
  required: z.boolean(),
  owner: z.string().min(1).max(64).nullable(),
  reviewer: z.string().min(1).max(64).nullable().optional(),
  paths: z.array(z.string()),
  criteria: z.array(z.string()),
  waits: z.array(z.string()),
  evidence: z.array(EvidenceEntrySchema),
  digest: z.string().min(1).max(128).nullable(),
  rev: z.number().int().nonnegative(),
});
export type NodeView = z.infer<typeof NodeViewSchema>;

export const EdgeViewSchema = z.strictObject({
  pred: z.string().min(1).max(128),
  succ: z.string().min(1).max(128),
  kind: EdgeKindSchema,
  introduced: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative().nullable().optional(),
});
export type EdgeView = z.infer<typeof EdgeViewSchema>;

export const ThreadViewSchema = z.strictObject({
  id: z.string().min(1).max(128),
  phase: z.string().min(1).max(128),
  ordinal: z.number().int().nonnegative(),
  title: z.string().min(1).max(200),
  goal: z.string().max(1000),
  criteria: z.array(z.string()),
  state: z.enum(["pending", "active", "blocked", "accepted"]),
  nodeCount: z.number().int().nonnegative(),
  acceptedCount: z.number().int().nonnegative(),
  requiredCount: z.number().int().nonnegative(),
  ownedPaths: z.array(z.string()),
  reviewerPair: z
    .strictObject({
      writer: z.string().min(1).max(64).optional(),
      reviewer: z.string().min(1).max(64).optional(),
    })
    .nullable()
    .optional(),
  currentDigest: z.string().min(1).max(128).nullable().optional(),
  nextGate: z.string().max(240).nullable().optional(),
  blockers: z.array(z.string()),
  evidenceRefs: z.array(z.string()),
  rev: z.number().int().nonnegative(),
});
export type ThreadView = z.infer<typeof ThreadViewSchema>;

export const StageBarSchema = z.strictObject({
  phase: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  baselineSpan: z.number().nonnegative(),
  completedSpan: z.number().nonnegative(),
  remainingSpan: z.number().nonnegative(),
  waiting: z.boolean(),
  state: z.enum(["done", "active", "waiting", "pending"]),
});
export type StageBar = z.infer<typeof StageBarSchema>;

export const LaneMetricSchema = z.strictObject({
  nodeId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  member: z.string().min(1).max(64).nullable(),
  earliestStart: z.number().nonnegative(),
  earliestFinish: z.number().nonnegative(),
  weight: z.number().nonnegative(),
  residual: z.number().nonnegative().nullable(),
  slack: z.number().nonnegative(),
  onCriticalPath: z.boolean(),
  state: NodeStateSchema,
  waiting: z.boolean(),
});
export type LaneMetric = z.infer<typeof LaneMetricSchema>;

export const MetricsSnapshotSchema = z.strictObject({
  mission: MissionIdSchema,
  planRev: z.number().int().nonnegative(),
  throughSeq: z.number().int().nonnegative(),
  asOf: z.number().int().nonnegative(),
  unit: MetricsUnitSchema,
  coverage: MetricsCoverageSchema,
  criticalSteps: z.number().nonnegative(),
  totalWork: z.number().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  coordinationCalls: z.number().int().nonnegative(),
  overheadWork: z.number().nonnegative(),
  parallelism: z.number().positive().nullable(),
  activeWorkers: z.number().int().nonnegative(),
  baselineSpan: z.number().nonnegative().nullable(),
  remainingSpan: z.number().nonnegative().nullable(),
  forecastFraction: z.number().min(0).max(1).nullable(),
  acceptedNodes: z.number().int().nonnegative(),
  requiredNodes: z.number().int().nonnegative(),
  isBarrierStructured: z.boolean(),
  stages: z.array(StageBarSchema),
  lanes: z.array(LaneMetricSchema),
  criticalChain: z.array(z.string()),
  tiedPaths: z.array(z.array(z.string())),
  bottlenecks: z.array(BottleneckSummarySchema),
  timeBreakdown: z.strictObject({
    executionMs: z.number().int().nonnegative(),
    operationWaitMs: z.number().int().nonnegative(),
    humanWaitMs: z.number().int().nonnegative(),
    buildMs: z.number().int().nonnegative(),
  }),
  replanMarker: z
    .strictObject({
      priorRev: z.number().int().nonnegative(),
      deltaFraction: z.number().nullable(),
      reason: z.string().max(300),
    })
    .nullable()
    .optional(),
});
export type MetricsSnapshot = z.infer<typeof MetricsSnapshotSchema>;

export const AttentionPrioritySchema = z.enum(["decision", "failure", "review", "stuck", "error", "fyi"]);
export type AttentionPriority = z.infer<typeof AttentionPrioritySchema>;

export const AttentionItemSchema = z.strictObject({
  id: z.string().min(1).max(128),
  priority: AttentionPrioritySchema,
  title: z.string().min(1).max(200),
  detail: z.string().max(500),
  entityId: z.string().min(1).max(128).optional(),
  member: z.string().min(1).max(64).optional(),
  nodeId: z.string().min(1).max(128).optional(),
  requestId: z.string().min(1).max(128).optional(),
  seq: z.number().int().positive().optional(),
  at: z.number().int().nonnegative(),
});
export type AttentionItem = z.infer<typeof AttentionItemSchema>;

export const DecisionOptionSchema = z.strictObject({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(160),
  description: z.string().max(400).optional(),
});
export type DecisionOption = z.infer<typeof DecisionOptionSchema>;

export const DecisionViewSchema = z.strictObject({
  id: z.string().min(1).max(128),
  request: z.string().min(1).max(128).nullable(),
  node: z.string().min(1).max(128).nullable(),
  question: z.string().min(1).max(2000),
  questionRef: z.string().min(1).max(256),
  options: z.array(DecisionOptionSchema),
  state: z.enum(["open", "answered", "cancelled", "expired"]),
  answerRef: z.string().min(1).max(256).nullable(),
  answer: z.unknown().optional(),
  deadline: z.number().int().nonnegative().nullable(),
  created: z.number().int().nonnegative(),
});
export type DecisionView = z.infer<typeof DecisionViewSchema>;

export const CaptureViewSchema = z.strictObject({
  id: z.string().min(1).max(128),
  seq: z.number().int().nonnegative(),
  node: z.string().min(1).max(128).nullable(),
  thread: z.string().min(1).max(128).nullable().optional(),
  member: z.string().min(1).max(64),
  artifact: z.string().min(1).max(256),
  thumb: z.string().min(1).max(256).nullable(),
  digest: z.string().min(1).max(128),
  mime: z.enum(["image/png", "image/jpeg", "image/webp"]),
  bytes: z.number().int().nonnegative(),
  caption: z.string().max(500),
  at: z.number().int().nonnegative(),
});
export type CaptureView = z.infer<typeof CaptureViewSchema>;

export const WorkspaceViewSchema = z.strictObject({
  id: z.string().min(1).max(128),
  mode: WorkspaceModeSchema,
  base: z.string().min(1).max(128),
  treeId: z.string().min(1).max(128).nullable(),
  cacheId: z.string().min(1).max(128).nullable(),
  state: z.enum(["active", "retained", "landed", "removed", "dirty-retained"]),
  refCount: z.number().int().nonnegative(),
  landedRef: z.string().min(1).max(256).nullable(),
});
export type WorkspaceView = z.infer<typeof WorkspaceViewSchema>;

export const CatalogModelSchema = z.strictObject({
  harness: z.string().min(1).max(128),
  model: z.string().min(1).max(128),
  displayName: z.string().min(1).max(160),
  efforts: z.array(z.string()),
  supportsMcp: z.boolean(),
  supportsResume: z.boolean(),
  supportsLiveSteer: z.boolean(),
  recommendedRoles: z.array(MemberRoleSchema),
  sessionProfile: z.string().min(1).max(128).optional(),
  mode: SessionModeSchema.optional(),
  vendor: z.string().min(1).max(64).optional(),
  options: z.record(z.string().min(1).max(64), z.unknown()).optional(),
  /** Budgets this model is recommended for (hint only; absent means all budgets). */
  budgets: z.array(MissionBudgetSchema).optional(),
});
export type CatalogModel = z.infer<typeof CatalogModelSchema>;

export const PresetViewSchema = z.strictObject({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(160),
  description: z.string().max(400),
  defaultGoal: GoalSchema.optional(),
  workspaceMode: WorkspaceModeSchema,
  requireIndependentReview: z.boolean(),
  maxLiveMembers: z.number().int().positive(),
  maxDepth: z.number().int().nonnegative(),
  coordinatorModel: ModelSpecSchema.optional(),
  allowedModels: z.array(z.string()).optional(),
  buildProfileId: z.string().min(1).max(128).nullable().optional(),
  budget: MissionBudgetSchema.optional(),
});
export type PresetView = z.infer<typeof PresetViewSchema>;

export const AckSchema = z.strictObject({
  mission: MissionIdSchema,
  command: z.string().min(1).max(128),
  state: CommandStateSchema,
  rev: z.number().int().nonnegative(),
});
export type Ack = z.infer<typeof AckSchema>;

export const ActivityEventSchema = z.strictObject({
  id: z.string().min(1).max(128),
  kind: z.string().min(1).max(64),
  member: z.string().min(1).max(64).nullable(),
  node: z.string().min(1).max(128).nullable(),
  summary: z.string().max(300),
  ref: z.string().max(256).optional(),
  at: z.number().int().nonnegative(),
});
export type ActivityEvent = z.infer<typeof ActivityEventSchema>;

export function pageSchema<T extends z.ZodTypeAny>(item: T) {
  return z.strictObject({
    items: z.array(item),
    next: z.string().min(1).max(2048).optional(),
    asOf: z.number().int().nonnegative(),
    rev: z.number().int().nonnegative(),
  });
}

export const PlanPatchOpSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("goal"),
    title: z.string().min(1).max(160),
    badge: z.string().trim().min(1).max(18).optional().describe("Ultra-short 1-2 word badge (<=18 chars) for status bars and compact UI slots."),
    line: z.string().max(240).optional(),
    details: z.string().max(8192).optional(),
  }),
  z.strictObject({
    op: z.literal("phase"),
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(200),
    ordinal: z.number().int().nonnegative(),
  }),
  z.strictObject({
    op: z.literal("thread"),
    id: z.string().min(1).max(128),
    phase: z.string().min(1).max(128),
    ordinal: z.number().int().nonnegative(),
    title: z.string().min(1).max(200),
    goal: z.string().max(1000),
    criteria: z.array(z.string().max(300)).max(32).optional(),
    expectedRev: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    op: z.literal("addNode"),
    id: z.string().min(1).max(128).describe("Short 1-word node id (<=12 chars, e.g. 'clock', 'replay', 'review') for compact progress bars."),
    thread: z.string().min(1).max(128),
    title: z.string().min(1).max(200),
    kind: NodeKindSchema.optional(),
    estimate: z.number().int().positive().nullable().optional(),
    required: z.boolean().optional(),
    owner: z.string().min(1).max(64).nullable().optional(),
    paths: z.array(z.string().min(1).max(512)).max(64).optional(),
    criteria: z.array(z.string().max(300)).max(32).optional(),
  }),
  z.strictObject({
    op: z.literal("estimate"),
    node: z.string().min(1).max(128),
    estimate: z.number().int().positive(),
    expectedRev: z.number().int().nonnegative(),
  }),
  z.strictObject({
    op: z.literal("link"),
    pred: z.string().min(1).max(128),
    succ: z.string().min(1).max(128),
    kind: EdgeKindSchema.optional(),
  }),
  z.strictObject({
    op: z.literal("unlink"),
    pred: z.string().min(1).max(128),
    succ: z.string().min(1).max(128),
  }),
  z.strictObject({
    op: z.literal("assign"),
    node: z.string().min(1).max(128),
    owner: z.string().min(1).max(64).nullable(),
    expectedRev: z.number().int().nonnegative(),
  }),
  z.strictObject({
    op: z.literal("split"),
    node: z.string().min(1).max(128),
    expectedRev: z.number().int().nonnegative(),
    residualId: z.string().min(1).max(128),
    residualTitle: z.string().min(1).max(200),
    residualEstimate: z.number().int().positive().optional(),
    checkpointEstimate: z.number().int().positive().optional(),
  }),
  z.strictObject({
    op: z.literal("waive"),
    node: z.string().min(1).max(128),
    expectedRev: z.number().int().nonnegative(),
    reason: z.string().min(1).max(500),
    evidenceRef: z.string().min(1).max(256).optional(),
  }),
  z.strictObject({
    op: z.literal("replace"),
    node: z.string().min(1).max(128),
    expectedRev: z.number().int().nonnegative(),
    replacementId: z.string().min(1).max(128),
    title: z.string().min(1).max(200),
    estimate: z.number().int().positive().optional(),
    reason: z.string().min(1).max(500),
  }),
  z.strictObject({
    op: z.literal("accept"),
    node: z.string().min(1).max(128),
    expectedRev: z.number().int().nonnegative(),
    candidateDigest: z.string().min(1).max(128),
    reviewedDigest: z.string().min(1).max(128),
    reviewer: z.string().min(1).max(64),
    evidenceRefs: z.array(z.string().min(1).max(256)).min(1),
  }),
]);
export type PlanPatchOp = z.infer<typeof PlanPatchOpSchema>;

export const ExternalWaitOpenRequestSchema = z.strictObject({
  id: z.string().min(1).max(128),
  member: z.string().min(1).max(64).optional(),
  session: z.string().min(1).max(128).optional(),
  question: z.string().min(1),
  title: z.string().min(1),
  kind: z.string().min(1),
  to: Address,
});
export type ExternalWaitOpenRequest = z.infer<typeof ExternalWaitOpenRequestSchema>;

export const ExternalWaitEventKindSchema = z.enum([
  "request-opened",
  "session-ended",
  "worker-stalled",
  "state-changed",
]);
export type ExternalWaitEventKind = z.infer<typeof ExternalWaitEventKindSchema>;

export const ExternalWaitEventSchema = z.strictObject({
  kind: ExternalWaitEventKindSchema,
  member: z.string().min(1).max(64).optional(),
  session: z.string().min(1).max(128).optional(),
  summary: z.string().min(1).max(500),
  at: z.number().int().nonnegative(),
});
export type ExternalWaitEvent = z.infer<typeof ExternalWaitEventSchema>;

export const AgyPlanJsonSchema = z.strictObject({
  goal: z.string(),
  planRev: z.number().int().nonnegative(),
  threads: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      phase: z.string(),
      tasks: z.array(
        z.strictObject({
          id: z.string(),
          title: z.string(),
          state: NodeStateSchema,
          owner: z.string().nullable(),
          dependsOn: z.array(z.string()),
        }),
      ),
    }),
  ),
});
export type AgyPlanJson = z.infer<typeof AgyPlanJsonSchema>;
