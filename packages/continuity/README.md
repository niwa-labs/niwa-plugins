# `@niwa-labs/niwa-continuity`

Standalone continuity plugin for Niwa: zero-attach session observation, deterministic
classification, idle distillation with byte-anchored evidence, Living Blackboard workstreams,
3-valued conditional return triggers, attention detectors, and 3-stage sleep consolidation
(`Light -> REM -> Deep`) with owner-reviewed atomic memory commits.

## Architecture

- Communicates with `sessions`, `history`, `memory`, `commitments`, and `timer` strictly through
  Niwa's public plugin context, `/records` contracts, and actions.
- Runs completely standalone without any assistant plugin installed.
- Never modifies protected human, mixed, external, or unknown sessions.
- Commits long-term memory changes only on explicit owner approval via `memory.batch.commit`.
