# @niwa-labs/apps

Publishes and hosts versioned interactive web apps directly on the Niwa host.

Apps are static bundles (single HTML files, multi-file static or `.ts`/`.tsx` folders, or folders with sandboxed `workflows/*.ts` scripts) served by `niwa web` under `/a/...` with an automatically injected `window.niwa` bridge, persistent `kv` state (`app:<id>`), persistent binary files (`/api/apps/<id>/files`), and a Cockpit gallery (`/apps`), embedded frame (`/apps/<id>`), and home tiles.

## Actions

- `app.publish` — publish a new immutable sha256-addressed version from `dir`, `file`, or inline `html`, checking and registering any `workflows/*.ts` as `flow.<wf-id>`.
- `app.list` — list published apps (with pinned filter and pagination).
- `app.get` — read active version, workflow map, stored files, version history, and runtime error reports.
- `app.activate` — switch or roll back the active version pointer while preserving `app:<id>` state and files.
- `app.open` — record `app.opened` so an open Cockpit navigates to the app.
- `app.report` — record a client runtime error (`app.reported`).
- `app.remove` — remove an app (`purge: true` also deletes bundle versions, stored files, and `app:<id>` KV keys).

## Records

- `app.published`
- `app.activated`
- `app.removed`
- `app.opened`
- `app.reported`

## Examples

Reference apps live in `examples/`:

- `examples/commitments-board` — single-file HTML board over `commitment.*` and `memory.*`.
- `examples/workflow-launcher` — `.tsx` app using shared `react` and `@niwa-labs/ui-kit` over `workflow.*` and `niwa.state`.
- `examples/pr-review` — app with a bundled sandboxed `workflows/review.ts` over `forge.*`.
