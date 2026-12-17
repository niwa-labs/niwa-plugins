// Swarm Studio browser wire contracts for @niwa-labs/swarm trusted UI module.
// All input objects conform to backend z.strictObject schemas (zero extraneous keys).

export type MissionState =
  | "creating"
  | "running"
  | "paused"
  | "draining"
  | "completed"
  | "closing"
  | "cancelled"
  | "failed";

export type MemberState =
  | "provisioning"
  | "waiting"
  | "queued"
  | "working"
  | "operation-wait"
  | "blocked"
  | "switching"
  | "stopped"
  | "retiring"
  | "killed";

export type LegacyMemberState = "waiting" | "working" | "stopped" | "killed";
export type MemberRole = "coordinator" | "worker" | "verifier" | "monitor" | "narrator";
export type WorkspaceMode = "inherit" | "share" | "branch";
export type CommandState = "pending" | "claimed" | "acknowledged" | "failed" | "uncertain" | "cancelled";

export type NodeState =
  | "draft"
  | "ready"
  | "claimed"
  | "running"
  | "submitted"
  | "accepted"
  | "blocked"
  | "rejected"
  | "superseded"
  | "dropped";

export type NodeKind =
  | "work"
  | "review"
  | "integration"
  | "synthesis"
  | "checkpoint"
  | "barrier"
  | "coordination"
  | "fix";

export type EdgeKind = "depends" | "review" | "barrier" | "handoff";

export type PostKind =
  | "message"
  | "brief"
  | "result"
  | "checkpoint"
  | "done"
  | "review"
  | "contract"
  | "rule"
  | "alert"
  | "decision"
  | "capture"
  | "system";

export type MetricsUnit = "rounds" | "turns" | "lower-bound" | "planning";
export type MetricsCoverage = "exact" | "turn-fallback" | "lower-bound" | "none";
export type AttentionPriority = "decision" | "failure" | "review" | "stuck" | "error" | "fyi";

export interface RootPin {
  readonly id: string;
  readonly rev: number;
}

export interface ModelSpec {
  readonly harness: string;
  readonly model: string;
  readonly effort?: string;
  readonly sessionProfile?: string;
  readonly mode?: "ask" | "auto" | "full";
  readonly vendor?: string;
  readonly options?: Readonly<Record<string, unknown>>;
}

export type MissionBudget = "small" | "medium" | "large";

export interface Goal {
  readonly title: string;
  readonly line?: string;
  readonly details?: string;
  readonly ref?: string;
}

export type GoalInput =
  | string
  | {
      readonly title: string;
      readonly line?: string;
      readonly details?: string;
    };

export interface ProjectBadge {
  readonly id: string;
  readonly label: string;
}

export interface BottleneckSummary {
  readonly nodeId: string;
  readonly title: string;
  readonly member: string | null;
  readonly state: NodeState;
  readonly slack: number;
  readonly delayMs: number;
  readonly reason?: string;
}

export interface ProgressSummary {
  readonly fraction: number | null;
  readonly planRev: number;
  readonly unit: MetricsUnit;
  readonly criticalSteps?: number;
  readonly totalWork?: number;
  readonly toolCalls?: number;
  readonly parallelism?: number | null;
  readonly activeWorkers?: number;
  readonly acceptedNodes?: number;
  readonly requiredNodes?: number;
  readonly bottleneck?: BottleneckSummary | null;
}

export interface MissionRow {
  readonly mission: string;
  readonly title: string;
  readonly line?: string;
  readonly project: ProjectBadge;
  readonly state: MissionState;
  readonly activeWorkers: number;
  readonly progress: ProgressSummary;
  readonly attention: boolean;
  readonly attentionCount: number;
  readonly updated: number;
  readonly created: number;
  readonly rev: number;
  readonly open_board: string;
  readonly budget?: MissionBudget;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly next?: string;
  readonly asOf: number;
  readonly rev: number;
}

export interface GenericWait {
  readonly waiting: boolean;
  readonly kind: "operation-wait" | "decision" | "build" | "dependency" | "claim" | "paused";
  readonly operation?: string;
  readonly since: number;
  readonly label: string;
}

