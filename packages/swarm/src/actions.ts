import { z } from "zod";
import { AnswerSchema, actionRef } from "@niwa-labs/niwa/core";
import { WorktreeCleanupPolicy } from "@niwa-labs/niwa/git/records";
import {
  AckSchema,
  ActivityEventSchema,
  AgyPlanJsonSchema,
  AttentionItemSchema,
  CaptureViewSchema,
  CatalogModelSchema,
  ChannelNameSchema,
  ChannelViewSchema,
  CommandStateSchema,
  DecisionOptionSchema,
  DecisionViewSchema,
  EdgeViewSchema,
  EvidenceEntrySchema,
  ExternalWaitEventSchema,
  ExternalWaitOpenRequestSchema,
  GoalInputSchema,
  GoalSchema,
  IdempotencyKeySchema,
  MAX_WAIT_TIMEOUT_MS,
  MemberNameSchema,
  MemberStateSchema,
  MemberViewSchema,
  MetricsSnapshotSchema,
  MissionIdSchema,
  MissionBudgetSchema,
  MissionKindSchema,
  MissionRowSchema,
  MissionStateSchema,
  ModelSpecSchema,
  NodeStateSchema,
  NodeViewSchema,
  PlanPatchOpSchema,
  PostKindSchema,
  PostViewSchema,
  PresetViewSchema,
  RootPinSchema,
  ThreadViewSchema,
  WorkspaceModeSchema,
  WorkspaceViewSchema,
  pageSchema,
} from "./contracts.ts";

const LimitSchema = z.number().int().min(1).max(100);
const CursorSchema = z.string().min(1).max(2048);

export const swarmPresets = actionRef("swarm.presets", {
  description: "List available authorized Swarm presets for a registered root checkout.",
  input: z.strictObject({
    rootPin: RootPinSchema.optional(),
    profile: z.string().min(1).max(128).optional(),
  }),
  output: z.strictObject({
    items: z.array(PresetViewSchema),
  }),
});

export const swarmPreflight = actionRef("swarm.preflight", {
  description: "Verify root pin, grants, approved models, build profile, and risks before launching a Swarm.",
  input: z.strictObject({
    rootPin: RootPinSchema,
    profile: z.string().min(1).max(128).optional(),
    autoStartCoordinator: z.boolean().optional(),
    /** Check whether dev/start may launch this exact project. Does not grant access. */
    devStartRoot: z.string().min(1).optional(),
    /** Trusted host-only binding to an admitted dev/start workflow run. */
    devStartRun: z.string().min(1).max(128).optional(),
    budget: MissionBudgetSchema.optional(),
  }),
  output: z.strictObject({
    resolved: z.strictObject({
      rootId: z.string().min(1).max(128),
      rev: z.number().int().positive(),
      label: z.string().min(1).max(160),
      base: z.string().min(1).max(128),
      dirtyCount: z.number().int().nonnegative(),
    }),
    grants: z.array(z.string()),
    models: z.array(CatalogModelSchema),
    buildProfile: z
      .strictObject({
        id: z.string().min(1).max(128),
        freeBytes: z.number().int().nonnegative().optional(),
        ready: z.boolean(),
      })
      .nullable()
      .optional(),
    risks: z.array(z.string()),
    blocking: z.array(z.string()),
  }),
});

export const swarmLaunch = actionRef("swarm.launch", {
  description: "Idempotently launch a new independent Swarm mission pinned to a verified Git root and preset.",
  input: z
    .strictObject({
      rootPin: RootPinSchema,
      profile: z.string().min(1).max(128),
      autoStartCoordinator: z.boolean().optional(),
      coordinator: z.literal("current").optional(),
      goal: GoalInputSchema.optional(),
      goalRef: z.string().min(1).max(256).optional(),
      policyRev: z.number().int().positive().optional(),
      budget: MissionBudgetSchema.optional(),
      missionKind: MissionKindSchema.optional(),
      cleanup: WorktreeCleanupPolicy.optional(),
      /** Trusted host-only binding to an admitted dev/start workflow run. */
      devStartRun: z.string().min(1).max(128).optional(),
      key: IdempotencyKeySchema,
    })
    .refine((v) => !(v.autoStartCoordinator && v.coordinator), {
      message: "Choose an autonomous coordinator or the current session, not both",
    })
    .refine((v) => !(v.goal !== undefined && v.goalRef !== undefined), {
      message: "Specify goal or goalRef, not both",
    }),
  output: z.union([
    z.strictObject({
      mission: MissionIdSchema,
      run: z.string().min(1).max(128),
      rev: z.number().int().nonnegative(),
      open_board: z.string().min(1).max(512),
    }),
    z.strictObject({
      state: z.enum(["creating", "manual"]),
      mission: MissionIdSchema,
      rev: z.number().int().nonnegative(),
      open_board: z.string().min(1).max(512),
    }),
  ]),
});

