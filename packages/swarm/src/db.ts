import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const swarmMissionsTable = sqliteTable(
  "swarm_missions",
  {
    id: text("id").primaryKey(),
    rootId: text("root_id").notNull(),
    rootLabel: text("root_label").notNull(),
    rootPin: text("root_pin").notNull(),
    profile: text("profile").notNull(),
    goal: text("goal").notNull(),
    policy: text("policy").notNull(),
    policyHash: text("policy_hash").notNull(),
    state: text("state").notNull(),
    run: text("run").unique(),
    epoch: integer("epoch").notNull(),
    rev: integer("rev").notNull(),
    planRev: integer("plan_rev").notNull(),
    boardSeq: integer("board_seq").notNull(),
    settledCommands: integer("settled_commands").notNull().default(0),
    replayBytes: integer("replay_bytes").notNull().default(0),
    created: integer("created").notNull(),
    updated: integer("updated").notNull(),
    nextTick: integer("next_tick"),
    lastActivityAt: integer("last_activity_at").notNull(),
    summaryRef: text("summary_ref"),
    summary: text("summary"),
    closingReason: text("closing_reason"),
  },
  (t) => [
    index("swarm_missions_list_idx").on(t.state, t.updated, t.id),
    index("swarm_missions_root_idx").on(t.rootId, t.updated),
  ],
);

export const swarmRunsTable = sqliteTable(
  "swarm_runs",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    epoch: integer("epoch").notNull(),
    run: text("run").notNull().unique(),
    prior: text("prior"),
    checkpoint: text("checkpoint"),
    state: text("state").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.epoch] })],
);

export const swarmMembersTable = sqliteTable(
  "swarm_members",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    id: text("id").notNull(),
    name: text("name").notNull(),
    role: text("role").notNull(),
    parent: text("parent"),
    groupId: text("group_id"),
    model: text("model").notNull(),
    gen: integer("gen").notNull(),
    state: text("state").notNull(),
    workspace: text("workspace").notNull(),
    policy: text("policy").notNull(),
    wait: text("wait"),
    reason: text("reason"),
    stoppedByUser: integer("stopped_by_user").notNull().default(0),
    wakeStreak: integer("wake_streak").notNull().default(0),
    wakeFingerprint: text("wake_fingerprint"),
    wakeTripped: integer("wake_tripped").notNull().default(0),
    lastPost: integer("last_post"),
    lastActive: integer("last_active").notNull(),
    rev: integer("rev").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.m, t.id] }),
    uniqueIndex("swarm_members_name_uq").on(t.m, t.name),
    index("swarm_members_state_idx").on(t.m, t.state),
  ],
);

export const swarmGenerationsTable = sqliteTable(
  "swarm_generations",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    member: text("member").notNull(),
    gen: integer("gen").notNull(),
    isCurrent: integer("is_current").notNull().default(1),
    startKey: text("start_key").notNull().unique(),
    ownsSession: integer("owns_session").notNull().default(1),
    session: text("session").unique(),
    mark: text("mark").unique(),
    model: text("model").notNull(),
    status: text("status").notNull(),
    handoffMode: text("handoff_mode"),
    bundleRef: text("bundle_ref"),
    previous: integer("previous"),
    launched: integer("launched"),
    ended: integer("ended"),
  },
  (t) => [
    primaryKey({ columns: [t.m, t.member, t.gen] }),
    uniqueIndex("swarm_generations_current_uq")
      .on(t.m, t.member)
      .where(sql`${t.isCurrent} = 1`),
  ],
);

export const swarmGroupsTable = sqliteTable(
  "swarm_groups",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    alias: text("alias").notNull(),
    creator: text("creator").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.alias] })],
);

export const swarmChannelsTable = sqliteTable(
  "swarm_channels",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    name: text("name").notNull(),
    state: text("state").notNull(),
    creator: text("creator").notNull(),
    rev: integer("rev").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.name] })],
);

export const swarmSubscriptionsTable = sqliteTable(
  "swarm_subscriptions",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    channel: text("channel").notNull(),
    member: text("member").notNull(),
    fromSeq: integer("from_seq").notNull(),
    toSeq: integer("to_seq"),
  },
  (t) => [
    primaryKey({ columns: [t.m, t.channel, t.member, t.fromSeq] }),
    uniqueIndex("swarm_subscriptions_open_uq")
      .on(t.m, t.channel, t.member)
      .where(sql`${t.toSeq} IS NULL`),
  ],
);