export type ToolHint = string | { readonly name?: string; readonly tool?: string; readonly status?: string };

export interface MemberView {
  readonly id: string;
  readonly name: string;
  readonly displayLabel: string;
  readonly role: MemberRole;
  readonly parent: string | null;
  readonly groupId: string | null;
  readonly generation: number;
  readonly model: ModelSpec;
  readonly state: MemberState;
  readonly legacyState: LegacyMemberState;
  readonly session: string | null;
  readonly workspaceId: string;
  readonly workspaceMode: WorkspaceMode;
  readonly ownedPaths: readonly string[];
  readonly wait: GenericWait | null;
  readonly reason: string | null;
  readonly pendingInboxCount: number;
  readonly lastReadSeq: number;
  readonly lastPostSeq: number | null;
  readonly lastActive: number;
  readonly rev: number;
  readonly handoffMode?: "native" | "replayed" | "summarized" | null;
  readonly currentNodeId?: string | null;
  readonly currentActivity?: string | null;
  readonly activeTool?: ToolHint | null;
  readonly recentTools?: readonly ToolHint[];
}

export interface PostAddresses {
  readonly members: readonly string[];
  readonly groups: readonly string[];
  readonly channels: readonly string[];
  readonly all: boolean;
}

export interface PostView {
  readonly seq: number;
  readonly channel: string;
  readonly author: string;
  readonly authorKind: "member" | "owner" | "external" | "system";
  readonly generation?: number | null;
  readonly kind: PostKind;
  readonly body?: string;
  readonly bodyRef?: string;
  readonly truncated?: boolean;
  readonly preview: string;
  readonly refs: readonly number[];
  readonly addresses: PostAddresses;
  readonly replyTo?: number | null;
  readonly rootSeq?: number | null;
  readonly deliveryState?: "accepted" | "pending" | "delivered" | "seen";
  readonly recipientCount: number;
  readonly created: number;
}

export interface ChannelView {
  readonly name: string;
  readonly state: "active" | "archived";
  readonly creator: string;
  readonly subscribers: readonly string[];
  readonly unreadCount?: number;
  readonly rev: number;
}

export interface EvidenceEntry {
  readonly kind: string;
  readonly ref: string;
  readonly digest?: string;
  readonly by?: string;
  readonly note?: string;
  readonly at: number;
}

export interface NodeView {
  readonly id: string;
  readonly thread: string;
  readonly title: string;
  readonly kind: NodeKind;
  readonly estimate: number | null;
  readonly creditedRounds: number;
  readonly residual: number | null;
  readonly state: NodeState;
  readonly required: boolean;
  readonly owner: string | null;
  readonly reviewer?: string | null;
  readonly paths: readonly string[];
  readonly criteria: readonly string[];
  readonly waits: readonly string[];
  readonly evidence: readonly EvidenceEntry[];
  readonly digest: string | null;
  readonly rev: number;
}

export interface EdgeView {
  readonly pred: string;
  readonly succ: string;
  readonly kind: EdgeKind;
  readonly introduced: number;
  readonly removed?: number | null;
}

export interface ThreadView {
  readonly id: string;
  readonly phase: string;
  readonly ordinal: number;
  readonly title: string;
  readonly goal: string;
  readonly criteria: readonly string[];
  readonly state: "pending" | "active" | "blocked" | "accepted";
  readonly nodeCount: number;
  readonly acceptedCount: number;
  readonly requiredCount: number;
  readonly ownedPaths: readonly string[];
  readonly reviewerPair?: {
    readonly writer?: string;
    readonly reviewer?: string;
  } | null;
  readonly currentDigest?: string | null;
  readonly nextGate?: string | null;
  readonly blockers: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly rev: number;
}

export interface StageBar {
  readonly phase: string;
  readonly title: string;
  readonly baselineSpan: number;
  readonly completedSpan: number;
  readonly remainingSpan: number;
  readonly waiting: boolean;
  readonly state: "done" | "active" | "waiting" | "pending";
}

