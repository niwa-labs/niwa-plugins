import { providerWrote } from "@niwa-labs/niwa/core";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { sessionEnd } from "@niwa-labs/niwa/sessions/records";
import { RunFinished, RunPauseRequested, RunRequested, RunSuperseded, workflowCancel } from "@niwa-labs/niwa/workflow/records";
import { identity } from "./records.ts";
import { asCaller, journal, operation, requestFor, reservation } from "./admission.ts";
import { SessionStarted } from "./steps.ts";

/**
 * A pinned playbook or session runs with the original principal's grant, not the
 * dispatcher's grant. Propagate cancellation across those owned resources. The
 * operation receipts fence off unrelated children and user-supplied IDs.
 */
export async function cancelUnfinished(api: PluginApi, run: string) {
  const reader = journal(api);
  const event = reader.find({ type:RunRequested.name, field:"run", equals:run })[0];
  const ref = event && /^dev\/([0-9a-f]{64})\/start\/emit\/1$/.exec(event.id)?.[1];
  if (!ref) return;
  const saved = reservation(api, ref);
  const root = requestFor(api, ref);
  if (!saved || !root || root.request.run !== run ||
      root.request.workflow !== saved.builtin.id || root.request.version !== saved.builtin.version ||
      identity(root.actor) !== saved.actor) return;
  const superseded = reader.find({type:RunSuperseded.name,field:"run",equals:run})[0];
  const finished = reader.find({type:RunFinished.name,field:"run",equals:run})[0];
  const deadline = reader.find({ type:RunPauseRequested.name, field:"run", equals:run }).some(row =>
    providerWrote(row,"workflow") && RunPauseRequested.schema.parse(row.data).kind === "deadline");
  if (!deadline && !(superseded && providerWrote(superseded,"workflow")) &&
    !(finished && providerWrote(finished,"workflow") && RunFinished.schema.parse(finished.data).outcome.status !== "done")) return;
  if (saved.child) {
    const child = requestFor(api, ref, "child");
    if (child && child.request.workflow === saved.child.id && child.request.version === saved.child.version &&
        identity(child.actor) === saved.actor &&
        !reader.find({type: RunFinished.name, field:"run", equals:child.request.run}).length) {
      await api.call(workflowCancel, { run: child.request.run },
        { operationId: operation(ref,"cancel-child"), as: asCaller(root.actor), reason: "Development parent stopped" });
    }
  }
  if (saved.executor === "session" && api.actionMeta(sessionEnd.name)) {
    const started = reader.find({ type: SessionStarted.name, field: "ref", equals: ref })[0];
    if (started && providerWrote(started, "dev")) {
      const { session } = SessionStarted.schema.parse(started.data);
      try {
        await api.call(sessionEnd, { session, reason: "Development parent stopped" },
          { operationId: operation(ref, "cancel-session"), as: asCaller(root.actor) });
      } catch {
        // Session may already have ended before the parent stopped.
      }
    }
  }
}

export function linkCancellation(api: PluginApi) {
  for (const status of ["cancelled","failed"] as const) {
    api.on(RunFinished, { id: "parent-" + status, filter: { "outcome.status":status } }, ({run}) => cancelUnfinished(api,run));
  }
  api.on(RunPauseRequested,{id:"parent-deadline",filter:{kind:"deadline"}},({run})=>cancelUnfinished(api,run));
  api.on(RunSuperseded, {id:"parent-replaced"}, ({run}) => cancelUnfinished(api,run));
}