export const swarmPostsTable = sqliteTable(
  "swarm_posts",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    seq: integer("seq").notNull(),
    channel: text("channel").notNull(),
    author: text("author").notNull(),
    authorKind: text("author_kind").notNull(),
    gen: integer("gen"),
    kind: text("kind").notNull(),
    bodyRef: text("body_ref").notNull(),
    inlineBody: text("inline_body"),
    preview: text("preview").notNull(),
    refs: text("refs").notNull(),
    addresses: text("addresses").notNull(),
    created: integer("created").notNull(),
    op: text("op").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.m, t.seq] }),
    uniqueIndex("swarm_posts_author_op_uq").on(t.m, t.author, t.op),
    index("swarm_posts_channel_seq_idx").on(t.m, t.channel, t.seq),
  ],
);

export const swarmInboxTable = sqliteTable(
  "swarm_inbox",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    member: text("member").notNull(),
    seq: integer("seq").notNull(),
    reason: text("reason").notNull(),
    state: text("state").notNull(),
    op: text("op"),
    ackAt: integer("ack_at"),
  },
  (t) => [
    primaryKey({ columns: [t.m, t.member, t.seq] }),
    index("swarm_inbox_member_state_seq_idx").on(t.m, t.member, t.state, t.seq),
  ],
);

export const swarmCursorsTable = sqliteTable(
  "swarm_cursors",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    member: text("member").notNull(),
    filterHash: text("filter_hash").notNull(),
    throughSeq: integer("through_seq").notNull(),
    sparseRanges: text("sparse_ranges").notNull(),
    lastDelivered: integer("last_delivered").notNull(),
    rev: integer("rev").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.member, t.filterHash] })],
);

export const swarmWorkspacesTable = sqliteTable(
  "swarm_workspaces",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    id: text("id").notNull(),
    physicalKey: text("physical_key").notNull(),
    mode: text("mode").notNull(),
    rootPin: text("root_pin").notNull(),
    base: text("base").notNull(),
    treeId: text("tree_id"),
    pathRef: text("path_ref").notNull(),
    cacheId: text("cache_id"),
    holder: text("holder"),
    initialManifest: text("initial_manifest").notNull(),
    state: text("state").notNull(),
    landedRef: text("landed_ref"),
  },
  (t) => [primaryKey({ columns: [t.m, t.id] })],
);

export const swarmClaimsTable = sqliteTable(
  "swarm_claims",
  {
    resource: text("resource").notNull(),
    prefix: text("prefix").notNull(),
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    node: text("node").notNull(),
    member: text("member").notNull(),
    mode: text("mode").notNull(),
    fence: integer("fence").notNull(),
    acquired: integer("acquired").notNull(),
    released: integer("released"),
  },
  (t) => [
    primaryKey({ columns: [t.resource, t.prefix, t.m, t.node, t.fence] }),
    index("swarm_claims_active_idx").on(t.resource, t.released, t.prefix),
  ],
);

export const swarmPhasesTable = sqliteTable(
  "swarm_phases",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    id: text("id").notNull(),
    title: text("title").notNull(),
    ordinal: integer("ordinal").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.id] })],
);

export const swarmPlansTable = sqliteTable(
  "swarm_plans",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    rev: integer("rev").notNull(),
    baseRev: integer("base_rev").notNull(),
    patch: text("patch").notNull(),
    author: text("author").notNull(),
    reason: text("reason").notNull(),
    baseline: text("baseline").notNull(),
    at: integer("at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.rev] })],
);

export const swarmThreadsTable = sqliteTable(
  "swarm_threads",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    id: text("id").notNull(),
    phase: text("phase").notNull(),
    ordinal: integer("ordinal").notNull(),
    title: text("title").notNull(),
    goal: text("goal").notNull(),
    criteria: text("criteria").notNull(),
    rev: integer("rev").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.id] })],
);

export const swarmNodesTable = sqliteTable(
  "swarm_nodes",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    id: text("id").notNull(),
    thread: text("thread").notNull(),
    title: text("title").notNull(),
    kind: text("kind").notNull(),
    estimate: integer("estimate"),
    creditedRounds: integer("credited_rounds").notNull().default(0),
    state: text("state").notNull(),
    required: integer("required").notNull(),
    owner: text("owner"),
    reviewer: text("reviewer"),
    paths: text("paths").notNull(),
    criteria: text("criteria").notNull(),
    waits: text("waits").notNull(),
    evidence: text("evidence").notNull(),
    digest: text("digest"),
    rev: integer("rev").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.id] })],
);

