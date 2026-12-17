import { actionName, fillRule, isRuleTemplate, providerWrote, record, recordId, runIdOfPrincipal, ValidationError } from "@niwa-labs/niwa/core";
import type { Caller, OperationId, Principal } from "@niwa-labs/niwa/core";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { harnessList, sessionOverview } from "@niwa-labs/niwa/sessions/records";
import { awaitWorkflowCatalog, RunFinished, RunRequested, RunSuperseded, storedEntry } from "@niwa-labs/niwa/workflow/records";
import { z } from "zod";
import { digest, identity, DELIVERY, DevBrief, DevExecutor, Delivery } from "./records.ts";
import { allowedTask, briefText, playbookOf, procedureOf, route } from "./policy.ts";
import type { DevOptions, DevProject, DevTask, Pin } from "./policy.ts";

import { fileTarget } from "@niwa-labs/niwa/proc/records";

const text = z.string().min(1);
const pin = z.strictObject({ id: text, version: text });
export const Admission = z.strictObject({
  ref: text, digest: text, actor: text, project: text, builtin: pin,
  executor: DevExecutor, reason: text, policy: text, delivery: Delivery,
  child: pin.optional(),
});
export type Admission = z.infer<typeof Admission>;
export const Accepted = record("dev.accepted", Admission, { providerOnly: "dev" });
export const operation = (ref: string, part = "start") => ("dev/" + ref + "/" + part) as OperationId;
export function asCaller(caller: Caller): Principal | undefined {
  if (caller.kind === "host") return;
  if (caller.kind !== "client" || !caller.principal) throw new Error("Missing DevStart principal");
  return caller.principal;
}
export function journal(api: PluginApi) {
  const reader = api.journal?.();
  if (!reader) throw new Error("DevStart requires the workflow journal");
  return reader;
}
export function reservation(api: PluginApi, ref: string) {
  const row = journal(api).find({ type: Accepted.name, field: "ref", equals: ref })[0];
  return row && providerWrote(row, "dev") ? Accepted.schema.parse(row.data) : undefined;
}
export function requestFor(api: PluginApi, ref: string, part = "start") {
  const row = journal(api).get(recordId(operation(ref, part) + "/emit/1"));
  if (row === undefined) return;
  if (row.type !== RunRequested.name || !providerWrote(row, "workflow")) throw new Error("Invalid DevStart run receipt");
  return { request: RunRequested.schema.parse(row.data), actor: row.actor };
}
export function provider(api: PluginApi, project: DevProject) {
  const list = api.offers(DELIVERY).filter(one => one.plugin === project.supply?.plugin);
  if (list.length > 1) throw new Error("Ambiguous delivery provider");
  const port = list[0]?.value;
  return port && api.actionMeta(port.start.name) && api.actionMeta(port.verify.name) ? port : undefined;
}

