/**
 * Drizzle ORM schema mirroring Specification Section 7 (`continuity_*` tables).
 */

import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const continuityConfigTable = sqliteTable("continuity_config", {
  scope: text("scope").primaryKey(),
  rev: integer("rev").notNull(),
  configJson: text("config_json").notNull(),
  changedAt: integer("changed_at").notNull(),
});

export const continuityMemoryBindingsTable = sqliteTable("continuity_memory_bindings", {
  scope: text("scope").primaryKey(),
  memoryId: text("memory_id").notNull(),
  project: text("project"),
  rev: integer("rev").notNull(),
  grantRef: text("grant_ref").notNull(),
  changedAt: integer("changed_at").notNull(),
});

export const continuityOffsetsTable = sqliteTable(
  "continuity_offsets",
  {
    scope: text("scope").notNull(),
    consumer: text("consumer").notNull(),
    cursorJson: text("cursor_json").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.consumer] })],
);

export const continuitySourcesTable = sqliteTable(
  "continuity_sources",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    installation: text("installation").notNull(),
    nativeId: text("native_id").notNull(),
    incarnation: text("incarnation").notNull(),
    origin: text("origin").notNull(),
    kind: text("kind").notNull(),
    protected: integer("protected").notNull(),
    humanTouched: integer("human_touched").notNull(),
    classRev: integer("class_rev").notNull(),
    messageRev: integer("message_rev").notNull().default(1),
    reasonsJson: text("reasons_json").notNull(),
    harness: text("harness").notNull(),
    provider: text("provider"),
    parentId: text("parent_id"),
    runId: text("run_id"),
    agentId: text("agent_id"),
    lastMeaningful: integer("last_meaningful").notNull(),
    lastRequest: integer("last_request"),
    cacheAnchor: integer("cache_anchor"),
    clockQuality: text("clock_quality").notNull(),
    generation: integer("generation").notNull(),
    head: integer("head").notNull(),
    covered: integer("covered").notNull().default(0),
    prefixHash: text("prefix_hash"),
    accessRev: text("access_rev").notNull(),
    state: text("state").notNull(),
  },
  (table) => [
    uniqueIndex("continuity_sources_identity_uq").on(table.scope, table.installation, table.nativeId, table.incarnation),
    index("continuity_sources_parent").on(table.scope, table.parentId),
    index("continuity_sources_identity_active").on(table.scope, table.installation, table.nativeId, table.state),
    check("continuity_sources_covered_chk", sql`${table.covered} >= 0 AND ${table.covered} <= ${table.head}`),
  ],
);

export const continuitySourceDetailsTable = sqliteTable("continuity_source_details", {
  sourceId: text("source_id")
    .primaryKey()
    .references(() => continuitySourcesTable.id),
  label: text("label").notNull(),
  cwd: text("cwd"),
  openSession: text("open_session"),
  messageTarget: text("message_target"),
  canMessage: integer("can_message").notNull().default(0),
  lifetime: text("lifetime"),
  terminal: integer("terminal").notNull().default(0),
  running: integer("running").notNull().default(0),
  lastHandoffAt: integer("last_handoff_at"),
  handoffHead: integer("handoff_head"),
  updatedAt: integer("updated_at").notNull(),
});

export const continuitySourceAliasesTable = sqliteTable(
  "continuity_source_aliases",
  {
    scope: text("scope").notNull(),
    alias: text("alias").notNull(),
    sourceId: text("source_id")
      .notNull()
      .references(() => continuitySourcesTable.id),
  },
  (table) => [primaryKey({ columns: [table.scope, table.alias] })],
);

