# Initiative

A host plugin for work that needs evidence of an outcome. The host supplies
purpose, permitted sources, identity and the verifier. Applications show current
state and cannot authorize work. See [the API](CONTRACT.md) for wire types.

## Install on a test host

Install the timer, requests and source providers first. Put initiative before
workflow when registering its record types as workflow triggers. A host running
the personal Rin composition gets its instance there. A corporate host needs
neither Rin nor personal data.

```ts
import { initiative } from "@niwa-labs/niwa-initiative";
import { TimerFired } from "@niwa-labs/niwa/timer/records";

const owner = { namespace: "fixture", user: "alice" };
const review = initiative({
  resolve(caller, action) {
    if (caller.kind !== "client" || caller.principal?.kind !== "owner") return;
    return owner;
  },
  sources: [{
    type: TimerFired.name,
    map(row) {
      const t = TimerFired.schema.parse(row.data);
      if (t.timer !== "release-check" || t.owner?.kind !== "owner" ||
          t.triggerSource === "manual") return;
      return { ...owner, duty: {
        key: "release:" + t.due, subject: "Stable release",
        expected: "Delivery receipt for the release channel",
        dueAt: t.due + 900000,
      }};
    },
  }],
});
```

This does not create a timer. The recurring timer fixture is in
[test/host.test.ts](test/host.test.ts). No model session is required. The host's
existing workflows can perform the delivery. Keep promises and reminders in
commitments. For liveness use watch.stuck and watch.recovered as source types.
Map only subjects in your authorized workload to a common fact topic, set
resolved on recovery, and never treat recovery as delivery proof.

## Operating rules

- Resolve each action separately and deny unbound callers. Give readers only
  initiative.get and initiative.view. A trusted verifier needs initiative.check.
  Use verify to match receipts against the exact terms. Without it the
  authorized verifier attests the receipt itself. Keep raw journal access
  restricted. Input never supplies user or namespace.
- The durable subscription starts at the current journal head on first install.
  A restart resumes the existing subscription. Use a distinct key per episode
  and keep it stable across duplicate input. New terms require a new key.
  The plugin stores a scoped SQLite projection and emits journal events in the
  same transaction. Timer wakes read current state. Unknown delivery, missing
  proof and a missed deadline raise one attention edge. Only confirmed
  completion or cancellation clears it. A completed key cannot be reused.
- Treat source maps as trusted code. Filter identity and permitted fields
  before returning a signal. A source may return undefined, a duty, a check,
  a fact or a fact alongside a duty. Use onlyIfPresent for closure records
  that also exist for cases outside the tracked set. Limit to 32 source types.
  Avoid mapping every event to a request or a model invocation.
- A fact has a topic, short evidence and optional observed impact or resolved.
  Two independent source types sharing a topic surface a quiet hypothesis.
  Observed impact warrants immediate attention without a causal claim.
  The sample keeps the first and five recent observations, with a journal
  pointer. Up to 64 topics per scope are retained. Closed and quiet topics
  yield to new evidence. If all slots carry harm, a single overflow topic
  collects new alerts until reviewed.
- To propose a recurring duty, attach a rule key to each matching signal and
  configure rules with key, title and authorize(scope). Use a new key for
  changed targets, purpose or rights. Two distinct episodes propose once.
  Only initiative.decide({rule,allow:true}) by a permitted caller enables
  future matching signals. A decline or revocation blocks the rule. The
  authorizer runs again on each event. No grant changes. Optional modules
  duty, reflection, observation and attention can be disabled individually.
  Reflection creates duties and needs duty enabled.
- A configured handoff exposes initiative.delegate and initiative.refresh.
  Reserve the remote key before submit, including on transport failure.
  Reconcile by get only. The default poll interval is 15 minutes. A crash
  before submit may leave an unresolved link. Check the responsible system
  before approving any replacement. Revoked authority stops polling.

## Built-in applications

On an isolated host with Apps use an owner client and
`installInitiativeApps(owner.call.bind(owner), {personal: true})`. Omit personal
on shared hosts. No publication happens on import. The helper lists existing
apps including removed ones. Existing, edited, pending and removed entries
stay untouched unless a known installed active digest matches previous[id].
Store approved digests from installation. Never seed previous from an
arbitrary current head. Publish uses expectedHead. Review pending permissions
and approve each digest explicitly with expectedHead set to the last installed
version or null for a new app. Roll back an active upgrade with
rollbackInitiativeApp(call, release) or app.activate with the predecessor and
expectedHead. A concurrent edit fails the switch. No data migration is needed.

The built-ins use only viewer reads and trusted navigation. Requests are
reviewed outside the iframe. Pinned versions remain read-only. Direct links
under /a/<id>/ and /apps/<id> and the original Cockpit tools remain available.
Inspect app.get with includeReports after opening each version in a browser.
Use bun test packages/initiative scripts/initiative-apps.test.ts for the test
host, approval conflict, rollback, private views and no-spam checks.

## Optional observation and reflection

Without an observer the plugin only runs host-authored rules and groups
evidence. To analyze unfamiliar patterns, attach an observer in the host
composition. See Observation v2 in CONTRACT.md for the typed callbacks.

```ts
import {sessionObserver, type Observer} from "@niwa-labs/niwa-initiative"
import {actionName} from "@niwa-labs/niwa/core"

const observer: Observer = {
  authorize: canReadSource,
  analyze: sessionObserver({
    harness: restrictedHarness,
    cwd: emptyWorkingDirectory,
    call: (name, input) => restrictedClient.call(actionName(name), input),
  }),
}
```

