import { providerWrote } from "@niwa-labs/niwa/core";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { RunFinished, RunPauseRequested, RunRequested, RunSuperseded, workflowCancel } from "@niwa-labs/niwa/workflow/records";
import { identity } from "./records.ts";
import { asCaller, journal, operation, requestFor, reservation } from "./admission.ts";

/**
 * A pinned playbook runs with the original principal's narrowed grant, not the
 * dispatcher's grant. Propagate cancellation across those two root runs. The
 * operation receipts fence off unrelated children and user-supplied run IDs.
 */
export async function cancelUnfinished(api: PluginApi, run: string) {
  const reader = journal(api);
  const event = reader.find({ type:RunRequested.name, field:"run", equals:run })[0];
  const ref = event && /^dev\/([0-9a-f]{64})\/start\/emit\/1$/.exec(event.id)?.[1];
  if (!ref) return;
  const saved = reservation(api, ref);
  const root = requestFor(api, ref);
  const child = requestFor(api, ref, "child");
  if (!saved?.child || !root || !child || root.request.run !== run ||
      root.request.workflow !== saved.builtin.id || root.request.version !== saved.builtin.version ||
      child.request.workflow !== saved.child.id || child.request.version !== saved.child.version ||
      identity(root.actor) !== saved.actor || identity(child.actor) !== saved.actor) return;
  if (reader.find({type: RunFinished.name, field:"run", equals:child.request.run}).length) return;
  const superseded = reader.find({type:RunSuperseded.name,field:"run",equals:run})[0];
  const finished = reader.find({type:RunFinished.name,field:"run",equals:run})[0];
  const deadline = reader.find({ type:RunPauseRequested.name, field:"run", equals:run }).some(row =>
    providerWrote(row,"workflow") && RunPauseRequested.schema.parse(row.data).kind === "deadline");
  if (!deadline && !(superseded && providerWrote(superseded,"workflow")) &&
    !(finished && providerWrote(finished,"workflow") && RunFinished.schema.parse(finished.data).outcome.status !== "done")) return;
  await api.call(workflowCancel, { run: child.request.run },
    { operationId: operation(ref,"cancel-child"), as: asCaller(root.actor), reason: "Development parent stopped" });
}

export function linkCancellation(api: PluginApi) {
  for (const status of ["cancelled","failed"] as const) {
    api.on(RunFinished, { id: "parent-" + status, filter: { "outcome.status":status } }, ({run}) => cancelUnfinished(api,run));
  }
  api.on(RunPauseRequested,{id:"parent-deadline",filter:{kind:"deadline"}},({run})=>cancelUnfinished(api,run));
  api.on(RunSuperseded, {id:"parent-replaced"}, ({run}) => cancelUnfinished(api,run));
}