export const swarmEdgesTable = sqliteTable(
  "swarm_edges",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    pred: text("pred").notNull(),
    succ: text("succ").notNull(),
    kind: text("kind").notNull(),
    introduced: integer("introduced").notNull(),
    removed: integer("removed"),
  },
  (t) => [
    primaryKey({ columns: [t.m, t.pred, t.succ, t.introduced] }),
    index("swarm_edges_pred_idx").on(t.m, t.pred, t.succ),
    index("swarm_edges_succ_idx").on(t.m, t.succ, t.pred),
  ],
);

export const swarmAssignmentsTable = sqliteTable(
  "swarm_assignments",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    node: text("node").notNull(),
    attempt: integer("attempt").notNull(),
    member: text("member").notNull(),
    gen: integer("gen").notNull(),
    op: text("op").notNull().unique(),
    state: text("state").notNull(),
    started: integer("started"),
    ended: integer("ended"),
    resultRef: text("result_ref"),
  },
  (t) => [
    primaryKey({ columns: [t.m, t.node, t.attempt] }),
    uniqueIndex("swarm_assignments_live_node_uq")
      .on(t.m, t.node)
      .where(sql`${t.state} IN ('queued', 'running')`),
    uniqueIndex("swarm_assignments_live_member_uq")
      .on(t.m, t.member)
      .where(sql`${t.state} IN ('queued', 'running')`),
  ],
);

export const swarmSegmentsTable = sqliteTable(
  "swarm_segments",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    id: text("id").notNull(),
    node: text("node").notNull(),
    op: text("op").notNull(),
    attempt: integer("attempt").notNull(),
    member: text("member").notNull(),
    gen: integer("gen").notNull(),
    predecessors: text("predecessors").notNull(),
    started: integer("started").notNull(),
    ended: integer("ended"),
    rounds: integer("rounds").notNull(),
    calls: integer("calls").notNull(),
    turns: integer("turns").notNull(),
    coverage: text("coverage").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.m, t.id] }),
    index("swarm_segments_node_started_idx").on(t.m, t.node, t.started),
  ],
);

export const swarmFactsTable = sqliteTable(
  "swarm_facts",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    op: text("op").notNull(),
    attempt: integer("attempt").notNull(),
    kind: text("kind").notNull(),
    sourceKey: text("source_key").notNull(),
    segment: text("segment").notNull(),
    payload: text("payload").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.op, t.attempt, t.kind, t.sourceKey] })],
);

export const swarmMetricsTable = sqliteTable(
  "swarm_metrics",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    planRev: integer("plan_rev").notNull(),
    throughSeq: integer("through_seq").notNull(),
    unit: text("unit").notNull(),
    snapshot: text("snapshot").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.planRev, t.throughSeq] })],
);

export const swarmIncidentsTable = sqliteTable(
  "swarm_incidents",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    key: text("key").notNull(),
    kind: text("kind").notNull(),
    evidence: text("evidence").notNull(),
    opened: integer("opened").notNull(),
    lastAlert: integer("last_alert"),
    count: integer("count").notNull(),
    pinged: integer("pinged").notNull(),
    resolved: integer("resolved"),
  },
  (t) => [primaryKey({ columns: [t.m, t.key] })],
);

export const swarmDecisionsTable = sqliteTable(
  "swarm_decisions",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    id: text("id").notNull(),
    request: text("request").unique(),
    node: text("node"),
    question: text("question").notNull(),
    questionRef: text("question_ref").notNull(),
    options: text("options").notNull(),
    state: text("state").notNull(),
    answerRef: text("answer_ref"),
    answerJson: text("answer_json"),
    deadline: integer("deadline"),
    created: integer("created").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.id] })],
);

export const swarmReverseRequestsTable = sqliteTable(
  "swarm_reverse_requests",
  {
    request: text("request").primaryKey(),
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    member: text("member").notNull(),
    session: text("session"),
    reverseId: text("reverse_id"),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    state: text("state").notNull(),
    alertSeq: integer("alert_seq"),
    created: integer("created").notNull(),
    resolved: integer("resolved"),
    resolution: text("resolution"),
  },
  (t) => [index("swarm_reverse_requests_mission_state_idx").on(t.m, t.state)],
);

