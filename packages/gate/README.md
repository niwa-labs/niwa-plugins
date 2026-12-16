# @niwa-labs/gate

Opt-in three-tier command and tool approval plugin for Niwa reverse permission requests (`session.reverse`).

## Cascade

1. **Tier 1 (Deterministic Policy, 0 ms):** Zero-dependency POSIX shell analyzer (`env` flag stripping, balanced subshell `( ... )` tracking, sequential `cd` / `git -C` cwd tracking, safe git author config recognition, and redirect / `tee` target extraction) paired with worktree boundary and secret-path protection.
2. **Tier 2 (Local Decision Engine):** One-shot, tool-free classification via `@niwa-labs/decision` (`GATE_DECISION_SPEC`) for gray-zone commands using a data-calibrated telescopic context window.
3. **Tier 3 (Strong Reviewer):** Ephemeral read-only session (`visible: ["session.read", "session.get"]`, `tools: "niwa-only"`) for high-risk or Tier 2 escalated requests, with guaranteed `session.end` cleanup and fail-closed fallback (`GateEscalated`) to the human owner.

## Entries

- `.` — `gate(options?)` plugin factory plus parser, policy, context, decision, and reviewer exports.
- `./records` — `GateEvaluated`, `GateEscalated`, `GATE_TYPES`, `GATE_DECISION_SPEC`, `GateReviewerVerdictSchema`, `gateEvaluate`, and `gateStats`.