export const swarmList = actionRef("swarm.list", {
  description: "List Swarm missions visible to the caller, ordered by updated descending then mission id.",
  input: z.strictObject({
    states: z.array(MissionStateSchema).max(10).optional(),
    projectId: z.string().min(1).max(128).optional(),
    cursor: CursorSchema.optional(),
    limit: LimitSchema.optional(),
  }),
  output: pageSchema(MissionRowSchema),
});

export const swarmSnapshot = actionRef("swarm.snapshot", {
  description: "Fetch a bounded overview snapshot for a Swarm mission with section revisions and journal watermark.",
  input: z.strictObject({
    mission: MissionIdSchema,
    detail: z.enum(["compact", "full"]).optional(),
  }),
  output: MissionRowSchema.extend({
    goal: GoalSchema,
    phase: z.strictObject({
      index: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      title: z.string(),
    }),
    boardSeq: z.number().int().nonnegative(),
    journalSeq: z.number().int().nonnegative(),
    sectionRevs: z.strictObject({
      overview: z.number().int().nonnegative(),
      roster: z.number().int().nonnegative(),
      board: z.number().int().nonnegative(),
      plan: z.number().int().nonnegative(),
      metrics: z.number().int().nonnegative(),
      reel: z.number().int().nonnegative(),
      decisions: z.number().int().nonnegative(),
    }),
    metrics: MetricsSnapshotSchema,
    threadsPreview: z.array(ThreadViewSchema),
    attentionPreview: z.array(AttentionItemSchema),
    channelsPreview: z.array(ChannelViewSchema),
    decisionsPreview: z.array(DecisionViewSchema),
    workspacesPreview: z.array(WorkspaceViewSchema),
    nextBySection: z.record(z.string(), z.string().nullable()),
    pointers: z.record(z.string(), z.string()).optional(),
  }),
});

export const swarmChanges = actionRef("swarm.changes", {
  description: "Read incremental revision and journal delta entries for a Swarm mission after a watermark.",
  input: z.strictObject({
    mission: MissionIdSchema,
    afterRev: z.number().int().nonnegative().optional(),
    afterJournalSeq: z.number().int().nonnegative().optional(),
    limit: LimitSchema.optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    journalSeq: z.number().int().nonnegative(),
    refreshRequired: z.boolean(),
    items: z.array(
      z.strictObject({
        rev: z.number().int().nonnegative(),
        journalSeq: z.number().int().nonnegative(),
        type: z.string(),
        sections: z.array(z.string()),
        entityIds: z.array(z.string()),
        at: z.number().int().nonnegative(),
      }),
    ),
  }),
});

export const swarmCommandGet = actionRef("swarm.command.get", {
  description: "Inspect the durable state and outcome of a queued Swarm control command.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    command: z.string().min(1).max(128),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    command: z.string().min(1).max(128),
    kind: z.string().min(1).max(64),
    state: CommandStateSchema,
    result: z.unknown().optional(),
    resultRef: z.string().min(1).max(256).nullable().optional(),
    reason: z.string().max(500).nullable().optional(),
    fence: z.number().int().nonnegative(),
    rev: z.number().int().nonnegative(),
  }),
});

export const swarmPause = actionRef("swarm.pause", {
  description: "Pause a running Swarm mission, freezing new dispatch (draining in-flight turns unless interrupt=true).",
  input: z.strictObject({
    mission: MissionIdSchema,
    key: IdempotencyKeySchema,
    expectedRev: z.number().int().nonnegative(),
    reason: z.string().min(1).max(500),
    interrupt: z.boolean().optional(),
  }),
  output: AckSchema,
});

export const swarmResume = actionRef("swarm.resume", {
  description: "Resume a paused or failed Swarm mission, or explicitly resume one stopped/blocked member as owner, preserving board, plan, roster, and retained worktrees.",
  input: z.strictObject({
    mission: MissionIdSchema,
    key: IdempotencyKeySchema,
    expectedRev: z.number().int().nonnegative(),
    reason: z.string().min(1).max(500),
    coordinatorModel: ModelSpecSchema.optional(),
    member: MemberNameSchema.optional(),
  }),
  output: AckSchema.extend({
    run: z.string().min(1).max(128).optional(),
    epoch: z.number().int().positive().optional(),
    reactivatedWorkspaces: z.array(z.string()).optional(),
  }),
});