The client must only launch the dedicated harness and ask or end its own
sessions. Use native structured answers, an empty directory, an OS sandbox
and a harness enforcing an empty tool allowlist. The adapter starts idle in
isolated context with no Niwa tools and asks for a closed JSON union. A refusal
or bad answer consumes the attempt. Do not retry with broader grants. Supply
a host-wide limiter around analyze for shared installations. Enrichment must
return authorized text only and recheck all additional sources itself.
All callbacks run in trusted host code. Keep access to the underlying journal,
session prompts and model provider inside the same privacy boundary.

Each scope keeps eight recent normalized samples. A 30-second collection window
begins with new evidence. A rolling hour admits three calls by default.
Reservations commit before the external call. Restart never retries an
uncertain attempt. A later fresh event can open another window. One quiet
lead survives for a day with its evidence and a bounded follow-up context.
Only a later response citing both prior and fresh evidence can confirm or
reject it. Expiry is a timer with no model call. Impact still takes the
immediate path. Confirmation describes an inference, not proof of cause.
Repeated requests must be explicitly classified by the trusted source with
request set to true. A proposal citing at least two such records creates no
work until the owner decides. By default approval sends the displayed terms
through the ordinary duty trigger once. Use a configured rule for recurring authority.
No generated code or app installation is executed by the observer.

## Private reports and generated apps

Enable `generation` when a host has a restricted model session and the Apps
service. Ordinary duties never start a generator. A direct `initiative.generate`
is an assignment to prepare a private draft. An observer can also offer one
through `generation` on a proposal. It needs the usual two independent request
records and an explicit `initiative.decide`. A decision about the proposal
grants neither publication nor additional permissions.

The generators receive the requested outcome, approved field names and a
previous design when revising. The host checks a closed schema, builds the
document, validates data access and compiles the browser script. An optional
pure workflow calculates a total, mean or maximum from supplied group sizes.
Source rows stay out of the model input and the bundle. Keep secrets and raw
personal details out of briefs and labels. Do not send credentials, original
messages, bearer tokens or raw source rows in descriptions.

### Wiring a personal or corporate host

Pass a host-scoped Apps client and a separate sandboxed session client. Bind
the session client to the shared turn, session, rate and timeout controls.
The session must use an empty working directory and enforce an empty tool
allowlist. The Apps client accepts only the four operations in `GenerationOptions`.
Check live permissions within the client on every call. The service must share
the Apps storage directory with Initiative. Use `appsHome` only when Apps
itself has a storage override.

```ts
import {
  initiative, sessionGenerator, type GenerationOptions, type InitiativeOptions,
} from "@niwa-labs/niwa-initiative";

// Both clients are trusted host dependencies. Keep them out of the model session.
type GeneratorHost = Parameters<typeof sessionGenerator>[0];
function personalGeneration(
  session: GeneratorHost,
  apps: GenerationOptions["apps"],
  approve: NonNullable<GenerationOptions["approve"]>,
  authorize: GenerationOptions["authorize"],
): GenerationOptions {
  return { generate: sessionGenerator(session), apps, approve, authorize };
}

function corporateInitiative(
  resolve: InitiativeOptions["resolve"],
  session: GeneratorHost,
  apps: GenerationOptions["apps"],
  authorize: GenerationOptions["authorize"],
  sources: NonNullable<GenerationOptions["sources"]>,
) {
  return initiative({
    resolve,
    generation: {
      generate: sessionGenerator(session), apps, authorize, sources,
      audience: scope => scope.namespace === "org" ? [scope.user] : undefined,
    },
  });
}
```

For Rin, use `fullPersonalInitiative` in the Rin composition. Pass `session`
to the composition and supply `generation` with the host's `authorize`,
`apps` and optional `approve` callbacks. It binds the generator itself. Use
`rin.initiative.request` to obtain the owner's decision on the exact intent.
An approval callback may call only `app.approve` with the provided fixed
arguments and the existing owner authority. Omit it on a corporate host
whose reviewers use a separate Apps approval service.

For a multi-user corporate host, bind `scope.user` to the same opaque user
identifier as the Apps gateway. Reconstruct the active user on each call and
check each source against current directory and project permissions. Supply
safe projection readers that report unavailability explicitly. Filter and sort
the authorized source before paging. The input bound is 20,000 rows. A larger
source fails explicitly. Each response contains up to 500 matches. Continue
with the same snapshot and offset set to nextOffset. Refresh from the start
after a change.
The browser checks every page before displaying totals, then shows 100 rows
at a time. No raw case transcripts or service tokens belong in a projection.
Return an undefined audience on identity failure to block the operation.

Use `resolve(caller, name, input)` to validate the authenticated caller and
the exact intent. Generated pages call only `initiative.dataset`. Workflow
bundles also declare the local workflows capability for the reviewed pure
calculation. A trusted personal agent may request and inspect its own work. Independently guard review,
permission approval and restore. The built-in frontends read the preview.
A general Apps grant must never confer a release decision. Review the
[wire contract](CONTRACT.md) and [host integration tests](../../scripts/initiative-generation.test.ts).

### Delivery follow-up

When `inspect` is configured, an overdue delivery is checked against its
authoritative store and then checked again every `recheckMs` (default 15
minutes) until verified, cancelled or revoked. Absence and transport failure
open at most one attention item. A verified receipt closes it once. The durable
reservation survives restarts. `authorizeDuty(scope,key,operation)` can reserve
trusted-source keys and independently block manual submission or verification.
