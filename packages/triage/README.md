# `@niwa-labs/niwa-triage`

Shadow triage plugin for diagnosing stuck sessions and paused workflow runs without mutating them.

## Architecture

1. **Tier 1 (deterministic, 0 tokens)**: Inspects journal facts (`session.*`, `request.*`, `watch.*`, `workflow.run.*`, `workflow.step.*`) to classify clear cases immediately: open human requests, sandbox denials (`DenialHint` / `box-refused`), structured `TurnFailure` (`rate-limit`, `overloaded`, `auth`, `quota`, `context-limit`, `transient`), shielded cancellations, and already-recovered subjects.
2. **Tier 2 (read-only diagnostic agent)**: Escalates grey-zone cases (silent stalls, looping turns, opaque failures, paused workflows) or explicit `mode: "agent"` requests to an ephemeral session launched with `tools: "niwa-only"`, strictly read-only Niwa MCP actions (`TRIAGE_READ_ONLY_ACTIONS`), a bounded tool-call budget, and structured JSON output validated against `TriageVerdictSchema`. The ephemeral session is always ended in `finally` and excluded from recursive triage.

## Actions & Records

- `triage.analyze` — diagnose a watch subject (`session:<harness> <native>` or `run:<id>`), Niwa session id (`s-...`), or run id (`run-...`).
- `triage.list` — list recorded `triage.reported` diagnoses.
- `triage.get` — read one diagnosis by `triage-...` id.
- `triage.reported` — journal record carrying the structured `TriageReport`.
