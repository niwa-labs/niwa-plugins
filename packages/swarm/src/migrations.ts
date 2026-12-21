import type { PluginMigration } from "@niwa-labs/niwa/plugin";

export const SWARM_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_swarm_tables",
    sql: `
CREATE TABLE IF NOT EXISTS swarm_missions (
  id                TEXT PRIMARY KEY,
  root_id           TEXT NOT NULL,
  root_label        TEXT NOT NULL,
  root_pin          TEXT NOT NULL CHECK (json_valid(root_pin)),
  profile           TEXT NOT NULL,
  goal              TEXT NOT NULL CHECK (json_valid(goal)),
  policy            TEXT NOT NULL CHECK (json_valid(policy)),
  policy_hash       TEXT NOT NULL,
  state             TEXT NOT NULL,
  run               TEXT UNIQUE,
  epoch             INTEGER NOT NULL CHECK (epoch > 0),
  rev               INTEGER NOT NULL CHECK (rev >= 0),
  plan_rev          INTEGER NOT NULL CHECK (plan_rev >= 0),
  board_seq         INTEGER NOT NULL CHECK (board_seq >= 0),
  settled_commands  INTEGER NOT NULL DEFAULT 0 CHECK (settled_commands >= 0),
  replay_bytes      INTEGER NOT NULL DEFAULT 0 CHECK (replay_bytes >= 0),
  created           INTEGER NOT NULL,
  updated           INTEGER NOT NULL,
  next_tick         INTEGER,
  last_activity_at  INTEGER NOT NULL,
  summary_ref       TEXT,
  closing_reason    TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_missions_list_idx ON swarm_missions (state, updated, id);
CREATE INDEX IF NOT EXISTS swarm_missions_root_idx ON swarm_missions (root_id, updated);

CREATE TABLE IF NOT EXISTS swarm_runs (
  m          TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  epoch      INTEGER NOT NULL CHECK (epoch > 0),
  run        TEXT NOT NULL UNIQUE,
  prior      TEXT,
  checkpoint TEXT CHECK (checkpoint IS NULL OR json_valid(checkpoint)),
  state      TEXT NOT NULL,
  PRIMARY KEY (m, epoch)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_members (
  m           TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  id          TEXT NOT NULL,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL,
  parent      TEXT,
  group_id    TEXT,
  model       TEXT NOT NULL CHECK (json_valid(model)),
  gen         INTEGER NOT NULL CHECK (gen > 0),
  state       TEXT NOT NULL,
  workspace   TEXT NOT NULL,
  policy      TEXT NOT NULL CHECK (json_valid(policy)),
  wait        TEXT CHECK (wait IS NULL OR json_valid(wait)),
  reason      TEXT,
  last_post   INTEGER,
  last_active INTEGER NOT NULL,
  rev         INTEGER NOT NULL CHECK (rev >= 0),
  PRIMARY KEY (m, id),
  UNIQUE (m, name)
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_members_state_idx ON swarm_members (m, state);

CREATE TABLE IF NOT EXISTS swarm_generations (
  m            TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  member       TEXT NOT NULL,
  gen          INTEGER NOT NULL CHECK (gen > 0),
  is_current   INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
  start_key    TEXT NOT NULL UNIQUE,
  session      TEXT UNIQUE,
  mark         TEXT UNIQUE,
  model        TEXT NOT NULL CHECK (json_valid(model)),
  status       TEXT NOT NULL,
  handoff_mode TEXT,
  bundle_ref   TEXT,
  previous     INTEGER,
  launched     INTEGER,
  ended        INTEGER,
  PRIMARY KEY (m, member, gen),
  FOREIGN KEY (m, member) REFERENCES swarm_members(m, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS swarm_generations_current_uq
  ON swarm_generations (m, member)
  WHERE is_current = 1;

CREATE TABLE IF NOT EXISTS swarm_groups (
  m       TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  alias   TEXT NOT NULL,
  creator TEXT NOT NULL,
  PRIMARY KEY (m, alias)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_channels (
  m       TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  name    TEXT NOT NULL,
  state   TEXT NOT NULL,
  creator TEXT NOT NULL,
  rev     INTEGER NOT NULL CHECK (rev >= 0),
  PRIMARY KEY (m, name)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_subscriptions (
  m        TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  channel  TEXT NOT NULL,
  member   TEXT NOT NULL,
  from_seq INTEGER NOT NULL CHECK (from_seq >= 0),
  to_seq   INTEGER,
  PRIMARY KEY (m, channel, member, from_seq),
  FOREIGN KEY (m, channel) REFERENCES swarm_channels(m, name) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS swarm_subscriptions_open_uq
  ON swarm_subscriptions (m, channel, member)
  WHERE to_seq IS NULL;

CREATE TABLE IF NOT EXISTS swarm_posts (
  m           TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  seq         INTEGER NOT NULL CHECK (seq > 0),
  channel     TEXT NOT NULL,
  author      TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  gen         INTEGER,
  kind        TEXT NOT NULL,
  body_ref    TEXT NOT NULL,
  inline_body TEXT,
  preview     TEXT NOT NULL,
  refs        TEXT NOT NULL CHECK (json_valid(refs)),
  addresses   TEXT NOT NULL CHECK (json_valid(addresses)),
  created     INTEGER NOT NULL,
  op          TEXT NOT NULL,
  PRIMARY KEY (m, seq),
  UNIQUE (m, author, op),
  FOREIGN KEY (m, channel) REFERENCES swarm_channels(m, name) ON DELETE RESTRICT
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_posts_channel_seq_idx ON swarm_posts (m, channel, seq);

CREATE TABLE IF NOT EXISTS swarm_inbox (
  m      TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  member TEXT NOT NULL,
  seq    INTEGER NOT NULL CHECK (seq > 0),
  reason TEXT NOT NULL,
  state  TEXT NOT NULL,
  op     TEXT,
  ack_at INTEGER,
  PRIMARY KEY (m, member, seq),
  FOREIGN KEY (m, seq) REFERENCES swarm_posts(m, seq) ON DELETE RESTRICT
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_inbox_member_state_seq_idx ON swarm_inbox (m, member, state, seq);

CREATE TABLE IF NOT EXISTS swarm_cursors (
  m              TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  member         TEXT NOT NULL,
  filter_hash    TEXT NOT NULL,
  through_seq    INTEGER NOT NULL CHECK (through_seq >= 0),
  sparse_ranges  TEXT NOT NULL CHECK (json_valid(sparse_ranges)),
  last_delivered INTEGER NOT NULL CHECK (last_delivered >= 0),
  rev            INTEGER NOT NULL CHECK (rev >= 0),
  PRIMARY KEY (m, member, filter_hash)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_workspaces (
  m                TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  id               TEXT NOT NULL,
  physical_key     TEXT NOT NULL,
  mode             TEXT NOT NULL,
  root_pin         TEXT NOT NULL CHECK (json_valid(root_pin)),
  base             TEXT NOT NULL,
  tree_id          TEXT,
  path_ref         TEXT NOT NULL,
  cache_id         TEXT,
  holder           TEXT,
  initial_manifest TEXT NOT NULL CHECK (json_valid(initial_manifest)),
  state            TEXT NOT NULL,
  landed_ref       TEXT,
  PRIMARY KEY (m, id)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_claims (
  resource TEXT NOT NULL,
  prefix   TEXT NOT NULL,
  m        TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  node     TEXT NOT NULL,
  member   TEXT NOT NULL,
  mode     TEXT NOT NULL,
  fence    INTEGER NOT NULL CHECK (fence >= 0),
  acquired INTEGER NOT NULL,
  released INTEGER,
  PRIMARY KEY (resource, prefix, m, node, fence)
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_claims_active_idx ON swarm_claims (resource, released, prefix);

CREATE TABLE IF NOT EXISTS swarm_phases (
  m       TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  id      TEXT NOT NULL,
  title   TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  PRIMARY KEY (m, id)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_plans (
  m        TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  rev      INTEGER NOT NULL CHECK (rev >= 0),
  base_rev INTEGER NOT NULL CHECK (base_rev >= 0),
  patch    TEXT NOT NULL CHECK (json_valid(patch)),
  author   TEXT NOT NULL,
  reason   TEXT NOT NULL,
  baseline TEXT NOT NULL CHECK (json_valid(baseline)),
  at       INTEGER NOT NULL,
  PRIMARY KEY (m, rev)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_threads (
  m        TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  id       TEXT NOT NULL,
  phase    TEXT NOT NULL,
  ordinal  INTEGER NOT NULL CHECK (ordinal >= 0),
  title    TEXT NOT NULL,
  goal     TEXT NOT NULL,
  criteria TEXT NOT NULL CHECK (json_valid(criteria)),
  rev      INTEGER NOT NULL CHECK (rev >= 0),
  PRIMARY KEY (m, id)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_nodes (
  m               TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  id              TEXT NOT NULL,
  thread          TEXT NOT NULL,
  title           TEXT NOT NULL,
  kind            TEXT NOT NULL,
  estimate        INTEGER CHECK (estimate IS NULL OR estimate > 0),
  credited_rounds INTEGER NOT NULL DEFAULT 0 CHECK (credited_rounds >= 0),
  state           TEXT NOT NULL,
  required        INTEGER NOT NULL CHECK (required IN (0, 1)),
  owner           TEXT,
  reviewer        TEXT,
  paths           TEXT NOT NULL CHECK (json_valid(paths)),
  criteria        TEXT NOT NULL CHECK (json_valid(criteria)),
  waits           TEXT NOT NULL CHECK (json_valid(waits)),
  evidence        TEXT NOT NULL CHECK (json_valid(evidence)),
  digest          TEXT,
  rev             INTEGER NOT NULL CHECK (rev >= 0),
  PRIMARY KEY (m, id)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_edges (
  m          TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  pred       TEXT NOT NULL,
  succ       TEXT NOT NULL,
  kind       TEXT NOT NULL,
  introduced INTEGER NOT NULL CHECK (introduced >= 0),
  removed    INTEGER,
  PRIMARY KEY (m, pred, succ, introduced),
  FOREIGN KEY (m, pred) REFERENCES swarm_nodes(m, id) ON DELETE RESTRICT,
  FOREIGN KEY (m, succ) REFERENCES swarm_nodes(m, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_edges_pred_idx ON swarm_edges (m, pred, succ);
CREATE INDEX IF NOT EXISTS swarm_edges_succ_idx ON swarm_edges (m, succ, pred);

CREATE TABLE IF NOT EXISTS swarm_assignments (
  m          TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  node       TEXT NOT NULL,
  attempt    INTEGER NOT NULL CHECK (attempt > 0),
  member     TEXT NOT NULL,
  gen        INTEGER NOT NULL CHECK (gen > 0),
  op         TEXT NOT NULL UNIQUE,
  state      TEXT NOT NULL,
  started    INTEGER,
  ended      INTEGER,
  result_ref TEXT,
  PRIMARY KEY (m, node, attempt)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS swarm_assignments_live_node_uq
  ON swarm_assignments (m, node)
  WHERE state IN ('queued', 'running');

CREATE UNIQUE INDEX IF NOT EXISTS swarm_assignments_live_member_uq
  ON swarm_assignments (m, member)
  WHERE state IN ('queued', 'running');

CREATE TABLE IF NOT EXISTS swarm_segments (
  m            TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  id           TEXT NOT NULL,
  node         TEXT NOT NULL,
  op           TEXT NOT NULL,
  attempt      INTEGER NOT NULL CHECK (attempt > 0),
  member       TEXT NOT NULL,
  gen          INTEGER NOT NULL CHECK (gen > 0),
  predecessors TEXT NOT NULL CHECK (json_valid(predecessors)),
  started      INTEGER NOT NULL,
  ended        INTEGER,
  rounds       INTEGER NOT NULL CHECK (rounds >= 0),
  calls        INTEGER NOT NULL CHECK (calls >= 0),
  turns        INTEGER NOT NULL CHECK (turns >= 0),
  coverage     TEXT NOT NULL,
  PRIMARY KEY (m, id)
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_segments_node_started_idx ON swarm_segments (m, node, started);

CREATE TABLE IF NOT EXISTS swarm_facts (
  m          TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  op         TEXT NOT NULL,
  attempt    INTEGER NOT NULL CHECK (attempt > 0),
  kind       TEXT NOT NULL,
  source_key TEXT NOT NULL,
  segment    TEXT NOT NULL,
  payload    TEXT NOT NULL CHECK (json_valid(payload)),
  PRIMARY KEY (m, op, attempt, kind, source_key)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_metrics (
  m           TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  plan_rev    INTEGER NOT NULL CHECK (plan_rev >= 0),
  through_seq INTEGER NOT NULL CHECK (through_seq >= 0),
  unit        TEXT NOT NULL,
  snapshot    TEXT NOT NULL CHECK (json_valid(snapshot)),
  PRIMARY KEY (m, plan_rev, through_seq)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_incidents (
  m          TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  key        TEXT NOT NULL,
  kind       TEXT NOT NULL,
  evidence   TEXT NOT NULL CHECK (json_valid(evidence)),
  opened     INTEGER NOT NULL,
  last_alert INTEGER,
  count      INTEGER NOT NULL CHECK (count >= 0),
  pinged     INTEGER NOT NULL CHECK (pinged IN (0, 1)),
  resolved   INTEGER,
  PRIMARY KEY (m, key)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_decisions (
  m            TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  id           TEXT NOT NULL,
  request      TEXT UNIQUE,
  node         TEXT,
  question     TEXT NOT NULL,
  question_ref TEXT NOT NULL,
  options      TEXT NOT NULL CHECK (json_valid(options)),
  state        TEXT NOT NULL,
  answer_ref   TEXT,
  answer_json  TEXT CHECK (answer_json IS NULL OR json_valid(answer_json)),
  deadline     INTEGER,
  created      INTEGER NOT NULL,
  PRIMARY KEY (m, id)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_captures (
  m        TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  id       TEXT NOT NULL,
  seq      INTEGER NOT NULL CHECK (seq >= 0),
  node     TEXT,
  member   TEXT NOT NULL,
  artifact TEXT NOT NULL,
  thumb    TEXT,
  digest   TEXT NOT NULL,
  mime     TEXT NOT NULL,
  bytes    INTEGER NOT NULL CHECK (bytes >= 0),
  caption  TEXT NOT NULL,
  at       INTEGER NOT NULL,
  PRIMARY KEY (m, id)
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_captures_seq_idx ON swarm_captures (m, seq);

CREATE TABLE IF NOT EXISTS swarm_commands (
  m            TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  id           TEXT NOT NULL,
  actor        TEXT NOT NULL,
  key          TEXT NOT NULL,
  digest       TEXT NOT NULL,
  kind         TEXT NOT NULL,
  payload_ref  TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  member       TEXT,
  gen          INTEGER,
  expected_rev INTEGER,
  state        TEXT NOT NULL,
  epoch        INTEGER NOT NULL CHECK (epoch > 0),
  fence        INTEGER NOT NULL CHECK (fence >= 0),
  due          INTEGER NOT NULL,
  result_ref   TEXT,
  result_json  TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  reason       TEXT,
  PRIMARY KEY (m, id),
  UNIQUE (m, actor, key)
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_commands_state_due_idx ON swarm_commands (m, state, due);

CREATE TABLE IF NOT EXISTS swarm_projection (
  source      TEXT PRIMARY KEY,
  journal_seq INTEGER NOT NULL CHECK (journal_seq >= 0)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_external_grants (
  principal TEXT NOT NULL,
  m         TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  verb      TEXT NOT NULL,
  channel   TEXT NOT NULL,
  expires   INTEGER,
  rev       INTEGER NOT NULL CHECK (rev >= 0),
  PRIMARY KEY (principal, m, verb, channel)
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_external_grants_lookup_idx ON swarm_external_grants (principal, m, verb);

CREATE TABLE IF NOT EXISTS swarm_launch_keys (
  principal TEXT NOT NULL,
  key       TEXT NOT NULL,
  digest    TEXT NOT NULL,
  m         TEXT NOT NULL UNIQUE,
  state     TEXT NOT NULL,
  PRIMARY KEY (principal, key)
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_conversation (
  m          TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  seq        INTEGER NOT NULL CHECK (seq > 0),
  parent_seq INTEGER,
  root_seq   INTEGER NOT NULL CHECK (root_seq > 0),
  audience   TEXT NOT NULL,
  PRIMARY KEY (m, seq),
  FOREIGN KEY (m, seq) REFERENCES swarm_posts(m, seq) ON DELETE RESTRICT,
  FOREIGN KEY (m, parent_seq) REFERENCES swarm_posts(m, seq) ON DELETE RESTRICT
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_artifacts (
  ref       TEXT PRIMARY KEY,
  m         TEXT,
  owner     TEXT NOT NULL,
  root_id   TEXT NOT NULL,
  store_key TEXT NOT NULL,
  digest    TEXT NOT NULL,
  bytes     INTEGER NOT NULL CHECK (bytes >= 0),
  mime      TEXT NOT NULL,
  purpose   TEXT NOT NULL,
  pins      INTEGER NOT NULL DEFAULT 1 CHECK (pins >= 0),
  created   INTEGER NOT NULL,
  expires   INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_jobs (
  command      TEXT PRIMARY KEY,
  m            TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  kind         TEXT NOT NULL,
  fence        INTEGER NOT NULL CHECK (fence >= 0),
  provider_ref TEXT,
  state        TEXT NOT NULL,
  receipt_ref  TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS swarm_outbox (
  id      TEXT PRIMARY KEY,
  m       TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  rev     INTEGER NOT NULL CHECK (rev >= 0),
  type    TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  sent_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_outbox_pending_idx ON swarm_outbox (sent_at, id);
`,
  },
  {
    version: 2,
    name: "swarm_launch_authority_and_coordinator_lifecycle",
    sql: `
ALTER TABLE swarm_missions ADD COLUMN summary TEXT;
ALTER TABLE swarm_commands ADD COLUMN claim_batch TEXT;
ALTER TABLE swarm_generations ADD COLUMN owns_session INTEGER NOT NULL DEFAULT 1 CHECK (owns_session IN (0, 1));
ALTER TABLE swarm_launch_keys ADD COLUMN authority TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE swarm_launch_keys ADD COLUMN shutdown TEXT CHECK (shutdown IS NULL OR json_valid(shutdown));
CREATE INDEX IF NOT EXISTS swarm_launch_keys_shutdown_idx ON swarm_launch_keys (m) WHERE shutdown IS NOT NULL;
CREATE INDEX IF NOT EXISTS swarm_launch_keys_state_idx ON swarm_launch_keys (state, m);
`,
  },
  {
    version: 3,
    name: "swarm_reverse_request_alert_tracking",
    sql: `
CREATE TABLE IF NOT EXISTS swarm_reverse_requests (
  request    TEXT PRIMARY KEY,
  m          TEXT NOT NULL REFERENCES swarm_missions(id) ON DELETE RESTRICT,
  member     TEXT NOT NULL,
  session    TEXT,
  reverse_id TEXT,
  kind       TEXT NOT NULL,
  title      TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('open', 'answered', 'cancelled', 'expired', 'closed')),
  alert_seq  INTEGER,
  created    INTEGER NOT NULL,
  resolved   INTEGER,
  resolution TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS swarm_reverse_requests_mission_state_idx
  ON swarm_reverse_requests (m, state);
`,
  },
  {
    version: 4,
    name: "swarm_member_stop_flag_and_wake_circuit_breaker",
    sql: `
ALTER TABLE swarm_members ADD COLUMN stopped_by_user INTEGER NOT NULL DEFAULT 0 CHECK (stopped_by_user IN (0, 1));
ALTER TABLE swarm_members ADD COLUMN wake_streak INTEGER NOT NULL DEFAULT 0 CHECK (wake_streak >= 0);
ALTER TABLE swarm_members ADD COLUMN wake_fingerprint TEXT;
ALTER TABLE swarm_members ADD COLUMN wake_tripped INTEGER NOT NULL DEFAULT 0 CHECK (wake_tripped IN (0, 1));
`,
  },
];
