/**
 * Additive SQLite migrations for `@niwa-labs/niwa-continuity` (Specification Section 7).
 *
 * Strictly creates only `continuity_*` tables, indexes, and FTS5 virtual tables without
 * altering any other plugin's tables or database mode.
 */

import type { PluginMigration } from "@niwa-labs/niwa/plugin";

export const CONTINUITY_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_continuity_tables",
    sql: `
CREATE TABLE IF NOT EXISTS continuity_config(
  scope TEXT PRIMARY KEY,
  rev INTEGER NOT NULL,
  config_json TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS continuity_memory_bindings(
  scope TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  project TEXT,
  rev INTEGER NOT NULL,
  grant_ref TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS continuity_offsets(
  scope TEXT NOT NULL,
  consumer TEXT NOT NULL,
  cursor_json TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(scope, consumer)
);

CREATE TABLE IF NOT EXISTS continuity_sources(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  installation TEXT NOT NULL,
  native_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  origin TEXT NOT NULL,
  kind TEXT NOT NULL,
  protected INTEGER NOT NULL,
  human_touched INTEGER NOT NULL,
  class_rev INTEGER NOT NULL,
  message_rev INTEGER NOT NULL DEFAULT 1,
  reasons_json TEXT NOT NULL,
  harness TEXT NOT NULL,
  provider TEXT,
  parent_id TEXT,
  run_id TEXT,
  agent_id TEXT,
  last_meaningful INTEGER NOT NULL,
  last_request INTEGER,
  cache_anchor INTEGER,
  clock_quality TEXT NOT NULL,
  generation INTEGER NOT NULL,
  head INTEGER NOT NULL,
  covered INTEGER NOT NULL DEFAULT 0,
  prefix_hash TEXT,
  access_rev TEXT NOT NULL,
  state TEXT NOT NULL,
  UNIQUE(scope, installation, native_id, incarnation),
  CHECK(covered >= 0 AND covered <= head)
);

CREATE TABLE IF NOT EXISTS continuity_source_details(
  source_id TEXT PRIMARY KEY REFERENCES continuity_sources(id),
  label TEXT NOT NULL,
  cwd TEXT,
  open_session TEXT,
  message_target TEXT,
  can_message INTEGER NOT NULL DEFAULT 0,
  lifetime TEXT,
  terminal INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS continuity_source_aliases(
  scope TEXT NOT NULL,
  alias TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES continuity_sources(id),
  PRIMARY KEY(scope, alias)
);

CREATE TABLE IF NOT EXISTS continuity_distill_jobs(
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES continuity_sources(id),
  generation INTEGER NOT NULL,
  cause TEXT NOT NULL,
  state TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  expires_at INTEGER,
  path TEXT,
  lo INTEGER NOT NULL,
  hi INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  fence INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  capsule_id TEXT,
  config_rev INTEGER NOT NULL,
  cost_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS continuity_job_live
  ON continuity_distill_jobs(source_id, generation)
  WHERE state IN ('scheduled','leased','reading','verifying');
CREATE INDEX IF NOT EXISTS continuity_job_due
  ON continuity_distill_jobs(state, due_at);

CREATE TABLE IF NOT EXISTS continuity_budgets(
  scope TEXT NOT NULL,
  day TEXT NOT NULL,
  bucket TEXT NOT NULL,
  reserved INTEGER NOT NULL,
  spent INTEGER NOT NULL,
  PRIMARY KEY(scope, day, bucket)
);

CREATE TABLE IF NOT EXISTS continuity_evidence(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  source_id TEXT REFERENCES continuity_sources(id),
  ref_kind TEXT NOT NULL,
  record_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  occurred INTEGER NOT NULL,
  start_byte INTEGER NOT NULL,
  end_byte INTEGER NOT NULL,
  digest TEXT NOT NULL,
  root_id TEXT NOT NULL,
  status TEXT NOT NULL,
  CHECK(start_byte >= 0 AND end_byte > start_byte)
);
CREATE INDEX IF NOT EXISTS continuity_evidence_ref
  ON continuity_evidence(scope, record_id, source_id);

CREATE TABLE IF NOT EXISTS continuity_capsules(
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES continuity_sources(id),
  lo INTEGER NOT NULL,
  hi INTEGER NOT NULL,
  digest TEXT NOT NULL,
  extractor TEXT NOT NULL,
  path TEXT NOT NULL,
  quality TEXT NOT NULL,
  previous_id TEXT REFERENCES continuity_capsules(id),
  replaces_id TEXT REFERENCES continuity_capsules(id),
  handoff_json TEXT NOT NULL,
  classification_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE(source_id, lo, hi, digest, extractor),
  CHECK(lo >= 0 AND hi > lo)
);
CREATE INDEX IF NOT EXISTS continuity_capsules_seq
  ON continuity_capsules(seq, id);

CREATE TABLE IF NOT EXISTS continuity_points(
  id TEXT PRIMARY KEY,
  capsule_id TEXT REFERENCES continuity_capsules(id),
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  actor TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  fact_json TEXT,
  status TEXT NOT NULL,
  seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS continuity_evidence_links(
  evidence_id TEXT NOT NULL REFERENCES continuity_evidence(id),
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  polarity TEXT NOT NULL,
  PRIMARY KEY(evidence_id, target_kind, target_id, polarity)
);
CREATE INDEX IF NOT EXISTS continuity_links_target
  ON continuity_evidence_links(target_kind, target_id);

CREATE TABLE IF NOT EXISTS continuity_workstreams(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  state TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  rev INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS continuity_ws_recent
  ON continuity_workstreams(scope, state, changed_at DESC, id);

CREATE TABLE IF NOT EXISTS continuity_workstream_links(
  stream_id TEXT NOT NULL REFERENCES continuity_workstreams(id),
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  disposition TEXT NOT NULL,
  basis_json TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(stream_id, kind, ref)
);
CREATE INDEX IF NOT EXISTS continuity_ws_reverse
  ON continuity_workstream_links(kind, ref, disposition);

CREATE TABLE IF NOT EXISTS continuity_return_triggers(
  id TEXT PRIMARY KEY,
  stream_id TEXT NOT NULL REFERENCES continuity_workstreams(id),
  intent TEXT NOT NULL,
  condition_json TEXT NOT NULL,
  state TEXT NOT NULL,
  rev INTEGER NOT NULL,
  origin_key TEXT NOT NULL,
  eval_json TEXT NOT NULL,
  watermark INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE(stream_id, origin_key)
);

CREATE TABLE IF NOT EXISTS continuity_trigger_keys(
  scope TEXT NOT NULL,
  lookup_key TEXT NOT NULL,
  trigger_id TEXT NOT NULL REFERENCES continuity_return_triggers(id),
  PRIMARY KEY(scope, lookup_key, trigger_id)
);

CREATE TABLE IF NOT EXISTS continuity_signal_refs(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  stream_id TEXT NOT NULL REFERENCES continuity_workstreams(id),
  detector TEXT NOT NULL,
  subject TEXT NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  snooze_until INTEGER,
  view_json TEXT NOT NULL,
  rev INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  changed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS continuity_signal_due
  ON continuity_signal_refs(scope, state, snooze_until);

CREATE TABLE IF NOT EXISTS continuity_dream_runs(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  state TEXT NOT NULL,
  from_seq INTEGER NOT NULL,
  through_seq INTEGER NOT NULL,
  memory_seq INTEGER NOT NULL,
  binding_rev INTEGER,
  schedule_key TEXT,
  rev INTEGER NOT NULL,
  checkpoint_json TEXT NOT NULL,
  digest TEXT,
  reason TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(scope, schedule_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS continuity_dream_active
  ON continuity_dream_runs(scope)
  WHERE state IN ('queued','light','rem','deep','applying');

CREATE TABLE IF NOT EXISTS continuity_dream_candidates(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES continuity_dream_runs(id),
  semantic_hash TEXT NOT NULL,
  roots_hash TEXT NOT NULL,
  body_json TEXT NOT NULL,
  features_json TEXT NOT NULL,
  score INTEGER NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  UNIQUE(run_id, semantic_hash, roots_hash)
);
CREATE INDEX IF NOT EXISTS continuity_candidate_history
  ON continuity_dream_candidates(semantic_hash, roots_hash, state);

CREATE TABLE IF NOT EXISTS continuity_dream_ops(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES continuity_dream_runs(id),
  candidate_id TEXT NOT NULL REFERENCES continuity_dream_candidates(id),
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  patch_json TEXT NOT NULL,
  base_json TEXT NOT NULL,
  checks_json TEXT NOT NULL,
  depends_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  decision_id TEXT,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS continuity_ops_by_run
  ON continuity_dream_ops(run_id, state, id);

CREATE TABLE IF NOT EXISTS continuity_dream_decisions(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES continuity_dream_runs(id),
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  verb TEXT NOT NULL,
  selection_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  reason TEXT,
  at_ms INTEGER NOT NULL,
  receipt_json TEXT
);

CREATE TABLE IF NOT EXISTS continuity_fact_versions(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  fact_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  note_id TEXT NOT NULL,
  note_rev INTEGER NOT NULL,
  op_id TEXT NOT NULL,
  valid_from INTEGER,
  valid_to INTEGER,
  tx_from INTEGER NOT NULL,
  tx_to INTEGER,
  supersedes TEXT,
  CHECK(valid_to IS NULL OR valid_from IS NULL OR valid_to > valid_from),
  CHECK(tx_to IS NULL OR tx_to > tx_from),
  UNIQUE(op_id, fact_key, valid_from, tx_from)
);
CREATE INDEX IF NOT EXISTS continuity_fact_asof
  ON continuity_fact_versions(scope, fact_key, tx_from, tx_to, valid_from, valid_to);

CREATE TABLE IF NOT EXISTS continuity_requests(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  principal TEXT NOT NULL,
  action TEXT NOT NULL,
  idem TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(scope, principal, action, idem)
);

CREATE TABLE IF NOT EXISTS continuity_outbox(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  available_at INTEGER NOT NULL,
  lease_until INTEGER,
  fence INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS continuity_outbox_due
  ON continuity_outbox(state, available_at);

CREATE TABLE IF NOT EXISTS continuity_changes(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  seq INTEGER NOT NULL,
  stream_id TEXT,
  at_ms INTEGER NOT NULL,
  text TEXT NOT NULL,
  refs_json TEXT NOT NULL,
  kind TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS continuity_changes_seq_idx
  ON continuity_changes(scope, seq, id);

CREATE TABLE IF NOT EXISTS continuity_erased_notes(
  scope TEXT NOT NULL,
  note_id TEXT NOT NULL,
  semantic_hash TEXT,
  erased_at INTEGER NOT NULL,
  PRIMARY KEY(scope, note_id)
);
`,
    up: ({ sqlite }) => {
      sqlite.exec(`
CREATE VIRTUAL TABLE IF NOT EXISTS continuity_points_fts USING fts5(
  scope UNINDEXED,
  point_id UNINDEXED,
  body,
  tokenize = 'unicode61'
);
INSERT INTO continuity_points_fts(continuity_points_fts, rank) VALUES('secure-delete', 1);
`);
    },
  },
  {
    version: 2,
    name: "add_source_running_and_handoff_watermarks",
    sql: `
ALTER TABLE continuity_source_details ADD COLUMN running INTEGER NOT NULL DEFAULT 0;
ALTER TABLE continuity_source_details ADD COLUMN last_handoff_at INTEGER;
ALTER TABLE continuity_source_details ADD COLUMN handoff_head INTEGER;
`,
  },
  {
    version: 3,
    name: "index_source_parent_and_active_identity",
    sql: `
CREATE INDEX IF NOT EXISTS continuity_sources_parent
  ON continuity_sources(scope, parent_id);
CREATE INDEX IF NOT EXISTS continuity_sources_identity_active
  ON continuity_sources(scope, installation, native_id, state);
`,
  },
  {
    version: 4,
    name: "add_durable_self_session_identities",
    sql: `
CREATE TABLE IF NOT EXISTS continuity_self_sessions(
  identity TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
`,
  },
];