export const swarmCancel = actionRef("swarm.cancel", {
  description: "Cancel a Swarm mission lineage and trigger idempotent reconciliation and cleanup of owned work.",
  input: z.strictObject({
    mission: MissionIdSchema,
    key: IdempotencyKeySchema,
    expectedRev: z.number().int().nonnegative(),
    reason: z.string().min(1).max(500),
    cleanup: WorktreeCleanupPolicy.optional(),
  }),
  output: AckSchema.extend({
    removedWorktrees: z.array(z.string()).optional(),
  }),
});

export const swarmCleanup = actionRef("swarm.cleanup", {
  description: "Retry idempotent cleanup of retained sessions, claims, or clean workspaces on a closing Swarm.",
  input: z.strictObject({
    mission: MissionIdSchema,
    key: IdempotencyKeySchema,
    expectedRev: z.number().int().nonnegative(),
    reason: z.string().min(1).max(500),
    cleanup: WorktreeCleanupPolicy.optional(),
  }),
  output: AckSchema.extend({
    removedWorktrees: z.array(z.string()).optional(),
  }),
});

export const swarmTitle = actionRef("swarm.title", {
  description: "Update the short goal title and optional one-line intent of a Swarm mission.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema.optional(),
    title: z.string().min(1).max(160),
    line: z.string().max(240).optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    goal: GoalSchema,
  }),
});

export const swarmModels = actionRef("swarm.models", {
  description: "List approved catalog models and capabilities available to a Swarm mission (no subscription pool data).",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    all: z.boolean().optional(),
  }),
  output: z.strictObject({
    items: z.array(CatalogModelSchema),
    budget: MissionBudgetSchema.optional(),
    maxLiveMembers: z.number().int().positive().optional(),
  }),
});

export const swarmStatus = actionRef("swarm.status", {
  description: "Inspect a Swarm mission's state, open_board link, board head, and member roster.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    member: z.string().min(1).max(64).optional(),
    /** Trusted host-only binding to an admitted dev/start workflow run. */
    devStartRun: z.string().min(1).max(128).optional(),
    cursor: CursorSchema.optional(),
    limit: LimitSchema.optional(),
  }),
  output: MissionRowSchema.extend({
    run: z.string().min(1).max(128).nullable().optional(),
    summary: z.string().min(1).max(4000).optional(),
    summaryRef: z.string().min(1).max(256).optional(),
    boardSeq: z.number().int().nonnegative(),
    roster: pageSchema(MemberViewSchema),
    pointers: z.record(z.string(), z.string()).optional(),
  }),
});

export const swarmAdd = actionRef("swarm.add", {
  description: "Add a named worker, numbered group (n), or sharded workers (tasks[]) to a Swarm mission.",
  input: z
    .strictObject({
      mission: MissionIdSchema.optional(),
      key: IdempotencyKeySchema,
      expectedRev: z.number().int().nonnegative().optional(),
      name: MemberNameSchema,
      brief: z.string().min(1).max(8192),
      model: ModelSpecSchema.optional(),
      role: z.enum(["worker", "verifier", "monitor", "narrator"]).optional(),
      workspace: WorkspaceModeSchema.optional(),
      cohort: z.string().min(1).max(64).optional(),
      fork: z.string().min(1).max(64).optional(),
      channels: z.array(ChannelNameSchema).max(16).optional(),
      ownedPaths: z.array(z.string().min(1).max(512)).max(64).optional(),
      n: z.number().int().min(1).max(16).optional(),
      tasks: z.array(z.string().min(1).max(4096)).min(1).max(16).optional(),
    })
    .refine((v) => !(v.n !== undefined && v.tasks !== undefined), {
      message: "n and tasks are mutually exclusive",
    }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    members: z.array(MemberViewSchema),
    briefSeqs: z.array(z.number().int().positive()),
    commands: z.array(z.string()),
  }),
});

export const swarmModel = actionRef("swarm.model", {
  description: "Request an explicit settled-boundary model or harness replacement for a Swarm member.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema,
    expectedRev: z.number().int().nonnegative().optional(),
    member: z.string().min(1).max(64),
    expectedGen: z.number().int().positive(),
    to: ModelSpecSchema,
    allowLossy: z.boolean().optional(),
  }),
  output: AckSchema.extend({
    endTurn: z.boolean().optional(),
  }),
});

