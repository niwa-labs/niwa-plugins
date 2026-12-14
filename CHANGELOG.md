# Changelog

## 0.5.1 — 2026-12-14

- Support host-configured `autoApprovedActions` in `@niwa-labs/apps` so
  read-only actions can be pre-approved for published apps without bypassing
  hard-blocked admin boundaries or mutating per-app approval rows.

## 0.5.0 — 2026-12-14

- Migrate all eleven plugins to `@niwa-labs/surface` slices (with critical-path
  progress on `swarm.missions` and `plan.active`) and trusted `@niwa-labs/ui`
  screens, removing legacy `src/cockpit/` directories and
  `@niwa-labs/cockpit-sdk`.
- Upgrade `@niwa-labs/apps` to generation-atomic publishing and rollback
  (pinning workflows, deduplicated triggers, and schema checks), plain-HTML
  publishing, publish-time TSX bundling, and host-configured
  `apps({ fullAccessPlugins })` automatic plugin access with `app.approve` for
  unlisted plugins and hard-blocked admin boundaries.
- Add `@niwa-labs/swarm` for concurrent multi-agent missions with isolated
  boards, work graphs, edit/build brokers, ACLs, animated Swarm Studio UI,
  optional `swarm.rollup` summaries, and the `niwa-swarm` skill.
- Add `@niwa-labs/continuity` for passive session observation, human/AI
  classification, grouped workstreams, conditional return triggers, idle human
  warm handoffs, and scheduled three-stage nightly memory consolidation with
  owner diff review.
- Add atomic owner-only `memory.batch.commit` with revision CAS in
  `@niwa-labs/memory`.
- Add `@niwa-labs/cass` as an optional cross-session history search accelerator
  with native FTS5 fallback for uncovered harnesses and fresh sessions.
- Refactor `@niwa-labs/retry` into a `SESSION_RETRY` resilience policy offer
  with one-time legacy queue handoff via `session.retry.adopt`.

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
