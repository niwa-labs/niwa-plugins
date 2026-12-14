# Changelog

## Unreleased

- Migrate `apps`, `commitments`, `continuity`, `delegate`, `evidence`,
  `forge`, `memory`, `plan`, `swarm`, `triage`, and `watch` to server-side
  `SURFACE_SOURCE` / `GLANCE_SLICE` (`./surface`) and trusted `@niwa-labs/ui`
  (`UI_MODULE`, `./ui`) packages, deleting all legacy `src/cockpit/`
  directories and `@niwa-labs/cockpit-sdk` dependencies; add
  `forge_pr_reviews` / `forge_pr_comments` tables and poll notifications in
  `@niwa-labs/forge`, optional `expectedCalls` on `PlanItem` with
  critical-path progress in `@niwa-labs/plan`, and critical-path progress on
  `swarm.missions` in `@niwa-labs/swarm`.
- Upgrade `@niwa-labs/apps` (`0.5.0`) to generation-atomic releases
  (`app_generations`, `app_workflow_artifacts`, `app_reconcile_jobs`,
  `app_trigger_occurrences`) with `expectedHead` CAS, zero-ceremony
  plain-HTML publishing (`html` or single `.html` file without manifest or
  React), publish-time `Bun.build` bundling of `.ts`/`.tsx` entries into
  static `_built/document.html` with CSP script hashes and inline assets,
  `app.approve`, `app.workflow.start` pinned to active generation bindings,
  monotonic rollback via `app.activate`, data schema compatibility checks
  (`allowIncompatibleSchema`/`forceIncompatibleSchema`), generation-scoped
  deduplicated event and schedule triggers, 60-second error report
  deduplication, and trusted `apps.gallery`, `apps.view`, and `apps.record`
  UI screens.
- Enforce plugin access policy via `apps({ fullAccessPlugins })`: apps
  receive own `app:<id>` KV state and binary files automatically, obtain
  automatic full access without approval prompts to plugins listed in
  `fullAccessPlugins`, hold unlisted plugin/action or external-origin
  requests in `pendingApproval` until `app.approve`, and fail immediately
  with `policy-denied` on hard-blocked admin and owner-authority boundaries
  (`access.*`, `plugin.*`, `niwa.host.*`, `kv.*`,
  `app.{publish,activate,remove,approve}`, `request.answer`,
  `delegate.{decide,revoke}`, `rin.proposal.{approve,reject}`,
  `rin.edit.apply`, `tool_call`, `tool_search`, and wildcard, `access`,
  `plugin`, or `host` scopes).
- Add `@niwa-labs/swarm` (`0.1.0`) for concurrent independent agent swarms
  with 39 public and 5 internal `swarm.*` actions, per-mission isolated
  boards, channels, rosters with monotonic member generations, versioned DAG
  work graphs, dual-mode `swarm.wait` (worker parking and bounded external
  waits), serialized `swarm.build` and claim-fenced member-only `swarm.edit`
  brokers, strict actor and external-grant ACLs, the built-in
  `swarm-supervisor` workflow, trusted `swarm.missions` and `swarm.mission`
  Studio screens (alongside the reference `examples/swarm-studio` bundle),
  the `niwa-swarm` skill, and optional `swarm.rollup` anchor emission.
- Add `@niwa-labs/continuity` (`0.1.0`) with 40 `continuity.*` actions for
  zero-attach session observation and reconciliation, deterministic
  metadata-based human-versus-AI classification, cleaned transcript
  distillation (stripping harness/system wrappers and home paths),
  primary-workstream grouping that avoids per-turn splintering and keeps
  follow-up capsule points together, optional ingestion of `swarm.rollup`
  anchors, 3-valued (`true`/`false`/`unknown`) conditional return triggers,
  attention detectors (`return`, `contradiction`, `promise`, `unverified`),
  opt-in pre-expiry warm handoffs prioritized for idle human sessions, and
  3-stage (`Light`/`REM`/`Deep`) sleep consolidation with pinned diff review,
  atomic owner apply via `memory.batch.commit`, optional DST-safe local
  nightly scheduling (`dreamSchedule`), and `@host` memory binding lookup
  for dream scheduling and execution.