export interface LaneMetric {
  readonly nodeId: string;
  readonly threadId: string;
  readonly title: string;
  readonly member: string | null;
  readonly earliestStart: number;
  readonly earliestFinish: number;
  readonly weight: number;
  readonly residual: number | null;
  readonly slack: number;
  readonly onCriticalPath: boolean;
  readonly state: NodeState;
  readonly waiting: boolean;
}

export interface MetricsSnapshot {
  readonly mission: string;
  readonly planRev: number;
  readonly throughSeq: number;
  readonly asOf: number;
  readonly unit: MetricsUnit;
  readonly coverage: MetricsCoverage;
  readonly criticalSteps: number;
  readonly totalWork: number;
  readonly toolCalls: number;
  readonly coordinationCalls: number;
  readonly overheadWork: number;
  readonly parallelism: number | null;
  readonly activeWorkers: number;
  readonly baselineSpan: number | null;
  readonly remainingSpan: number | null;
  readonly forecastFraction: number | null;
  readonly acceptedNodes: number;
  readonly requiredNodes: number;
  readonly isBarrierStructured: boolean;
  readonly stages: readonly StageBar[];
  readonly lanes: readonly LaneMetric[];
  readonly criticalChain: readonly string[];
  readonly tiedPaths: readonly (readonly string[])[];
  readonly bottlenecks: readonly BottleneckSummary[];
  readonly timeBreakdown: {
    readonly executionMs: number;
    readonly operationWaitMs: number;
    readonly humanWaitMs: number;
    readonly buildMs: number;
  };
  readonly replanMarker?: {
    readonly priorRev: number;
    readonly deltaFraction: number | null;
    readonly reason: string;
  } | null;
}

export interface AttentionItem {
  readonly id: string;
  readonly priority: AttentionPriority;
  readonly title: string;
  readonly detail: string;
  readonly entityId?: string;
  readonly member?: string;
  readonly nodeId?: string;
  readonly requestId?: string;
  readonly seq?: number;
  readonly at: number;
}

export interface DecisionOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface DecisionView {
  readonly id: string;
  readonly request: string | null;
  readonly node: string | null;
  readonly question: string;
  readonly questionRef: string;
  readonly options: readonly DecisionOption[];
  readonly state: "open" | "answered" | "cancelled" | "expired";
  readonly answerRef: string | null;
  readonly answer?: unknown;
  readonly deadline: number | null;
  readonly created: number;
}

export interface CaptureView {
  readonly id: string;
  readonly seq: number;
  readonly node: string | null;
  readonly thread?: string | null;
  readonly member: string;
  readonly artifact: string;
  readonly thumb: string | null;
  readonly digest: string;
  readonly mime: "image/png" | "image/jpeg" | "image/webp";
  readonly bytes: number;
  readonly caption: string;
  readonly at: number;
}

export interface WorkspaceView {
  readonly id: string;
  readonly mode: WorkspaceMode;
  readonly base: string;
  readonly treeId: string | null;
  readonly cacheId: string | null;
  readonly state: "active" | "retained" | "landed" | "removed" | "dirty-retained";
  readonly refCount: number;
  readonly landedRef: string | null;
}

export interface CatalogModel {
  readonly harness: string;
  readonly model: string;
  readonly displayName: string;
  readonly efforts: readonly string[];
  readonly supportsMcp: boolean;
  readonly supportsResume: boolean;
  readonly supportsLiveSteer: boolean;
  readonly recommendedRoles: readonly MemberRole[];
  readonly sessionProfile?: string;
  readonly mode?: "ask" | "auto" | "full";
  readonly vendor?: string;
  readonly options?: Readonly<Record<string, unknown>>;
  readonly budgets?: readonly MissionBudget[];
}

export interface PresetView {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly defaultGoal?: Goal;
  readonly workspaceMode: WorkspaceMode;
  readonly requireIndependentReview: boolean;
  readonly maxLiveMembers: number;
  readonly maxDepth: number;
  readonly coordinatorModel?: ModelSpec;
  readonly allowedModels?: readonly string[];
  readonly buildProfileId?: string | null;
  readonly budget?: MissionBudget;
}

