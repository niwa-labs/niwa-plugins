# Continuity timeline verification suite

The timeline suites verify Continuity end to end against the real plugin in a real Niwa host
(`baseStack` with `sessions`, `openBoxes()` sandbox, `git` roots/worktrees, and the default
`createHostSourcePort`). Fixture sessions are played by `actorHarness` through
`hybridHarnessRouter` on a `TimelineRunner` virtual clock, so the default `bun test` run needs no
network, no model calls, and no socket outside the test host.

## Files

- `timeline-support.ts` — deterministic workday scenarios (`working` and `holdout`), the
  event-driven lifecycle probe, the bounded-concurrency probe, and the hybrid observer route:
  `runWorkdayScenario`/`runTimelineSuite` accept a typed injected `observerBinding` (and a `live`
  opt-in guard), and `runHybridObserverProbe` keeps a short single-turn smoke.
- `timeline-suite.test.ts` — runs the deterministic working and holdout timelines, records every
  invariant into `Scoreboard` snapshots (working + holdout cases), checks strict non-regression
  diffing and stable JSON/Markdown rendering.
- `timeline-hybrid.test.ts` — runs both full workdays with an injected offline observer
  `HarnessBinding` adapted by `hybridHarnessRouter` to the `observer` role, proves observer
  invocation off the host journal and capsule extractor (not actor counters), and checks that a
  missing binding or a missing `NIWA_LIVE=1` opt-in is an actionable error with no silent
  fallback. The live route itself is skipped unless `NIWA_LIVE=1`.

## Scoreboard invariants

Both the working and holdout suites record the same checks; the hybrid runs record the same ten
cases under a `-hybrid` scoreboard label:

- `sources-no-zombie` — one active source row per session, no duplicates or superseded zombie
  rows, zero observer self-sources across a hard restart, bounded generation, and stable
  reconciliation over a quiet window.
- `subagent-micro-workstreams` — zero standalone subagent micro-workstreams.
- `child-parent-attachment` — 12/12 children (2 child coders + 10 short subagents) carry verified
  parent refs and attach to their parent's workstream.
- `git-root-scope` — workstream and source scope is the verified Git root name (never the `wt-*`
  worktree basename).
- `observer-structured-output` — committed `session.started` records and listed `observer`
  sessions prove the observer role ran; every main capsule uses the verified observer extractor
  (a deterministic fallback fails the check) with structured fact and condition points.
- `continuity-signals` — contradiction and return signals are emitted with non-empty refs and the
  return trigger fires.
- `observer-effort` — the effort recorded on the observer `session.started` records is `low` by
  default (working) and `high` when configured (holdout).
- `capsule-freshness` — the main capsule covers new entries after pauses and a hard host restart,
  with contiguous ranges and a post-restart handoff.
- `bounded-concurrent-distillation` — due jobs run concurrently up to `maxConcurrent`, never above
  it (2 for working, 3 for holdout).
- `event-driven-distillation` — a managed session lifecycle event distills immediately even when
  periodic reconciliation is one hour away.

## Opt-in hybrid live mode

Live modeling is never part of the default test run. The observer role must be bound to a real
public Niwa harness factory from **outside** the plugin package: the plugin boundary map forbids
`@niwa-labs/niwa-continuity` (even its tests) from importing the `@niwa-labs/niwa` umbrella root
or harness packages, so the composition lives in a standalone driver that imports the scenario and
passes the binding into `runTimelineSuite`.

The installed 0.10.7 public factory shape was verified (`ncode(options)` returns a `HarnessBinding`
with `instance` `{ id, kind: "ncode" }` and `reading`/`control` sides; binding creation starts no
session).

Save the following driver at the repository root (outside `packages/`):

```ts
// timeline-live-driver.ts — save at the repository root, outside the plugin package.
import { ncode } from "@niwa-labs/niwa";
import {
  failingChecks,
  runTimelineSuite,
} from "./packages/continuity/test/timeline-support.ts";

// Explicit opt-in only: refuse to launch real observer turns without NIWA_LIVE=1.
if (process.env.NIWA_LIVE !== "1") {
  console.error("Refusing to run the live hybrid timeline without NIWA_LIVE=1.");
  console.error("Run: NIWA_LIVE=1 bun timeline-live-driver.ts");
  process.exit(1);
}

// One installation of the public ncode harness kind, using the owner's ncode profile.
const observerBinding = ncode({ id: "observer-live" });
let failed = false;

for (const kind of ["working", "holdout"] as const) {
  // `live: true` re-checks NIWA_LIVE=1 and raises the per-observer-turn timeout to 300 s.
  // Omitting the binding throws an actionable error; there is no silent fallback.
  const run = await runTimelineSuite(kind, { observerBinding, live: true });
  console.log(`\n== ${kind} (${run.mode}) ==`);
  for (const check of run.checks) {
    console.log(`${check.passed ? "PASS" : "FAIL"} ${check.id}: ${check.detail}`);
  }
  if (failingChecks(run).length > 0) failed = true;
}

if (failed) {
  console.error("live hybrid timeline failed");
  process.exit(1);
}
console.log("live hybrid timeline PASS");
```

Run it explicitly from the repository root (after `bun install`, with live `ncode` credentials
already configured for the selected profile):

```sh
NIWA_LIVE=1 bun timeline-live-driver.ts
```

Allow enough wall-clock time: live observer turns are real model calls (up to 300 s per turn when
`live: true`), so run the driver without a short shell timeout and do not wrap it in default CI.
Each suite asserts that the observer role actually ran (committed `session.started` records and
listed `observer` sessions), that every main capsule came from the observer extractor with verified
quality (`continuity-niwa-observer-v1:observer`; deterministic fallback fails), and that no
observer session leaked into Continuity sources. No paid live session is started by `bun test`.