export const continuityDistillJobsTable = sqliteTable(
  "continuity_distill_jobs",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id")
      .notNull()
      .references(() => continuitySourcesTable.id),
    generation: integer("generation").notNull(),
    cause: text("cause").notNull(),
    state: text("state").notNull(),
    dueAt: integer("due_at").notNull(),
    expiresAt: integer("expires_at"),
    path: text("path"),
    lo: integer("lo").notNull(),
    hi: integer("hi").notNull(),
    attempts: integer("attempts").notNull().default(0),
    leaseUntil: integer("lease_until"),
    fence: integer("fence").notNull().default(0),
    reason: text("reason"),
    capsuleId: text("capsule_id"),
    configRev: integer("config_rev").notNull(),
    costJson: text("cost_json"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("continuity_job_live")
      .on(table.sourceId, table.generation)
      .where(sql`${table.state} IN ('scheduled','leased','reading','verifying')`),
    index("continuity_job_due").on(table.state, table.dueAt),
  ],
);

export const continuityBudgetsTable = sqliteTable(
  "continuity_budgets",
  {
    scope: text("scope").notNull(),
    day: text("day").notNull(),
    bucket: text("bucket").notNull(),
    reserved: integer("reserved").notNull(),
    spent: integer("spent").notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.day, table.bucket] })],
);

export const continuityEvidenceTable = sqliteTable(
  "continuity_evidence",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    sourceId: text("source_id").references(() => continuitySourcesTable.id),
    refKind: text("ref_kind").notNull(),
    recordId: text("record_id").notNull(),
    actor: text("actor").notNull(),
    occurred: integer("occurred").notNull(),
    startByte: integer("start_byte").notNull(),
    endByte: integer("end_byte").notNull(),
    digest: text("digest").notNull(),
    rootId: text("root_id").notNull(),
    status: text("status").notNull(),
  },
  (table) => [
    index("continuity_evidence_ref").on(table.scope, table.recordId, table.sourceId),
    check("continuity_evidence_bytes_chk", sql`${table.startByte} >= 0 AND ${table.endByte} > ${table.startByte}`),
  ],
);

export const continuityCapsulesTable = sqliteTable(
  "continuity_capsules",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id")
      .notNull()
      .references(() => continuitySourcesTable.id),
    lo: integer("lo").notNull(),
    hi: integer("hi").notNull(),
    digest: text("digest").notNull(),
    extractor: text("extractor").notNull(),
    path: text("path").notNull(),
    quality: text("quality").notNull(),
    previousId: text("previous_id"),
    replacesId: text("replaces_id"),
    handoffJson: text("handoff_json").notNull(),
    classificationJson: text("classification_json").notNull(),
    createdAt: integer("created_at").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    uniqueIndex("continuity_capsules_uq").on(table.sourceId, table.lo, table.hi, table.digest, table.extractor),
    index("continuity_capsules_seq").on(table.seq, table.id),
    check("continuity_capsules_range_chk", sql`${table.lo} >= 0 AND ${table.hi} > ${table.lo}`),
  ],
);

export const continuityPointsTable = sqliteTable("continuity_points", {
  id: text("id").primaryKey(),
  capsuleId: text("capsule_id").references(() => continuityCapsulesTable.id),
  scope: text("scope").notNull(),
  kind: text("kind").notNull(),
  body: text("body").notNull(),
  actor: text("actor").notNull(),
  atMs: integer("at_ms").notNull(),
  factJson: text("fact_json"),
  status: text("status").notNull(),
  seq: integer("seq").notNull(),
});

export const continuityEvidenceLinksTable = sqliteTable(
  "continuity_evidence_links",
  {
    evidenceId: text("evidence_id")
      .notNull()
      .references(() => continuityEvidenceTable.id),
    targetKind: text("target_kind").notNull(),
    targetId: text("target_id").notNull(),
    polarity: text("polarity").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.evidenceId, table.targetKind, table.targetId, table.polarity] }),
    index("continuity_links_target").on(table.targetKind, table.targetId),
  ],
);

export const continuityWorkstreamsTable = sqliteTable(
  "continuity_workstreams",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    title: text("title").notNull(),
    goal: text("goal").notNull(),
    state: text("state").notNull(),
    summaryJson: text("summary_json").notNull(),
    rev: integer("rev").notNull(),
    changedAt: integer("changed_at").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [index("continuity_ws_recent").on(table.scope, table.state, table.changedAt, table.id)],
);

