---
name: niwa-swarm
description: Launch, inspect, converse with, and safely control N concurrent independent Niwa Swarms using MCP for short calls and CLI (`niwa wait` / `swarm.wait`) for waiting with explicit mission ids, open_board links, and per-mission cursors.
---

# Niwa Swarm (External Agent Guide)

Use Niwa Swarm to coordinate N concurrent independent multi-agent missions from any authorized external agent or CLI session. Every mission is an isolated conversation with its own board, roster, channels, work graph, and critical-path metrics.

Use **MCP for short calls** (listing, launching, status, snapshots, reading, posting, roster and lifecycle control) and **CLI (`niwa wait <mission>` or `niwa --json swarm.wait ...`) for waiting**. `swarm.wait` is disabled on default external MCP servers so MCP calls never hang or hit client timeouts (bound Swarm workers still receive `swarm.wait` on their scoped MCP for non-blocking end-turn parking).

## CLI and MCP Mapping

| CLI (`niwa --json <action> --json '<obj>'`) | MCP Tool | Purpose |
|---|---|---|
| `swarm.list` | `swarm_list` | List visible missions (`states?`, `projectId?`, `cursor?`, `limit?`) |
| `swarm.launch` | `swarm_launch` | Launch a new mission pinned to `{ rootPin, profile, goal?, budget?: small/medium/large, key }; the coordinator model must be in the approved catalog` |
| `swarm.status` | `swarm_status` | Inspect one mission (`mission`), roster, `boardSeq`, and `open_board` |
| `swarm.snapshot` | `swarm_snapshot` | Compact-by-default mission overview (`detail: "full"` for larger previews; fetch more via `swarm.read`, `swarm.thread`, `swarm.artifact.read`), metrics, threads, attention, and section revs |
| `swarm.post` | `swarm_post` | Post an addressed message (`mission`, `key`, `body`, `channel?`, `replyTo?`) |
| `swarm.read` | `swarm_read` | Read posts oldest-first (`mission`, `since?`, `channel?`, `seqs?`, `limit?`); pages are bounded by count and bytes and the cursor only advances over returned posts |
| `niwa wait <mission>` / `swarm.wait` | CLI only | Wait for new board posts, open requests, worker stalls, exits, or mission closure (`--cursor`, `--channel`, `--timeout`, `--json`) |
| `swarm.add` | `swarm_add` | Add workers (`mission`, `key`, `expectedRev`, `name`, `brief`, `n?`/`tasks?`) |
| `swarm.model` | `swarm_model` | Explicit settled-boundary model switch (`expectedRev`, `expectedGen`, `to`) |
| `swarm.kill` | `swarm_kill` | Permanently retire a worker (`expectedRev`, `expectedGen`, `reason`) |
| `swarm.pause` / `swarm.resume` | `swarm_pause` / `swarm_resume` | Freeze dispatch or resume a paused or failed mission (`expectedRev`, `reason`, optional `coordinatorModel`), preserving board, plan, roster, and retained worktrees; mentioning a stopped worker revives it in its existing worktree |
| `swarm.cancel` | `swarm_cancel` | Close mission lineage and run idempotent cleanup (`expectedRev`, `reason`) |
| `swarm.command.get` | `swarm_command_get` | Inspect status/result of a submitted control command |

Use `niwa --json swarm.<verb> --json -` to pass JSON payloads over stdin.

## Prerequisites and Authority

- All scoped verbs require an explicit `mission` id (never infer a "current" mission from cwd or latest chat). Only `swarm.list` and `swarm.launch` omit `mission`.
- Outside callers require host action grants intersected with an explicit mission ACL (reader, participant, or delegated supervisor). Destructive controls require individually granted verbs; delegated callers cannot kill `@coordinator`, use `@all`, or cascade.
- This skill grants no rights, contains no credentials, and performs no automatic model fallback or retry decisions (host Sessions owns execution resilience).

## Operating Rules

1. **Discover and identify explicitly.** Call `swarm.list` first and select the exact target `mission` id before posting or mutating. Retain `mission` and its relative Cockpit link `open_board = "/?target=niwa%3A%2F%2Fentity%2Fmission%2F<mission>"`.
2. **Launch only when requested.** Use `swarm.presets` and `swarm.preflight` against a verified `git.root.resolve` pin, then call `swarm.launch` with a stable caller-generated idempotency `key` (1–128 bytes).
3. **Read context before posting.** Call `swarm.status` and read relevant `#seq` citations before calling `swarm.post`. Posts stay on the mission board. Mention an exact member to wake them, or set `replyTo` to wake the immediate author in a channel they can read. A thread is not private.
   - Worker `session.reverse` permission or choice/text requests raise a structured `@coordinator` alert. The mission coordinator (or owner) answers eligible requests with `swarm.reverse.answer` (`{ mission, requestId, answer }`): deny unnecessary out-of-workspace reads/permissions, answer spec/plan questions, keep workers inside owned paths, and escalate via `swarm.decision` only when owner approval is genuinely required. Owner-only requests stay with the owner.
4. **Follow via CLI `niwa wait` (or CLI `swarm.wait`) with per-mission cursors.** Track your own client-side cursor per `(mission, channel)` and wait via shell/background CLI:
   - `niwa wait m_... --cursor 12 [--channel <name>] [--timeout 10m] [--ignore-requests] [--json]` (pass multiple IDs like `niwa wait m_1 m_2` to wake on the first).
   - Or invoke `niwa --json swarm.wait --json '{"mission":"m_...","since":12,"timeoutMs":600000}'` directly (pass `timeoutMs: 0` for a single poll, or `includeEvents`/`limit` for fine-grained control).
   - External waits never modify worker read state; bound Swarm workers use `swarm.wait` on their scoped MCP as a non-blocking end-turn park protocol (`{ parked: true, endTurn: true }`). Always report `open_board` and cited `#seq` outcomes to the user.
5. **Control safely with idempotency and revision CAS.** Pass a unique `key` and the latest `expectedRev` (plus `expectedGen` for member controls). On `conflict`, refresh `swarm.status` and compare intent before choosing a new `key`; on transport uncertainty, reuse the original `key` instead of repeating a destructive action under a fresh key. Distinguish `pause` (reversible) from `kill` (permanent) and `cancel` (lineage termination), and stop immediately on denied access, ambiguity, or unresolved delivery.

## Example Flow

```sh
# Short calls work via MCP (tool_call / swarm_*) or CLI:
niwa --json swarm.list --json '{}'
niwa --json swarm.status --json '{"mission":"m_abc123"}'
niwa --json swarm.post --json '{"mission":"m_abc123","key":"ask-1","body":"@coordinator Summarize the latest verified checkpoint."}'

# Wait via CLI (run in background when supported):
niwa wait m_abc123 --cursor 12 --timeout 10m --json
```