export const swarmKill = actionRef("swarm.kill", {
  description: "Permanently retire a Swarm member generation, reparenting surviving helpers and protecting unlanded trees.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema,
    expectedRev: z.number().int().nonnegative().optional(),
    member: z.string().min(1).max(64),
    expectedGen: z.number().int().positive(),
    reason: z.string().min(1).max(500),
    cascade: z.boolean().optional(),
  }),
  output: AckSchema,
});

export const swarmChannel = actionRef("swarm.channel", {
  description: "Create, list, subscribe, unsubscribe, or archive mission-scoped board channels.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema.optional(),
    op: z.enum(["create", "list", "subscribe", "unsubscribe", "archive"]),
    name: ChannelNameSchema.optional(),
    member: z.string().min(1).max(64).optional(),
    cursor: CursorSchema.optional(),
    limit: LimitSchema.optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    channel: ChannelViewSchema.optional(),
    items: z.array(ChannelViewSchema).optional(),
    next: z.string().min(1).max(2048).optional(),
    asOf: z.number().int().nonnegative().optional(),
  }),
});

export const swarmPost = actionRef("swarm.post", {
  description: "Post a message to a mission-scoped board channel with @name/@prefix/@#channel/@all mention resolution.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema,
    channel: ChannelNameSchema.optional(),
    body: z.string().min(1).max(65536),
    kind: PostKindSchema.optional(),
    refs: z.array(z.number().int().positive()).max(64).optional(),
    replyTo: z.number().int().positive().optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    seq: z.number().int().positive(),
    recipientCount: z.number().int().nonnegative(),
    recipients: z
      .array(
        z.strictObject({
          name: MemberNameSchema,
          state: MemberStateSchema,
          lastActiveAgeMs: z.number().int().nonnegative(),
        }),
      )
      .max(16)
      .optional(),
    rootSeq: z.number().int().positive().optional(),
  }),
});

export const swarmRead = actionRef("swarm.read", {
  description: "Read mission board posts oldest-first with filter-scoped cursors, sparse #seq lookup, or roster status.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    since: z.number().int().nonnegative().optional(),
    limit: LimitSchema.optional(),
    seqs: z.array(z.number().int().positive()).max(100).optional(),
    channel: z.union([z.literal("*"), ChannelNameSchema]).optional(),
    cursor: CursorSchema.optional(),
    status: z.boolean().optional(),
  }),
  output: z.union([
    pageSchema(PostViewSchema).extend({
      mission: MissionIdSchema,
      through: z.number().int().nonnegative(),
      head: z.number().int().nonnegative(),
    }),
    z.strictObject({
      mission: MissionIdSchema,
      rev: z.number().int().nonnegative(),
      asOf: z.number().int().nonnegative(),
      roster: z.array(MemberViewSchema),
    }),
  ]),
});

export const MemberWaitInputSchema = z.strictObject({
  since: z.number().int().nonnegative(),
  mentions_only: z.boolean().optional(),
  waitingOn: z.array(z.string().min(1).max(128)).max(32).optional(),
});
export type MemberWaitInput = z.infer<typeof MemberWaitInputSchema>;

export const ExternalWaitInputSchema = z.strictObject({
  mission: MissionIdSchema,
  since: z.number().int().nonnegative(),
  channel: z.union([z.literal("*"), ChannelNameSchema]).optional(),
  timeoutMs: z.number().int().min(0).max(MAX_WAIT_TIMEOUT_MS).optional(),
  limit: LimitSchema.optional(),
  includeEvents: z.boolean().optional(),
  ignoreAttention: z.boolean().optional(),
});
export type ExternalWaitInput = z.infer<typeof ExternalWaitInputSchema>;

export const MemberWaitOutputSchema = z.union([
  z.strictObject({
    parked: z.literal(true),
    endTurn: z.literal(true),
    since: z.number().int().nonnegative(),
    rev: z.number().int().nonnegative(),
  }),
  z.strictObject({
    parked: z.literal(false),
    items: z.array(PostViewSchema),
    through: z.number().int().nonnegative(),
    head: z.number().int().nonnegative(),
    rev: z.number().int().nonnegative(),
  }),
]);
export type MemberWaitOutput = z.infer<typeof MemberWaitOutputSchema>;

export const ExternalWaitOutputSchema = z.strictObject({
  mission: MissionIdSchema,
  state: z.enum(["messages", "timeout", "closed", "attention", "event"]),
  items: z.array(PostViewSchema),
  through: z.number().int().nonnegative(),
  head: z.number().int().nonnegative(),
  more: z.boolean(),
  openRequests: z.array(ExternalWaitOpenRequestSchema).optional(),
  events: z.array(ExternalWaitEventSchema).optional(),
});
export type ExternalWaitOutput = z.infer<typeof ExternalWaitOutputSchema>;

