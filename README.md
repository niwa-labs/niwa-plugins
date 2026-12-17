# Niwa plugins

Optional plugins for the [Niwa host](https://github.com/niwa-labs/niwa).
Install the packages your host needs. Each is a standalone package with its own
actions, journal records and, where applicable, Cockpit module. The package
guides describe who can call each action and which records a workflow can read
or wait for.

Version 0.7.1 is the current release. The [changelog](CHANGELOG.md) lists every
version from the first.

| Package | What it adds |
| --- | --- |
| [`@niwa-labs/niwa-apps`](packages/apps/README.md) | Publishes and hosts versioned interactive web apps on Niwa with an injected `window.niwa` bridge, persistent state and file storage, sandboxed app workflows and a Cockpit gallery and frame. |
| [`@niwa-labs/niwa-cass`](packages/cass/README.md) | Accelerates cross-session history search for supported canonical harnesses using a local `cass` index while merging Niwa's built-in FTS5 index. |
| [`@niwa-labs/niwa-continuity`](packages/continuity/README.md) | Observes sessions without attach, runs dual-clock idle distillation with byte-anchored evidence, projects Living Blackboard workstreams, evaluates conditional return triggers and attention detectors, and runs 3-stage sleep consolidation with owner-reviewed memory commits. |
| [`@niwa-labs/niwa-forge`](packages/forge/README.md) | Watches GitLab repositories and records merge requests, pipelines, jobs and checks. With a configured server token it can act on requests and comments. GitHub servers are configured the same way to read checks and releases for release workflows. |
| [`@niwa-labs/niwa-gate`](packages/gate/README.md) | Three-tier opt-in shell and file command approval gate combining deterministic POSIX parsing, local decision engine, and a strong read-only reviewer. |
| [`@niwa-labs/niwa-watch`](packages/watch/README.md) | Reads the journal to track active sessions and workflow runs, recording when they get stuck or recover so workflows can respond. |
| [`@niwa-labs/niwa-triage`](packages/triage/README.md) | Diagnoses stuck sessions and paused workflow runs in shadow mode: deterministic journal triage first, then a read-only diagnostic agent with read-only Niwa MCP tools for ambiguous cases. |
| [`@niwa-labs/niwa-retry`](packages/retry/README.md) | Retries session turns on retryable provider rate limits using durable timer wakes and exponential backoff while preserving turn handles across restarts. |
| [`@niwa-labs/niwa-evidence`](packages/evidence/README.md) | Records actor attestations and checks whether they cover the required change or pair of commits. |
| [`@niwa-labs/niwa-plan`](packages/plan/README.md) | Keeps complete revisions of a plan, including its items and open decisions. |
| [`@niwa-labs/niwa-memory`](packages/memory/README.md) | Keeps notes with provenance, full-text search, memory pages and consolidation for agents. |
| [`@niwa-labs/niwa-commitments`](packages/commitments/README.md) | Tracks promises, deadlines and outcomes and uses the host's timers for reminders. |
| [`@niwa-labs/niwa-dev`](packages/dev/README.md) | Starts one development workflow with a host-approved executor and a checkable result. |
| [`@niwa-labs/niwa-initiative`](packages/initiative/README.md) | Tracks scoped delivery evidence, observations, consent for recurring duties, and optional built-in Apps. |
| [`@niwa-labs/niwa-delegate`](packages/delegate/README.md) | Delegates specified owner decisions, with escalation to the owner and recall or revocation of active policies. |
| [`@niwa-labs/niwa-swarm`](packages/swarm/README.md) | Multi-agent message-board swarm orchestration with sharded worker briefs, controlled build profiles, artifact storage, bounded cursor waits and a Cockpit board UI. |

[Rin](https://github.com/niwa-labs/niwa-rin) composes memory, commitments and
delegate. [pstack](https://github.com/niwa-labs/niwa-pstack) composes forge,
evidence, watch and plan. If either composition already supplies a plugin,
configure it through that composition so it is installed once.

Plugins with companion agent guidance (`apps`, `forge`, `memory`, `commitments`
and `delegate`) declare their skill metadata on the host, so running
`niwa skill install` installs the matching skills automatically for the plugins
enabled on your host.

## Install from npm

Install `@niwa-labs/niwa` alongside the plugin packages you need:

```sh
bun add @niwa-labs/niwa @niwa-labs/niwa-watch
```

```ts
import { watch } from "@niwa-labs/niwa-watch";

// Use the base composition from your Niwa host.ts.
const beforeWorkflow = base.filter((part) => part.name !== "workflow");
const workflows = base.filter((part) => part.name === "workflow");
export default [...beforeWorkflow, watch(), ...workflows];
```

Restart the host with the same home. Run `niwa watch.list` or open the watch
page in Cockpit. Watch reads from the existing journal and needs no external
credentials. To have workflows start on its incidents, list the relevant
record types, such as `watch.stuck`, in the host's `workflow.triggers`.

## Develop from source

Install Bun and run these commands. To develop against a sibling `../niwa`
checkout before it is published, run `bun run dev:link` (and `bun run dev:unlink`
before committing).

```sh
git clone https://github.com/niwa-labs/niwa-plugins.git plugins
cd plugins
bun install
bun run typecheck
bun test
bun run check:boundaries
```

## Releases

Tagging `v<version>` on `main` triggers [`.github/workflows/release.yml`](.github/workflows/release.yml), which verifies boundaries, types, tests, secret scanning, clean-room installation of all 15 packages, publishes them to npmjs.org in topological order via GitHub Actions OIDC trusted publishing, and creates the GitHub Release from `CHANGELOG.md`.

## License

[MIT](LICENSE)
