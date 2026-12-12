# Changelog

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
