# Initiative v1

Import from `@niwa-labs/initiative` in the composition, or its `/records` entry for plugin action refs. Plugin name initiative. Install once after timer and before workflow. No Rin or Astra dependency.

```ts
import { initiative, initiativeApps } from "@niwa-labs/initiative"
import type { Caller, StoredRecord } from "@niwa-labs/core"
type Duty = {key:string,subject:string,expected:string,dueAt?:number}
type Delivery = Duty & {status:"pending"|"waiting"|"attention"|"done"|"cancelled",receipt?:string}
type Scope = {namespace:string,user:string}
type Signal = Scope & {duty:Duty} // normalized trusted journal input
const part = initiative({
  resolve(caller:Caller, action:string): Scope | undefined {
    // Use verified host principal and explicit per-action policy. No anonymous fallback.
    return undefined
  },
  // Optional. Allowlist record types and derive scope from authenticated records only.
  sources: [{type:"example.assigned", map:(row:StoredRecord):Signal|undefined => undefined}],
})
// for a fixture use resolve: () => ({namespace:"fixture",user:"alice"})
// Host call names, inputs and outputs
// initiative.submit(Duty) -> Delivery
// initiative.get({key}) -> Delivery (throws if absent)
// initiative.check({key,status:Delivery["status"]|"unknown",receipt?:string}) -> Delivery
// initiative.view({}) -> {items:Delivery[]} (current viewer only)
// /records exports initiativeSubmit, initiativeGet, initiativeCheck, initiativeView
// initiative.changed record data = Scope & Delivery
const bundles = initiativeApps({personal:false}) // app.publish inputs, no installation on import
```

Namespace and user are nonempty strings up to 128 characters each. Use opaque stable IDs. Distinct scopes never share keys. Reusing a key with changed terms fails. Only trusted verifiers should have check permission. Done requires a nonblank verified receipt. Scope resolution is synchronous and mandatory for all calls, including nested ones. Keep journal access restricted to trusted host components. Never put tokens in inputs or records.

Expose astra_duty_submit(Duty) and astra_duty_get({key}) over authenticated corporate MCP. Derive the person from transport, authorize before calling, return Delivery via structuredContent or JSON text. Key matches ^[A-Za-z0-9._:-]{1,128}$, nonblank subject <=500 and expected <=2000, dueAt safe nonnegative epoch ms. Rin retains a private reference and polls get after uncertainty. Only Astra executes.

Apps IDs initiative-attention, initiative-assigned, initiative-results, initiative-apps. Optional initiative-rin for personal hosts only. Publish explicitly as owner on a fixture, inspect policy before activation, keep default approval and viewer checks. Never overwrite an existing user release. Grant only initiative.view for duty data. Corporate adapters can feed normalized duties via submit/check or trusted sources.

Rin adapter exports callAstra(call, "astra_duty_submit" | "astra_duty_get", duty, signal?) from rin/packages/rin/src/astra-mcp.ts. The trusted call(tool:string,args:Record<string,unknown>,signal?:AbortSignal) returns Promise<unknown>. Both calls require the original duty locally to verify returned terms. Only key is sent to get. No implicit retries. Check and decide are blocked in Apps even with wildcard plugin permissions. Use resolve to deny non-verifiers, plus optional verify(scope,duty,receipt):boolean for local receipt validation.

## Gateway and operator notes

The original duty and MCP interfaces above are unchanged. Extra view fields are
`uncertain: string[]`, `delegated: string[]` (keys), `findings` and `proposals`.
The Attention bundle additionally calls `initiative.inbox({cursor?})` for
`{requests:[{id,title,deadline?}],nextCursor?}`. The host must authorize the
action and the underlying request.open call. The default destination is owner
only for the verified owner. Set `address(caller,scope): Address | undefined`
for your authenticated corporate principal. Bind the addressee from server
identity. A missing binding denies the section.

With createWebHandler, supply a per-viewer `auth.api` enforcing subject grants.
A shared owner connection is unsafe. Return the actual allowed action names in
viewer.actions when supplied. Expose the authenticated GET route
`<base>/a/_/frame/<nonce>` alongside /a/ and /api/app-broker/. It is single-use,
viewer-bound, no-store and sandboxed even outside the trusted iframe. Preserve
response CSP and forward the browser's iframe destination. No frontend shim
or change to window.niwa. app.get with versions and optional versionDigest
must return the selected version's approvalStatus. The host checks approval
again on frame retrieval. app.activate and app.approve now accept optional
expectedHead. Pin the last installed digest on upgrade and rollback.

For work performed by an existing workflow, subscribe to Changed filtered by
status pending. Observe the assigned namespace, user and key and re-check
authorization in the workflow. Record verified completion with initiative.check.
Only the initial submission emits pending. Remote links emit initiative.linked
instead. Optional inspect(scope,duty) reads a receipt at deadline, returns
undefined for known absence, or throws for uncertainty. The synchronous verify
hook can reject proof from either this lookup or check.

The view also includes connections, up to eight quiet leads from shared issue
keys or version strings in different sources and topics. Each has reference
and two evidence strings. Resolving a topic removes it from this comparison.
No actor rights or alert decisions are derived from correlation.

## Observation v2

Optional additive configuration on initiative(). Disabled unless supplied.
All types and the factory are exported from @niwa-labs/initiative.

```ts
type Evidence = { id:string; source:string; topic:string; evidence:string; request?:boolean }
type Scan = { evidence:Evidence[]; prior?:{id:string; claim:string; refs:string[]}; context?:string }
type Verdict =
 | {kind:"quiet"}
 | {kind:"reject"|"confirm"|"suspect"; claim:string; refs:string[]}
 | {kind:"propose"; title:string; expected:string; refs:string[]}
type Observer = {
  authorize:(scope:Scope, source:string, topic:string)=>boolean
  analyze:(scope:Scope, scan:Scan)=>Promise<Verdict>
  enrich?:(scope:Scope, scan:Scan)=>Promise<string>
  coalesceMs?:number; periodMs?:number; maxCalls?:number; ttlMs?:number
}
// InitiativeOptions.observer?: Observer
// A trusted mapper returns {namespace,user,fact:{topic,evidence,request?:true}}.
// Wrap analyze with your host-wide limiter. For Niwa model execution use
// sessionObserver({call, harness, cwd}) returning Observer["analyze"].
// call(name,input) binds session.start, session.ask and session.end on a restricted host.
// harness and cwd are host strings. Never bind a privileged session.
```

authorize is synchronous and fail-closed. It runs per source and topic before
collection, analysis, display and activation. Evidence ids are assigned by
the host from journal sequence. Enrichment runs only for a prior hypothesis.
A second call with new evidence is required for confirmation. Public reads
stay on initiative.view (findings and proposals), decisions on initiative.decide.
A proposal needs two requests. Approval creates one ordinary pending duty
under its exact proposal rule key. No new tool grants, application installation,
model control of routing, or changes to the Astra delegation contract.

## Appearance and receipts

The host sends theme changes on the existing ui.onTheme bridge. Read
window.niwa.ui.theme().resolved on mount and subscribe for changes, or
inherit the CSS tokens without scripting. The embedded host root's data-theme
and the Cockpit preference override defaults. No extra grant is needed.
Local view items may include updatedAt, the journal timestamp for the current
state. It is not a remote delivery timestamp or part of astra_duty_get.
The personal Rin summary additionally reads initiative.view. Development is
separate and excluded from initiativeApps in both modes.
