# @niwa-labs/niwa-apps

Publishes and hosts versioned interactive web apps directly on the Niwa host.

Apps are static bundles (single HTML files, multi-file static or `.ts`/`.tsx` folders, or folders with sandboxed `workflows/*.ts` scripts) served by `niwa web` under `/a/...` with an automatically injected `window.niwa` bridge, persistent `kv` state (`app:<id>`), persistent binary files (`/api/apps/<id>/files`), and a Cockpit gallery (`/apps`), embedded frame (`/apps/<id>`), and home tiles.

## Actions

- `app.publish` — publish a new immutable sha256-addressed version from `dir`, `file`, or inline `html`, checking and registering any `workflows/*.ts` as `flow.<wf-id>`.
- `app.list` — list published apps (with pinned filter and pagination).
- `app.get` — read active version, workflow map, stored files, version history, and runtime error reports.
- `app.activate` — switch or roll back the active version pointer while preserving `app:<id>` state and files.
- `app.workflow.start` — start a local workflow with its pinned workflow ID and version. Pass `expectedGeneration`, `expectedHead` and `expectedWorkflowVersion` when starting from a rendered release.
- `app.open` — record `app.opened` so an open Cockpit navigates to the app.
- `app.report` — record a client runtime error (`app.reported`).
- `app.remove` — remove an app (`purge: true` also deletes bundle versions, stored files, and `app:<id>` KV keys).

Use `ownerOnly: true` on the first publish to reserve an app for the
authenticated host owner. The catalogue, its counts, direct URLs and the
surface projections respect the restriction even if a delegate can read
other Apps. The setting is fixed for that app and stays in force across
updates and rollbacks. Existing apps and apps published without the setting
retain their usual grants. Audit records for owner-only apps omit display
metadata and report details. These apps can call allowed workflow actions,
but cannot register bundled workflows in the shared workflow catalogue.

An embedding service with an owner connection can publish a private app for
an immutable `audience` of opaque viewer IDs. It must derive `viewerId` from
the authenticated session on the server for every Apps call. Direct delegates
cannot supply the viewer or see these private apps. The literal `owner`
remains reserved for the host owner. Keep personal data out of registered
workflow scripts and their contracts. Private apps cannot install triggers.
Use `createOnly: true` to reserve a new ID even when a pending or removed
app has no active head. For a reviewed release, request the specific
`versionDigest` with `versions: true` using the owner connection.
Pass the exact `version`, `expectedHead`, `expectedPermissions`,
`expectedCapabilities` and `expectedAudience` to `app.approve`. The latter
is the private viewer list, `["owner"]` for owner-only apps or `null` for
shared apps. Approval and rejection check these values under the app lock.

The start action shares the app lock with publishing, approval, activation and
removal. A trusted gateway can also bind a stable `requestId` to a viewer.
An identical retry returns the original run even after a restart. A changed
payload fails. If a launch was reserved and its receipt never arrived, the
gateway must reconcile the original request before attempting another start.
Republishing a purged ID advances the generation even with identical files.
The internal `app.workflow.provenance` read is restricted to the host owner.

## Records

- `app.published`
- `app.activated`
- `app.removed`
- `app.opened`
- `app.reported`
- `app.workflow.requested` records a viewer's reserved launch without raw inputs.
- `app.workflow.started` binds the run to the release, workflow and viewer.

## Examples

Reference apps live in `examples/`:

- `examples/commitments-board` — single-file HTML board over `commitment.*` and `memory.*`.
- `examples/workflow-launcher` — `.tsx` app using shared `react` and `@niwa-labs/niwa/ui-kit` over `workflow.*` and `niwa.state`.
- `examples/pr-review` — app with a bundled sandboxed `workflows/review.ts` over `forge.*`.

## Personal development view

Import developmentApp from @niwa-labs/niwa-apps on a personal test host. Publish
developmentApp() with app.publish, review the exact workflow.runs and
workflow.inspect permissions and approve with expectedHead set to null.
For a managed upgrade pass the last installed digest to developmentApp and
app.approve. Skip removed or user-modified releases. Roll back using
app.activate with the previous version and the expected current head.
The view requires neither Rin nor Astra and is never published on import.

Open /a/development/ as owner. Search considers the latest 80 accessible
runs. The continuous meter shows the exact share of known phases completed.
Without declared phases the view shows step rows without a meter.
A branch never adds a phase. The rows show observed intervals,
available under the interval disclosure on phones. The finished duration ends at
the last visible step. No deadline or percentage is inferred. Partial results
are labelled. The app reads up to four pages, then the exact completed
workflow.check step for its verdict. Other successful scenarios do not imply
a verified change. A commit reported by the script is labelled accordingly.
No raw prompt, argument, result text or transcript is rendered. The app
observes decisions and execution and links to the original entities. It
does not select a strategy, start work or publish changes.

Run bun test packages/apps/test/development.test.ts from the repository root.
It uses a temporary host, registered workflow, two parallel checks, an owner
question and a final workflow.check against independent fixture files.