export const continuityWorkstreamLinksTable = sqliteTable(
  "continuity_workstream_links",
  {
    streamId: text("stream_id")
      .notNull()
      .references(() => continuityWorkstreamsTable.id),
    kind: text("kind").notNull(),
    ref: text("ref").notNull(),
    disposition: text("disposition").notNull(),
    basisJson: text("basis_json").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.streamId, table.kind, table.ref] }),
    index("continuity_ws_reverse").on(table.kind, table.ref, table.disposition),
  ],
);

export const continuityReturnTriggersTable = sqliteTable(
  "continuity_return_triggers",
  {
    id: text("id").primaryKey(),
    streamId: text("stream_id")
      .notNull()
      .references(() => continuityWorkstreamsTable.id),
    intent: text("intent").notNull(),
    conditionJson: text("condition_json").notNull(),
    state: text("state").notNull(),
    rev: integer("rev").notNull(),
    originKey: text("origin_key").notNull(),
    evalJson: text("eval_json").notNull(),
    watermark: integer("watermark").notNull(),
    epoch: integer("epoch").notNull(),
    expiresAt: integer("expires_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [uniqueIndex("continuity_triggers_origin_uq").on(table.streamId, table.originKey)],
);

export const continuityTriggerKeysTable = sqliteTable(
  "continuity_trigger_keys",
  {
    scope: text("scope").notNull(),
    lookupKey: text("lookup_key").notNull(),
    triggerId: text("trigger_id")
      .notNull()
      .references(() => continuityReturnTriggersTable.id),
  },
  (table) => [primaryKey({ columns: [table.scope, table.lookupKey, table.triggerId] })],
);

export const continuitySignalRefsTable = sqliteTable(
  "continuity_signal_refs",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    streamId: text("stream_id")
      .notNull()
      .references(() => continuityWorkstreamsTable.id),
    detector: text("detector").notNull(),
    subject: text("subject").notNull(),
    dedupKey: text("dedup_key").notNull().unique(),
    state: text("state").notNull(),
    snoozeUntil: integer("snooze_until"),
    viewJson: text("view_json").notNull(),
    rev: integer("rev").notNull(),
    seq: integer("seq").notNull(),
    changedAt: integer("changed_at").notNull(),
  },
  (table) => [index("continuity_signal_due").on(table.scope, table.state, table.snoozeUntil)],
);

export const continuityDreamRunsTable = sqliteTable(
  "continuity_dream_runs",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    state: text("state").notNull(),
    fromSeq: integer("from_seq").notNull(),
    throughSeq: integer("through_seq").notNull(),
    memorySeq: integer("memory_seq").notNull(),
    bindingRev: integer("binding_rev"),
    scheduleKey: text("schedule_key"),
    rev: integer("rev").notNull(),
    checkpointJson: text("checkpoint_json").notNull(),
    digest: text("digest"),
    reason: text("reason"),
    startedAt: integer("started_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("continuity_dream_schedule_uq").on(table.scope, table.scheduleKey),
    uniqueIndex("continuity_dream_active")
      .on(table.scope)
      .where(sql`${table.state} IN ('queued','light','rem','deep','applying')`),
  ],
);

export const continuityDreamCandidatesTable = sqliteTable(
  "continuity_dream_candidates",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => continuityDreamRunsTable.id),
    semanticHash: text("semantic_hash").notNull(),
    rootsHash: text("roots_hash").notNull(),
    bodyJson: text("body_json").notNull(),
    featuresJson: text("features_json").notNull(),
    score: integer("score").notNull(),
    state: text("state").notNull(),
    reason: text("reason"),
  },
  (table) => [
    uniqueIndex("continuity_dream_cand_uq").on(table.runId, table.semanticHash, table.rootsHash),
    index("continuity_candidate_history").on(table.semanticHash, table.rootsHash, table.state),
  ],
);