export const swarmWait = actionRef("swarm.wait", {
  description:
    "Dual wait contract. Bound Swarm members pass {since, mentions_only?, waitingOn?} to receive unread messages or park end-turn ({parked:true,endTurn:true}). External/owner callers pass {mission, since, channel?, timeoutMs?, limit?, includeEvents?, ignoreAttention?} for a cancellable wait (up to 1h outside MCP) that wakes immediately on board posts, open member requests, worker stalls, unexpected session exits, or mission closure.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    since: z.number().int().nonnegative(),
    mentions_only: z.boolean().optional(),
    waitingOn: z.array(z.string().min(1).max(128)).max(32).optional(),
    channel: z.union([z.literal("*"), ChannelNameSchema]).optional(),
    timeoutMs: z.number().int().min(0).max(MAX_WAIT_TIMEOUT_MS).optional(),
    limit: LimitSchema.optional(),
    includeEvents: z.boolean().optional(),
    ignoreAttention: z.boolean().optional(),
  }),
  output: z.union([MemberWaitOutputSchema, ExternalWaitOutputSchema]),
});

export const swarmPlanGet = actionRef("swarm.plan.get", {
  description: "Read the versioned work graph (phases, threads, nodes, edges, and AGY-compatible plan.json) for a Swarm.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    rev: z.number().int().nonnegative().optional(),
    thread: z.string().min(1).max(128).optional(),
    cursor: CursorSchema.optional(),
    limit: LimitSchema.optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    planRev: z.number().int().nonnegative(),
    goal: GoalSchema,
    phases: z.array(z.strictObject({ id: z.string(), title: z.string(), ordinal: z.number().int().nonnegative() })),
    threads: z.array(ThreadViewSchema),
    nodes: z.array(NodeViewSchema),
    edges: z.array(EdgeViewSchema),
    agyPlanJson: AgyPlanJsonSchema,
    next: z.string().min(1).max(2048).optional(),
    asOf: z.number().int().nonnegative(),
    rev: z.number().int().nonnegative(),
  }),
});

export const swarmPlanPatch = actionRef("swarm.plan.patch", {
  description: "Atomically apply a versioned patch to a Swarm mission's work graph with cycle and gate validation.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema,
    baseRev: z.number().int().nonnegative(),
    ops: z.array(PlanPatchOpSchema).min(1).max(64),
    reason: z.string().min(1).max(500),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    planRev: z.number().int().nonnegative(),
    changes: z.array(z.string()),
  }),
});

export const swarmWorkReport = actionRef("swarm.work.report", {
  description: "Report progress, submission, review adjudication, or blocking state on a Swarm work node.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema,
    node: z.string().min(1).max(128),
    state: NodeStateSchema,
    refs: z.array(z.string().min(1).max(256)).max(32).optional(),
    digest: z.string().min(1).max(128).optional(),
    waitingOn: z.array(z.string().min(1).max(128)).max(32).optional(),
    note: z.string().max(1000).optional(),
    reviewer: z.string().min(1).max(64).optional(),
    creditedRounds: z.number().int().nonnegative().optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    planRev: z.number().int().nonnegative(),
    node: NodeViewSchema,
  }),
});

export const swarmBuild = actionRef("swarm.build", {
  description: "Queue a serialized 3A controlled build/test template against a pinned source digest and build profile.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema,
    node: z.string().min(1).max(128),
    template: z.string().min(1).max(128),
    sourceDigest: z.string().min(1).max(128),
  }),
  output: AckSchema,
});

export const swarmDecision = actionRef("swarm.decision", {
  description: "Open a human decision request linked to a Swarm mission or blocked node.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema,
    node: z.string().min(1).max(128).optional(),
    question: z.string().min(1).max(2000),
    choices: z.array(DecisionOptionSchema).min(1).max(12),
    refs: z.array(z.string().min(1).max(256)).max(32).optional(),
    deadline: z.number().int().positive().optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    id: z.string().min(1).max(128),
    command: z.string().min(1).max(128),
    request: z.string().min(1).max(128).nullable().optional(),
  }),
});

export const swarmReverseAnswer = actionRef("swarm.reverse.answer", {
  description:
    "Least-privilege coordinator/owner answer for one worker session.reverse request belonging to an active non-coordinator member of the same mission.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    requestId: z.string().min(1).max(128),
    answer: AnswerSchema,
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    requestId: z.string().min(1).max(128),
    accepted: z.boolean(),
    reason: z.enum(["cancelled", "expired"]).optional(),
  }),
});

