---
name: niwa-dev
description: Start an agreed development task through dev.start, follow its durable run, and verify the actual outcome. Use when asked to launch implementation after a discussion.
---

# Start development

Discuss first. Start only when asked. Use `tool_search({query:"dev.start", detail:"schema"})` and `tool_call` with that action. A direct MCP catalog exposes `dev_start`.

Send `cwd`, the agreed `request`, a safe short `title`, and a stable `key`. Include acceptance checks, constraints and source references when known. Keep chat history private. Describe work with the schema's enums. Use `parallelism: "coordinated"` for changing dependencies, `scope: "evolving"` when the workstreams emerge during the job, and `independentReview: true` only if separate review is required. Do not select an engine in the brief.

Default stop is local. Research is read-only. PR, merge, release and deploy require explicit authorization. A project may require a separate release provider and an approved target. Never invent credentials or treat a receipt from another revision as proof.

Return the run and link immediately. Inspect via `workflow.inspect` (MCP or CLI) and wait via CLI `niwa wait <run>` (or `niwa --json workflow.wait --run <run>`). A timeout means it is still running. Inspect open questions, then use the existing request flow. Retry an ambiguous start with the same unchanged input and key. Never start a second writer to repair a missing response.

Check both `outcome.status` and `outcome.result.status`. Success requires both to be `done` with a receipt. Report `blocked` or `failed` with its cause. Preserve revision, evidence, and related run, mission or session handles. If truncated, read the status with `includeResult: true` or follow its chunk pointer. For a visible change, pass `visual` with the project’s approved scenario ID. Use the same viewport, fixture and theme for both captures. A missing scenario requires host setup. Identical images block delivery. Preserve the receipt and keep screenshots out of public notes.