export const continuityDreamOpsTable = sqliteTable(
  "continuity_dream_ops",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => continuityDreamRunsTable.id),
    candidateId: text("candidate_id")
      .notNull()
      .references(() => continuityDreamCandidatesTable.id),
    kind: text("kind").notNull(),
    state: text("state").notNull(),
    patchJson: text("patch_json").notNull(),
    baseJson: text("base_json").notNull(),
    checksJson: text("checks_json").notNull(),
    dependsJson: text("depends_json").notNull(),
    digest: text("digest").notNull(),
    decisionId: text("decision_id"),
    reason: text("reason"),
  },
  (table) => [index("continuity_ops_by_run").on(table.runId, table.state, table.id)],
);

export const continuityDreamDecisionsTable = sqliteTable("continuity_dream_decisions", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => continuityDreamRunsTable.id),
  actor: text("actor").notNull(),
  requestId: text("request_id").notNull().unique(),
  verb: text("verb").notNull(),
  selectionJson: text("selection_json").notNull(),
  digest: text("digest").notNull(),
  reason: text("reason"),
  atMs: integer("at_ms").notNull(),
  receiptJson: text("receipt_json"),
});

export const continuityFactVersionsTable = sqliteTable(
  "continuity_fact_versions",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    factKey: text("fact_key").notNull(),
    valueJson: text("value_json").notNull(),
    noteId: text("note_id").notNull(),
    noteRev: integer("note_rev").notNull(),
    opId: text("op_id").notNull(),
    validFrom: integer("valid_from"),
    validTo: integer("valid_to"),
    txFrom: integer("tx_from").notNull(),
    txTo: integer("tx_to"),
    supersedes: text("supersedes"),
  },
  (table) => [
    uniqueIndex("continuity_fact_ver_uq").on(table.opId, table.factKey, table.validFrom, table.txFrom),
    index("continuity_fact_asof").on(table.scope, table.factKey, table.txFrom, table.txTo, table.validFrom, table.validTo),
    check("continuity_fact_valid_chk", sql`${table.validTo} IS NULL OR ${table.validFrom} IS NULL OR ${table.validTo} > ${table.validFrom}`),
    check("continuity_fact_tx_chk", sql`${table.txTo} IS NULL OR ${table.txTo} > ${table.txFrom}`),
  ],
);

export const continuityRequestsTable = sqliteTable(
  "continuity_requests",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    principal: text("principal").notNull(),
    action: text("action").notNull(),
    idem: text("idem").notNull(),
    bodyHash: text("body_hash").notNull(),
    state: text("state").notNull(),
    resultJson: text("result_json"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [uniqueIndex("continuity_requests_idem_uq").on(table.scope, table.principal, table.action, table.idem)],
);

export const continuityOutboxTable = sqliteTable(
  "continuity_outbox",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    kind: text("kind").notNull(),
    ref: text("ref").notNull(),
    payloadJson: text("payload_json").notNull(),
    state: text("state").notNull(),
    availableAt: integer("available_at").notNull(),
    leaseUntil: integer("lease_until"),
    fence: integer("fence").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
  },
  (table) => [index("continuity_outbox_due").on(table.state, table.availableAt)],
);

export const continuityChangesTable = sqliteTable(
  "continuity_changes",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    seq: integer("seq").notNull(),
    streamId: text("stream_id"),
    atMs: integer("at_ms").notNull(),
    text: text("text").notNull(),
    refsJson: text("refs_json").notNull(),
    kind: text("kind").notNull(),
  },
  (table) => [index("continuity_changes_seq_idx").on(table.scope, table.seq, table.id)],
);

export const continuityErasedNotesTable = sqliteTable(
  "continuity_erased_notes",
  {
    scope: text("scope").notNull(),
    noteId: text("note_id").notNull(),
    semanticHash: text("semantic_hash"),
    erasedAt: integer("erased_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.noteId] })],
);

/** Durable exact identities of Continuity's own observer sessions so restarts never ingest them. */
export const continuitySelfSessionsTable = sqliteTable("continuity_self_sessions", {
  identity: text("identity").primaryKey(),
  createdAt: integer("created_at").notNull(),
});