export const swarmEdit = actionRef("swarm.edit", {
  description: "Apply a 3A restricted file edit verified by active ownership claim fence and expected file digest.",
  input: z
    .strictObject({
      mission: MissionIdSchema.optional(),
      key: IdempotencyKeySchema,
      node: z.string().min(1).max(128),
      path: z.string().min(1).max(512),
      fence: z.number().int().nonnegative(),
      expectedDigest: z.string().min(1).max(128),
      patchRef: z.string().min(1).max(256).optional(),
      content: z.string().max(512 * 1024).optional(),
    })
    .refine((v) => v.patchRef !== undefined || v.content !== undefined, {
      message: "Specify patchRef or content",
    }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    digest: z.string().min(1).max(128),
    evidenceRef: z.string().min(1).max(256),
  }),
});

export const swarmCapture = actionRef("swarm.capture", {
  description: "Ingest an authorized image artifact into the Swarm Screenshot Reel with digest verification.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema,
    node: z.string().min(1).max(128).optional(),
    artifact: z.string().min(1).max(256),
    caption: z.string().min(1).max(500),
    post: z.boolean().optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    id: z.string().min(1).max(128),
    seq: z.number().int().nonnegative(),
    capture: CaptureViewSchema,
  }),
});

export const swarmFinish = actionRef("swarm.finish", {
  description: "Verify all required work gates, independent reviews, and evidence, then finish the Swarm mission.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    key: IdempotencyKeySchema,
    expectedRev: z.number().int().nonnegative().optional(),
    summaryRef: z.string().min(1).max(256),
    summary: z.string().trim().min(1).max(4000).optional(),
    evidence: z.array(z.string().min(1).max(256)).min(1).max(128),
    planRev: z.number().int().nonnegative(),
    cleanup: WorktreeCleanupPolicy.optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    status: z.enum(["draining", "completed", "blocked"]),
    command: z.string().min(1).max(128).optional(),
    missingGates: z.array(z.string()).optional(),
    removedWorktrees: z.array(z.string()).optional(),
  }),
});

export const swarmSteer = actionRef("swarm.steer", {
  description: "Owner-only direct steer of a specific Swarm member generation (queued next turn or confirmed live insert).",
  input: z.strictObject({
    mission: MissionIdSchema,
    key: IdempotencyKeySchema,
    expectedRev: z.number().int().nonnegative(),
    member: z.string().min(1).max(64),
    gen: z.number().int().positive(),
    body: z.string().min(1).max(8192),
    delivery: z.enum(["queued", "live"]).optional(),
  }),
  output: AckSchema,
});

export const swarmInterrupt = actionRef("swarm.interrupt", {
  description: "Owner-only interrupt of a Swarm member generation's active turn.",
  input: z.strictObject({
    mission: MissionIdSchema,
    key: IdempotencyKeySchema,
    expectedRev: z.number().int().nonnegative(),
    member: z.string().min(1).max(64),
    gen: z.number().int().positive(),
    reason: z.string().min(1).max(500),
  }),
  output: AckSchema,
});

export const swarmLand = actionRef("swarm.land", {
  description: "Owner-only explicit landing of a verified, reviewed Swarm workspace against an approved base and digest.",
  input: z.strictObject({
    mission: MissionIdSchema,
    key: IdempotencyKeySchema,
    expectedRev: z.number().int().nonnegative(),
    workspace: z.string().min(1).max(128),
    base: z.string().min(1).max(128),
    digest: z.string().min(1).max(128),
    approval: z.string().min(1).max(256),
    targetRef: z.string().min(1).max(128).optional(),
  }),
  output: AckSchema,
});

export const swarmThread = actionRef("swarm.thread", {
  description: "Read outcome threads and optionally detailed nodes/edges for a specific thread.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    thread: z.string().min(1).max(128).optional(),
    cursor: CursorSchema.optional(),
    limit: LimitSchema.optional(),
  }),
  output: pageSchema(ThreadViewSchema).extend({
    nodes: z.array(NodeViewSchema).optional(),
    edges: z.array(EdgeViewSchema).optional(),
  }),
});

export const swarmActivity = actionRef("swarm.activity", {
  description: "Read bounded activity events for a Swarm mission, member, or node.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    member: z.string().min(1).max(64).optional(),
    node: z.string().min(1).max(128).optional(),
    after: z.number().int().nonnegative().optional(),
    cursor: CursorSchema.optional(),
    limit: LimitSchema.optional(),
  }),
  output: pageSchema(ActivityEventSchema),
});

