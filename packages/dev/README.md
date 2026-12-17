# DevStart

A development action for an agent after a conversation. It accepts a brief and starts one registered workflow. The calling agent can close the conversation. Work continues on the host. A board, a personal assistant, and a particular forge are optional.

```ts
import { dev } from "@niwa-labs/niwa-dev";

const development = dev({
  projects: [{
    root: checkout, deliveries: ["research", "local"],
    session: { profile: "engineer" },
    checks: [{ cmd: ["bun", "test"], timeout: 120_000 }],
  }],
});
// Install sessions, KV and proc, then development, then workflow().
// Install any role, git, forge, release, Swarm and P-Stack providers before workflow().
```

The default development policy accepts the authenticated owner and host. To serve other callers configure a per-principal, per-project `authorize` function and explicit host grants. The action target is the canonical checkout in `fileTarget` encoding. Every checkout, including additional roots, must be configured and permitted. Use host-owned isolated sandboxes and a restricted executor profile. The brief cannot set a shell command, profile, grant, engine, or deployment implementation.

## Agent interface

```json
{"name":"dev.start","arguments":{"key":"draft-recovery-v1","title":"Restore drafts","cwd":"/work/editor","request":"Restore unsaved text after a restart.","kind":"bug-fix","scope":"bounded","risk":"medium","delivery":"local","acceptance":["A restart restores the last draft."]}}
```

The compact MCP catalog uses `tool_search` and `tool_call`. A direct catalog exposes `dev_start`. Direct session, scenario and mission actions keep their own contracts. Use the same key with the exact same input when retrying a lost response. Reusing the key for a changed task is rejected. Without a key, deduplication is scoped to the operation.

## Choice and proof

| Work | Required host support | Evidence |
| --- | --- | --- |
| Bounded local change | One configured session, project checks | Recorded successful checks |
| Investigation | Read-only session or an approved investigation playbook | Sources and session or child reference |
| Multi-stream local work | Opted-in Swarm root, profile and autonomous coordinator | Completed mission and closure receipt |
| Standard delivery | P-Stack and its usable role bindings, authorized forge, approved PR | Verified playbook result, revision, PR |
| Project procedure | Explicit predicate and pinned registered workflow, with opt-in for multiple roots or independent review | Child result with receipt |
| Merge, release, deployment | A verified revision plus a named external `DELIVERY` offer and allowed target | Confirmation for the exact revision and target |

The optional host policy selects among eligible executors only when several remain. There is no second model call by default. A host can supply a domain procedure using `match` and `args`. These functions must be deterministic. A disabled or stale binding fails explicitly. The workflow never writes a procedure from an untrusted request. Only the provider implements external deployment effects. Its start action must honour the supplied idempotency key and verify the caller's authority again.

`dev.start` returns the run, Cockpit link, executor, reason, policy and requested stopping point. Follow the run with `workflow.wait` and `workflow.inspect`. A completed outer workflow may still report a blocked or failed task. Require a `done` result with a receipt. Cancellation follows only the verified original child or mission. For an external effect with an uncertain outcome reconcile with the provider before retrying.

Use `developmentApp(null, {devWorkflow: id})` from the optional Apps package to show only runs of the installed built-in. Find the id by matching `builtin.plugin === "dev"` and `builtin.name === "start"` through `workflow.list`. The two read permissions are reviewed by the owner. The page shows the chosen route, checks, steps, evidence and links without authorizing another launch.

## Visible changes

Register a `VisualScenario` in the project's `visuals`. For example, an editor fixture might open a temporary document, enter synthetic text, reload and capture only the editor. Pass `visual: "restore-draft"` with the agreed brief. The host checks the name after authorizing the project. The caller cannot supply a URL, script or file to capture.

The trusted `capture({key, phase, cwd, run, revision, signal})` callback returns a sanitized PNG of up to 45 KiB in the declared viewport and theme. It must use the checked revision for a separate checkout, honor cancellation and return the same artifact on a retry of the same key. Freeze volatile UI and use only synthetic data. Authorized viewers can inspect the two workflow steps. The small final result contains hashes and metadata. A byte-identical pair blocks the result before delivery. A different image alone cannot establish correctness, so the configured tests still run.

## Local verification

From the repository root run `bun test packages/dev/test scripts/dev-executors.test.ts`, `bun run typecheck` and `bun run check:boundaries`. The tests use temporary homes and substitute only the external executor and delivery boundary.