export interface PreflightResult {
  readonly resolved: {
    readonly rootId: string;
    readonly rev: number;
    readonly label: string;
    readonly base: string;
    readonly dirtyCount: number;
  };
  readonly grants: readonly string[];
  readonly models: readonly CatalogModel[];
  readonly buildProfile?: {
    readonly id: string;
    readonly freeBytes?: number;
    readonly ready: boolean;
  } | null;
  readonly risks: readonly string[];
  readonly blocking: readonly string[];
}

export type LaunchResult =
  | {
      readonly mission: string;
      readonly run: string;
      readonly rev: number;
      readonly open_board: string;
    }
  | {
      readonly state: "creating";
      readonly mission: string;
      readonly rev: number;
      readonly open_board: string;
    };

export interface MissionSnapshot extends MissionRow {
  readonly goal: Goal;
  readonly phase: {
    readonly index: number;
    readonly total: number;
    readonly title: string;
  };
  readonly boardSeq: number;
  readonly journalSeq: number;
  readonly sectionRevs: {
    readonly overview: number;
    readonly roster: number;
    readonly board: number;
    readonly plan: number;
    readonly metrics: number;
    readonly reel: number;
    readonly decisions: number;
  };
  readonly metrics: MetricsSnapshot;
  readonly threadsPreview: readonly ThreadView[];
  readonly attentionPreview: readonly AttentionItem[];
  readonly channelsPreview: readonly ChannelView[];
  readonly decisionsPreview: readonly DecisionView[];
  readonly workspacesPreview: readonly WorkspaceView[];
  readonly nextBySection: Readonly<Record<string, string | null>>;
}

export interface SwarmStatusResult extends MissionRow {
  readonly run?: string | null;
  readonly boardSeq: number;
  readonly roster: Page<MemberView>;
}

export interface SwarmReadPostsResult extends Page<PostView> {
  readonly mission: string;
  readonly through: number;
  readonly head: number;
}

export interface SwarmThreadResult extends Page<ThreadView> {
  readonly nodes?: readonly NodeView[];
  readonly edges?: readonly EdgeView[];
}

export interface SwarmEvidenceItem extends EvidenceEntry {
  readonly node: string;
}

export interface ActivityEvent {
  readonly id: string;
  readonly kind: string;
  readonly member: string | null;
  readonly node: string | null;
  readonly summary: string;
  readonly ref?: string;
  readonly at: number;
}

export interface Ack {
  readonly mission: string;
  readonly command: string;
  readonly state: CommandState;
  readonly rev: number;
}

export interface PostResult {
  readonly mission: string;
  readonly rev: number;
  readonly seq: number;
  readonly recipientCount: number;
  readonly rootSeq?: number;
}

export interface ArtifactReadResult {
  readonly text: string;
  readonly nextOffset?: number;
  readonly digest: string;
}

export interface SwarmPlanGetResult {
  readonly mission: string;
  readonly planRev: number;
  readonly goal: Goal;
  readonly phases: readonly { readonly id: string; readonly title: string; readonly ordinal: number }[];
  readonly threads: readonly ThreadView[];
  readonly nodes: readonly NodeView[];
  readonly edges: readonly EdgeView[];
  readonly next?: string;
  readonly asOf: number;
  readonly rev: number;
}

export interface OpenRequestItem {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly kind: "single" | "multi" | "text" | "confirm";
  readonly options: readonly { readonly id: string; readonly label: string }[];
  readonly runId?: string;
  readonly createdAt?: number;
  readonly deadline?: number;
}

export type StudioTab = "overview" | "workers" | "board" | "reel" | "decisions" | "history";

export const SWARM_LIST_TOPICS = ["swarm.missions"] as const;

export const SWARM_MISSION_TOPICS = [
  "swarm.missions",
  "swarm.decisions",
  "swarm.stalls",
] as const;