export const swarmReel = actionRef("swarm.reel", {
  description: "Read the verified Screenshot Reel timeline for a Swarm mission.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    node: z.string().min(1).max(128).optional(),
    thread: z.string().min(1).max(128).optional(),
    cursor: CursorSchema.optional(),
    limit: LimitSchema.optional(),
  }),
  output: pageSchema(CaptureViewSchema),
});

export const swarmEvidence = actionRef("swarm.evidence", {
  description: "Read verified evidence receipts attached to nodes in a Swarm mission.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    node: z.string().min(1).max(128).optional(),
    ref: z.string().min(1).max(256).optional(),
    cursor: CursorSchema.optional(),
    limit: LimitSchema.optional(),
  }),
  output: pageSchema(EvidenceEntrySchema.extend({ node: z.string().min(1).max(128) })),
});

export const swarmMetrics = actionRef("swarm.metrics", {
  description: "Compute or read the exact Kimi-style critical path metrics snapshot for a Swarm mission.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    planRev: z.number().int().nonnegative().optional(),
  }),
  output: MetricsSnapshotSchema,
});

export const swarmArtifactImport = actionRef("swarm.artifact.import", {
  description: "Owner-only verified import of an app-uploaded file into durable scoped Swarm artifact storage.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    rootPin: RootPinSchema,
    appFileId: z.string().min(1).max(256),
    digest: z.string().min(1).max(128),
    bytes: z.number().int().nonnegative().max(25 * 1024 * 1024),
    mime: z.string().min(1).max(128),
    purpose: z.enum(["goal", "post", "patch", "evidence", "capture", "summary", "handoff"]),
    key: IdempotencyKeySchema,
  }),
  output: z.strictObject({
    ref: z.string().min(1).max(256),
    digest: z.string().min(1).max(128),
    bytes: z.number().int().nonnegative(),
  }),
});

export const swarmArtifactRead = actionRef("swarm.artifact.read", {
  description: "Read a bounded UTF-8 text chunk (max 24 KiB) from an authorized Swarm artifact ref.",
  input: z.strictObject({
    mission: MissionIdSchema.optional(),
    ref: z.string().min(1).max(256),
    offset: z.number().int().nonnegative().optional(),
    maxBytes: z.number().int().min(1).max(24 * 1024).optional(),
  }),
  output: z.strictObject({
    text: z.string(),
    nextOffset: z.number().int().nonnegative().optional(),
    digest: z.string().min(1).max(128),
  }),
});

// Internal supervisor-only actions
export const SupervisorCommandSchema = z.strictObject({
  id: z.string().min(1).max(128),
  kind: z.string().min(1).max(64),
  member: z.string().min(1).max(64).nullable(),
  gen: z.number().int().positive().nullable(),
  fence: z.number().int().nonnegative(),
  payload: z.record(z.string(), z.unknown()),
  operationKey: z.string().min(1).max(256),
});
export type SupervisorCommand = z.infer<typeof SupervisorCommandSchema>;

export const swarmBind = actionRef("swarm.bind", {
  description: "Internal supervisor binding action establishing active run and epoch ownership for a mission.",
  input: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
    run: z.string().min(1).max(128).optional(),
    rootPin: RootPinSchema.optional(),
    policyHash: z.string().min(1).max(128).optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
    rev: z.number().int().nonnegative(),
    bound: z.literal(true),
    state: MissionStateSchema,
  }),
});

export const swarmBindSession = actionRef("swarm.bind-session", {
  internal: true,
  description: "Bind an idle supervisor-created session to the claimed current generation before its first turn.",
  input: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
    id: z.string().min(1).max(128),
    fence: z.number().int().positive(),
    session: z.string().min(1).max(128),
    treeId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
  }),
  output: z.strictObject({ bound: z.literal(true) }),
});

export const swarmProvisionSession = actionRef("swarm.provision-session", {
  internal: true,
  description: "Fenced idempotent native session.fork attempt during claimed provision, with sanitized warm-bundle fallback.",
  input: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
    id: z.string().min(1).max(128),
    fence: z.number().int().positive(),
    treeId: z.string().min(1).max(256).optional(),
    cwd: z.string().min(1).max(4096).optional(),
  }),
  output: z.strictObject({
    mode: z.enum(["native", "replayed"]),
    session: z.string().min(1).max(128).nullable(),
    mark: z.string().min(1).max(128).optional(),
    ref: z.string().min(1).max(256).optional(),
    bundleRef: z.string().min(1).max(256).nullable(),
    fallbackReason: z.string().max(120).optional(),
  }),
});

