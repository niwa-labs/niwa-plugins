# Changelog

## 0.7.3 — 2026-12-21

- Upgrade `@niwa-labs/niwa-swarm` landing, review, and mission safety: add
  real host Git landing (fast-forward or strictly path-disjoint three-way
  merge) with pinned target branches, durable write-ahead land intents and
  fenced `swarm.land-exec` recovery, triple-dot merge-base scope checks on
  submit/accept/land, HEAD-bound commit digests, and host-verified
  clean-rebase waiver chains across `build`, `survey`, and `artifact`
  mission kinds.
- Harden `@niwa-labs/niwa-swarm` execution, forensics, and isolation: add
  fenced `swarm.provision-session` worktree verification and `PrefixCacheGate`
  with defensive `session.fork` and sanitized warm-context handoff fallbacks,
  read-only tool/sandbox controls for verifier, monitor, narrator, and audit
  roles, turn forensics with private-text/secret redaction, wake circuit
  breakers, sticky user-stop and blocked-member flags, owner worker resume,
  and explicit `world: "niwa"` / `destructive: false` annotations on
  non-destructive record actions.
- Fix `@niwa-labs/niwa-swarm` monitor, recovery, and reporting: allow
  `swarm.resume` on failed missions with coordinator-loss auto-pause, fix
  in-place monitor incident reconciliation, flip-flop suppression, silent
  stall and whole-swarm-idle detection, and `mcp-failed`/channel PK and
  idempotency conflicts; wire `swarm.channel`, slim model-aware operating
  rules, rank primary lanes by active work state, floor credited rounds,
  and tighten mission progress attribution and badge fallbacks.
- Harden `@niwa-labs/niwa-triage` diagnostics: replace global asker hijacking
  with a session-bound diagnostic proxy that starts idle and fails closed on
  unsupported harnesses, enforce strict call budgets (counting invalid
  dispatches) and normalized repeat rejection, and harden control-tag
  escaping.
- Upgrade `@niwa-labs/niwa-watch` monitoring and Cockpit refresh: detect
  cycles, reverse waits, and child stalls, preserve parent silence flags
  through downtime, bubble orphan stalls to the nearest live ancestor, prune
  ended parent links, and refresh Cockpit on reverse question events.
- Clean up goal/badge sanitization in `@niwa-labs/niwa-dev` (matching
  `swarm.launch` bounds and short-title preservation) and extend the real
  `cass` indexing test timeout in `@niwa-labs/niwa-cass` to 20s.
- Require `@niwa-labs/niwa` `^0.10.9` across all sixteen workspace plugins.

## 0.7.2 — 2026-12-18

- Upgrade `@niwa-labs/niwa-swarm` coordination and surfaces: route worker
  `session.reverse` requests to mission coordinators via `swarm.reverse.answer`,
  inject Swarm operating rules via a Swarm-only `SESSION_ENVIRONMENT_CONTEXT`
  provider, expose mission `run`, active member `session` links, compact
  `badge` labels, elapsed time, and live worker progress/calls on
  `swarm.missions`, and align `EvidenceEntrySchema.note` (1000 characters) and
  derived view strings with input limits.
- Harden `@niwa-labs/niwa-swarm` execution and projection: auto-wake waiting
  members with coalesced wakes on qualifying board posts, track host operation
  IDs and `session.turn-started` in `SwarmProjector`, enable sandboxed `full`
  mode for supported harnesses without mixing `sessionProfile` and option
  blocks on `session.start`, and recover evicted zero-turn worker sessions
  while codifying isolated-branch git review rules.
- Fix `@niwa-labs/niwa-continuity` source capture, canonical Git root scoping,
  subagent-to-ancestor workstream stitching, and durable observer self-session
  identities across restarts; add structured observer distillation (`fact`,
  `artifact`, `condition`) with configurable `observerEffort`, event-driven
  lifecycle synchronization, and deterministic and hybrid timeline suites.
- Harden `@niwa-labs/niwa-dev` admission to fall back cleanly when
  `swarm.preflight` fails and forward `title`/`badge` goals to `swarm.launch`,
  and fix `@niwa-labs/niwa-triage` diagnoses screens to query `triage.list`
  instead of calling `triage.get` with session or run IDs.
- Require `@niwa-labs/niwa` `^0.10.8` across all sixteen workspace plugins.

## 0.7.1 — 2026-12-17

- Update `niwa-swarm` and `niwa-dev` companion skills (and `dev.start`
  guidance) to use MCP for short calls and CLI `niwa wait` (or CLI
  `swarm.wait` / `workflow.wait`) for waiting, while keeping bound Swarm
  worker end-turn parking on scoped MCP.
- Run the GitHub Actions release build on Ubuntu without the full test matrix.

## 0.7.0 — 2026-12-17

- Add `@niwa-labs/niwa-dev` to route typed development briefs across eligible
  local executors (`workflow`, `session`, `pstack`, and `swarm`), narrow
  `dev/start` workflow grants to `niwa.records.read` via verified durable
  step emits, and fall back cleanly when `pstack.preflight` reports
  unavailability.
- Upgrade `@niwa-labs/niwa-apps` with version- and generation-pinned workflow
  launches (`app.workflow.start` and `app.workflow.provenance`), immutable
  private viewer audiences, compare-and-swap approval guards, and updated
  development views.
- Add `@niwa-labs/niwa-initiative` source-authorized application generation,
  review, preview, and rollback pipelines with bounded snapshot datasets and
  deadline reconciliation, and generalize the remote MCP duty contract.
- Fix `@niwa-labs/niwa-swarm` autonomous coordinator launch and lifecycle
  binding, add opt-in development-start and current-session coordinator
  policies, and harden `@niwa-labs/niwa-gate` heredoc, `/dev/tcp`, and runtime
  secret inspection.
- Require `@niwa-labs/niwa` `^0.10.6` across all sixteen workspace plugins.

## 0.6.1 — 2026-12-16

- Update workspace lockfile to `@niwa-labs/niwa` `0.10.2` and verify all fifteen
  `@niwa-labs/niwa-*` plugins against the latest core release.

## 0.6.0 — 2026-12-16

- Rename all fifteen workspace plugins to `@niwa-labs/niwa-*` and migrate
  imports to `@niwa-labs/niwa/*` subpaths with `@niwa-labs/niwa` and
  `drizzle-orm` declared as peer dependencies for public Bun-first npm
  distribution via GitHub Actions OIDC trusted publishing.
- Add `@niwa-labs/niwa-gate` for opt-in three-tier shell command approval with
  an embedded bash parser, and `@niwa-labs/niwa-initiative` for scoped
  autonomous duties, free observation, reflection, and companion Apps.
- Upgrade `@niwa-labs/niwa-swarm` with shared worktree cleanup policies, long
  `swarm.wait` timeouts with attention and event wakeups, vendor-based review
  enforcement, approved catalogs, mission budgets, and persistent worker starts.
- Harden `@niwa-labs/niwa-apps` with owner-only private app visibility, version
  guards, a personal development view, and `@niwa-labs/niwa/ui-kit` browser
  allowlisting.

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