export const swarmCapturesTable = sqliteTable(
  "swarm_captures",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    id: text("id").notNull(),
    seq: integer("seq").notNull(),
    node: text("node"),
    member: text("member").notNull(),
    artifact: text("artifact").notNull(),
    thumb: text("thumb"),
    digest: text("digest").notNull(),
    mime: text("mime").notNull(),
    bytes: integer("bytes").notNull(),
    caption: text("caption").notNull(),
    at: integer("at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.m, t.id] }),
    index("swarm_captures_seq_idx").on(t.m, t.seq),
  ],
);

export const swarmCommandsTable = sqliteTable(
  "swarm_commands",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    id: text("id").notNull(),
    actor: text("actor").notNull(),
    key: text("key").notNull(),
    digest: text("digest").notNull(),
    kind: text("kind").notNull(),
    payloadRef: text("payload_ref").notNull(),
    payloadJson: text("payload_json").notNull(),
    member: text("member"),
    gen: integer("gen"),
    expectedRev: integer("expected_rev"),
    state: text("state").notNull(),
    epoch: integer("epoch").notNull(),
    fence: integer("fence").notNull(),
    claimBatch: text("claim_batch"),
    due: integer("due").notNull(),
    resultRef: text("result_ref"),
    resultJson: text("result_json"),
    reason: text("reason"),
  },
  (t) => [
    primaryKey({ columns: [t.m, t.id] }),
    uniqueIndex("swarm_commands_actor_key_uq").on(t.m, t.actor, t.key),
    index("swarm_commands_state_due_idx").on(t.m, t.state, t.due),
  ],
);

export const swarmProjectionTable = sqliteTable("swarm_projection", {
  source: text("source").primaryKey(),
  journalSeq: integer("journal_seq").notNull(),
});

export const swarmExternalGrantsTable = sqliteTable(
  "swarm_external_grants",
  {
    principal: text("principal").notNull(),
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    verb: text("verb").notNull(),
    channel: text("channel").notNull(),
    expires: integer("expires"),
    rev: integer("rev").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.principal, t.m, t.verb, t.channel] }),
    index("swarm_external_grants_lookup_idx").on(t.principal, t.m, t.verb),
  ],
);

export const swarmLaunchKeysTable = sqliteTable(
  "swarm_launch_keys",
  {
    principal: text("principal").notNull(),
    key: text("key").notNull(),
    digest: text("digest").notNull(),
    authority: text("authority").notNull().default("legacy"),
    shutdown: text("shutdown", { mode: "json" }).$type<{
      outcome: "failed" | "cancelled"; reason: string; pausedRun?: string;
    }>(),
    m: text("m").notNull().unique(),
    state: text("state").notNull(),
  },
  (t) => [primaryKey({ columns: [t.principal, t.key] })],
);

export const swarmConversationTable = sqliteTable(
  "swarm_conversation",
  {
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    seq: integer("seq").notNull(),
    parentSeq: integer("parent_seq"),
    rootSeq: integer("root_seq").notNull(),
    audience: text("audience").notNull(),
  },
  (t) => [primaryKey({ columns: [t.m, t.seq] })],
);

export const swarmArtifactsTable = sqliteTable("swarm_artifacts", {
  ref: text("ref").primaryKey(),
  m: text("m"),
  owner: text("owner").notNull(),
  rootId: text("root_id").notNull(),
  storeKey: text("store_key").notNull(),
  digest: text("digest").notNull(),
  bytes: integer("bytes").notNull(),
  mime: text("mime").notNull(),
  purpose: text("purpose").notNull(),
  pins: integer("pins").notNull().default(1),
  created: integer("created").notNull(),
  expires: integer("expires"),
});

export const swarmJobsTable = sqliteTable("swarm_jobs", {
  command: text("command").primaryKey(),
  m: text("m")
    .notNull()
    .references(() => swarmMissionsTable.id),
  kind: text("kind").notNull(),
  fence: integer("fence").notNull(),
  providerRef: text("provider_ref"),
  state: text("state").notNull(),
  receiptRef: text("receipt_ref"),
});

export const swarmOutboxTable = sqliteTable(
  "swarm_outbox",
  {
    id: text("id").primaryKey(),
    m: text("m")
      .notNull()
      .references(() => swarmMissionsTable.id),
    rev: integer("rev").notNull(),
    type: text("type").notNull(),
    payload: text("payload").notNull(),
    sentAt: integer("sent_at"),
  },
  (t) => [index("swarm_outbox_pending_idx").on(t.sentAt, t.id)],
);