export const swarmLandExec = actionRef("swarm.land-exec", {
  internal: true,
  description: "Fenced idempotent execution and crash recovery of a durable pending Swarm land intent.",
  input: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
    id: z.string().min(1).max(128),
    fence: z.number().int().positive(),
  }),
  output: z.strictObject({
    landed: z.literal(true),
    workspace: z.string().min(1).max(128),
    base: z.string().min(1).max(128),
    mode: z.enum(["ff-only", "3-way"]),
    applied: z.boolean(),
    recovered: z.boolean(),
    fromSha: z.string().min(1).max(128),
    toSha: z.string().min(1).max(128),
    files: z.array(z.string()),
    baseDeltaFiles: z.array(z.string()),
    patchId: z.string().min(1).max(128).nullable(),
    waivedRebase: z.boolean(),
    landedRef: z.string().min(1).max(128),
  }),
});

export const swarmDrain = actionRef("swarm.drain", {
  description: "Internal supervisor command drain folding due ticks and claiming bounded commands.",
  input: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
    limit: z.number().int().min(1).max(64).optional(),
    batch: z.string().min(1).max(128).optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
    rev: z.number().int().nonnegative(),
    journalSeq: z.number().int().nonnegative(),
    commands: z.array(SupervisorCommandSchema),
    terminal: z.boolean(),
    summaryRef: z.string().min(1).max(256).nullable().optional(),
    rotate: z.boolean(),
    more: z.boolean(),
    missionKind: MissionKindSchema.optional(),
    asOf: z.number().int().nonnegative().optional(),
    nextDue: z.number().int().nonnegative().nullable().optional(),
    requests: z.array(z.string()),
  }),
});

export const swarmAck = actionRef("swarm.ack", {
  description: "Internal supervisor acknowledgement of a claimed command execution with fence verification.",
  input: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
    id: z.string().min(1).max(128),
    fence: z.number().int().nonnegative(),
    status: z.enum(["acknowledged", "failed", "uncertain", "cancelled"]).optional(),
    outcomeRef: z.string().min(1).max(256).optional(),
    result: z.record(z.string(), z.unknown()).optional(),
    error: z.string().max(1000).optional(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    state: CommandStateSchema,
  }),
});

export const swarmCheckpoint = actionRef("swarm.checkpoint", {
  description: "Internal supervisor checkpoint freezing claims before continueAsNew epoch rotation.",
  input: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
    rootPin: RootPinSchema,
    profileId: z.string().min(1).max(128),
    policyHash: z.string().min(1).max(128),
    checkpointRef: z.string().min(1).max(256),
  }),
});

export const swarmTick = actionRef("swarm.tick", {
  description: "Internal deterministic monitor tick checking all 4 stall classes without LLM calls.",
  input: z.strictObject({
    mission: MissionIdSchema,
    epoch: z.number().int().positive(),
    due: z.number().int().nonnegative(),
  }),
  output: z.strictObject({
    mission: MissionIdSchema,
    rev: z.number().int().nonnegative(),
    incidentsOpened: z.number().int().nonnegative(),
    incidentsEscalated: z.number().int().nonnegative(),
    dormant: z.boolean(),
    nextDue: z.number().int().nonnegative().nullable().optional(),
  }),
});

export const SWARM_ACTION_REFS = [
  swarmPresets,
  swarmPreflight,
  swarmLaunch,
  swarmList,
  swarmSnapshot,
  swarmChanges,
  swarmCommandGet,
  swarmPause,
  swarmResume,
  swarmCancel,
  swarmCleanup,
  swarmTitle,
  swarmModels,
  swarmStatus,
  swarmAdd,
  swarmModel,
  swarmKill,
  swarmChannel,
  swarmPost,
  swarmRead,
  swarmWait,
  swarmPlanGet,
  swarmPlanPatch,
  swarmWorkReport,
  swarmBuild,
  swarmDecision,
  swarmReverseAnswer,
  swarmEdit,
  swarmCapture,
  swarmFinish,
  swarmSteer,
  swarmInterrupt,
  swarmLand,
  swarmThread,
  swarmActivity,
  swarmReel,
  swarmEvidence,
  swarmMetrics,
  swarmArtifactImport,
  swarmArtifactRead,
  swarmBind,
  swarmBindSession,
  swarmProvisionSession,
  swarmLandExec,
  swarmDrain,
  swarmAck,
  swarmCheckpoint,
  swarmTick,
] as const;