- Add owner-only `memory.batch.commit` to `@niwa-labs/memory` with
  single-transaction revision CAS preconditions (`expected`), six mutation
  kinds (`note.create`, `note.correct`, `note.retract`, `page.create`,
  `item.put`, `item.remove`), `memory_batch_receipts` idempotency keyed by
  `(principal, memory, operation)` and `payloadHash`, and atomic
  `memory.batch.committed` journaling.
- Add `@niwa-labs/cass` (`0.1.0`) offering a `HISTORY_ACCELERATOR` backed by
  local `cass` lexical search across `claude`, `codex`, `pi`, `grok`, and
  `opencode` with canonical root matching, freshness-skew fallback to native
  FTS5, and `cass.status`/`cass.index` actions.
- Refactor `@niwa-labs/retry` into a pure `SESSION_RETRY` policy offer
  plugin (removing standalone timer handlers and `retry_pending` writes)
  with a boot-time one-shot migration handing legacy pending entries off to
  `session.retry.adopt`, and sync `scripts/check-boundaries.ts` across new
  packages and `@niwa-labs/client/lite`.

## 0.4.0 — 2026-12-12

- Add `@niwa-labs/apps` to publish and host versioned, content-addressed
  interactive web apps on Niwa (`app.publish`, `app.list`, `app.get`,
  `app.activate`, `app.open`, `app.report`, `app.remove`), backed by indexed
  Drizzle tables, persistent `app:<id>` key-value state and binary files,
  atomic checking and registration of bundled sandboxed `workflows/*.ts`
  scripts as `flow.<wf-id>`, runtime error reporting, `niwa-apps` skill
  metadata, a Cockpit gallery, frame, home tiles and auto-open module, and
  three reference apps (`commitments-board`, `workflow-launcher`, `pr-review`).
- Align all plugin packages on version `0.4.0` alongside Niwa `0.7.0`.

## 0.3.0 — 2026-12-10

- Compact `forge`, `memory`, `delegate`, `commitments`, `plan`, `evidence`,
  `watch`, and `triage` action responses with bounded pagination, upstream
  pagination for forge reads, and updated Cockpit queries; fix memory
  pagination cursors and refresh the forge summary.
- Declare companion agent skill metadata on `forge` (`niwa-forge`) and on
  `memory`, `commitments`, and `delegate` (`niwa-memory`) for host-matched
  skill discovery.
- Sync the shared import-boundary graph with `@niwa-labs/harness-agy`.

## 0.2.0 — 2026-12-09

- Add `@niwa-labs/triage` for two-tier shadow diagnosis of stuck sessions and
  paused workflow runs (deterministic journal checks followed by a read-only
  diagnostic agent) and `@niwa-labs/retry` for durable timer-backed session
  retries on retryable provider rate limits.
- Migrate `memory` (with FTS5 search and physical erasure), `forge`, `watch`,
  `triage`, `delegate`, `commitments`, `plan`, and `evidence` onto indexed
  Drizzle SQLite tables with atomic transactions and reactive durable-cursor
  handlers.
- Extend `@niwa-labs/forge` with read-only GitHub check and release evidence
  support, share canonical action contracts across plugin Cockpit modules,
  verify non-client attestation writers through caller binding, track
  `workflow.step` records in `watch` and `triage`, and migrate workflow
  scripts to explicit Niwa step keys.

## 0.1.0 — 2026-11-22

- Initial release of `@niwa-labs/forge`, `@niwa-labs/watch`,
  `@niwa-labs/evidence`, `@niwa-labs/plan`, `@niwa-labs/memory`,
  `@niwa-labs/commitments`, and `@niwa-labs/delegate`, providing actions,
  journal records, workflow helpers, guarded claims, authenticated owner
  decisions, and Cockpit pages.