export function childArgs(task: DevTask, project: DevProject, executor: string) {
  if (executor === "workflow") {
    const chosen = procedureOf(task, project);
    if (!chosen) throw new Error("DevStart procedure binding was revoked");
    return chosen.args(task);
  }
  if (executor === "pstack") {
    const p = project.pstack!;
    return { task: briefText(task), repo: { host: p.host, path: p.path, local: task.cwd },
      base: p.base, worktrees: p.worktrees, complexity: task.complexity, risk: task.risk, budget: task.budget };
  }
  return null;
}
function fingerprint(project: DevProject, task: DevTask, selected: string) {
  return digest([project, childArgs(task, project, selected)]);
}
export async function admit(
  api: PluginApi, options: DevOptions, task: DevTask, project: DevProject, ref: string, caller: Caller, signal?: AbortSignal,
): Promise<Admission> {
  const playbook = playbookOf(task);
  const catalog = await awaitWorkflowCatalog(journal(api), [
    { plugin: "dev", name: "start" },
    ...(project.pstack && playbook ? [{ plugin: "pstack", name: playbook }] : []),
  ], { signal });
  const permitted = (uses: readonly string[], args: unknown) =>
    !("refused" in api.narrow(caller, uses.map(mask=>isRuleTemplate(mask)?fillRule(mask,args):mask)));

  function lookup(plugin: string, name: string) {
    const item = catalog.find(item => item.builtin?.plugin === plugin && item.builtin.name === name);
    if (item && !item.latest.broken && !item.latest.candidate && !item.latest.superseded) {
      return { id: item.id, version: item.latest.version };
    }
  }
  const builtin = lookup("dev", "start");
  if (!builtin) throw new Error("DevStart builtin is unavailable. " + (catalog.find(one => one.builtin?.plugin === "dev")?.latest.broken ?? "Check workflow registration"));
  const installed = (name: string) => !!api.actionMeta(name);
  const binding = procedureOf(task, project);
  let procedure: Pin | undefined;
  if (binding) {
    const registered = catalog.find(one => one.id === binding.id);
    if (!registered || registered.builtin?.plugin === "dev" || registered.latest.version !== binding.version ||
        registered.latest.candidate || registered.latest.superseded || registered.latest.broken)
      throw new Error("Project procedure is missing, recursive or no longer active at its approved version");
    procedure = { id: binding.id, version: binding.version };
  }
  let session = !!project.session && installed("session.start") && installed("session.ask") && installed("session.end");
  if (session && project.session?.harness && installed("harness.list")) {
    const name = project.session.harness;
    session = (await api.call(harnessList, { name, limit: 100 })).items.some(h => h.name === name);
  }
  if (session && project.session?.profile) {
    const name = project.session.profile;
    session = installed("session.overview") && (await api.call(sessionOverview, {})).profiles.some(p=>p.name===name);
  }
  const pstack = project.pstack && playbook && installed("pstack.seat") && briefText(task).length <= 4000
    ? lookup("pstack", playbook) : undefined;
  const swarm = !!project.swarm && ["swarm.preflight","swarm.launch","swarm.status"].every(installed) &&
    briefText(task).length <= 8192;
  const selected = await route(task, project, {
    session, swarm, checks: !!project.checks?.length && installed("proc.run") && permitted(["proc.run@" + fileTarget(task.cwd)], task),
    pstack, procedure, supply: !!provider(api, project),
  }, options.policy, async executor => {
    const child = executor === "pstack" ? pstack : executor === "workflow" ? procedure : undefined;
    if (child) {
      const registered = catalog.find(w => w.id === child.id)!;
      if (!permitted(registered.latest.uses, childArgs(task, project, executor)))
        return "The caller cannot delegate this playbook's permissions";
    }
    if (executor === "session" && !permitted(["session.start", "session.ask", "session.end"], task))
      return "Session permissions unavailable";
    if (executor === "swarm") {
      const spec = { ...project.swarm, autoStartCoordinator: true, devStartRoot: task.cwd };
      if (!permitted(["swarm.preflight"], spec)) return "Swarm preflight not permitted";
      let raw: unknown;
      try {
        raw = await api.call(
          actionName("swarm.preflight"), spec, { as: asCaller(caller), signal },
        );
      } catch (error) {
        if (signal?.aborted || error instanceof ValidationError) throw error;
        return error instanceof Error && error.message.trim() ? error.message : "Swarm preflight unavailable";
      }
      const parsed = z.object({ blocking: z.array(text) }).safeParse(raw);
      if (!parsed.success) return "Swarm preflight returned an invalid response";
      if (parsed.data.blocking.length) return parsed.data.blocking.join(", ");
    }
    if (executor === "pstack") {
      if (!installed("pstack.preflight")) return "Install P-Stack with role preflight support";
      let raw: unknown;
      try {
        // pstack.preflight is an internal read-only readiness probe; caller execution permissions
        // were already verified against the playbook's `uses` above and are enforced at launch.
        raw = await api.call(actionName("pstack.preflight"), {
          playbook, complexity: task.complexity, risk: task.risk, budget: task.budget,
          independent: !!task.independentReview, forge: project.pstack?.host,
        }, { signal });
      } catch (error) {
        if (signal?.aborted || error instanceof ValidationError) throw error;
        return error instanceof Error && error.message.trim() ? error.message : "P-Stack preflight unavailable";
      }
      const parsed = z.union([
        z.strictObject({ available: z.literal(true) }),
        z.strictObject({ available: z.literal(false), reason: text }),
      ]).parse(raw);
      if (!parsed.available) return parsed.reason;
    }
    return undefined;
  });
  const child = selected.executor === "pstack" ? pstack : selected.executor === "workflow" ? procedure : undefined;
  return Admission.parse({
    ref, digest: digest(task), actor: identity(caller), builtin, delivery: task.delivery, ...selected,
    project: fingerprint(project, task, selected.executor),
    child,
  });
}

/** Only the originally admitted run may invoke private actions, even if a caller can start a builtin directly. */
export async function admitted(
  api: PluginApi, caller: Caller, ref: string, projects: Map<string, DevProject>, authorize: DevOptions["authorize"],
) {
  const run = caller.kind === "client" && caller.principal?.kind === "run" && runIdOfPrincipal(caller.principal.id);
  const saved = reservation(api, ref);
  const root = requestFor(api, ref);
  if (!run || !saved || !root) throw new Error("DevStart admission required");
  const r = root.request;
  if (r.run !== run || r.workflow !== saved.builtin.id || r.version !== saved.builtin.version ||
      r.hash !== r.version || r.file !== storedEntry(api.home(), r.workflow, r.version) ||
      identity(root.actor) !== saved.actor || r.resumedFrom || r.continuedFrom ||
      [RunFinished, RunSuperseded].some(t => journal(api).find({ type: t.name, field: "run", equals: run }).length))
    throw new Error("DevStart run is not authorized");
  const args = z.object({ ref: z.literal(ref), task: DevBrief }).parse(r.args);
  const { task, project } = await allowedTask(projects, authorize, root.actor, args.task);
  if (digest(task) !== saved.digest || fingerprint(project, task, saved.executor) !== saved.project)
    throw new Error("DevStart task or approved project binding changed");
  return { saved, task, project, run, as: asCaller(root.actor) };
}
