import { fileURLToPath } from "node:url";
import { action } from "@niwa-labs/niwa/core";
import type { ActionContext } from "@niwa-labs/niwa/core";
import { BUILTIN_WORKFLOW, plugin } from "@niwa-labs/niwa/plugin";
import { workflowStart } from "@niwa-labs/niwa/workflow/records";
import { Accepted, admit, asCaller, journal, operation, requestFor, reservation } from "./admission.ts";
import { allowedTask, projectsOf } from "./policy.ts";
import type { DevOptions, DevTask } from "./policy.ts";
import { DevRouted, devStart, digest, identity, devRequestRef } from "./records.ts";
import type { DevStarted } from "./records.ts";
import { linkCancellation } from "./lifecycle.ts";
import { registerSteps } from "./steps.ts";

export * from "./records.ts";
export * from "./policy.ts";
export type { VisualScenario, VisualInput } from "./visual.ts";

export function dev(options: DevOptions) {
  const projects = projectsOf(options);
  return plugin("dev", api => {
    api.declare(Accepted, DevRouted);
    api.offer(BUILTIN_WORKFLOW, {
      name: "start",
      description: "Start development and check the agreed result",
      file: fileURLToPath(new URL("./workflows/start.ts", import.meta.url)),
    });
    registerSteps(api, options, projects);
    if (options.projects.some(p => p.pstack || p.procedures?.length || p.session)) linkCancellation(api);
    const pending = new Map<string, { hash: string; promise: Promise<DevStarted> }>();
    async function launch(ref: string, task: DevTask, ctx: ActionContext) {
      let saved = reservation(api, ref);
      if (!saved) {
        const accepted = await admit(api, options, task, projects.get(task.cwd)!, ref, ctx.caller, ctx.signal);
        saved = ctx.db.transaction(tx => {
          const prior = reservation(api, ref);
          if (prior) return prior;
          tx.emit(Accepted, accepted);
          return accepted;
        });
      }
      if (saved.digest !== digest(task) || saved.actor !== identity(ctx.caller))
        throw new Error("DevStart key was used for a different task");
      const { executor, reason, policy, delivery } = saved;
      const previous = requestFor(api, ref);
      const run = previous?.request.run ?? (await api.call(workflowStart, {
        ...saved.builtin,
        args: { ref, task, executor, reason, policy },
        directory: task.cwd,
        label: task.title ?? task.request.replace(/\s+/g," ").slice(0, 100),
        limits: { deadline: options.deadlineMs ?? 24 * 60 * 60_000 },
      }, { operationId: operation(ref), as: asCaller(ctx.caller), signal: ctx.signal })).run;
      const row = requestFor(api, ref);
      if (!row || row.request.run !== run || identity(row.actor) !== saved.actor)
        throw new Error("DevStart could not confirm run identity");
      ctx.db.transaction(tx => {
        if (!journal(api).find({ type: DevRouted.name, field: "ref", equals: ref }).length)
          tx.emit(DevRouted, { ref, run, executor, reason, policy, delivery });
      });
      return { run, executor, reason, policy, delivery, link: "/?tab=work&target=" + encodeURIComponent("niwa://entity/run/" + run) };
    }
    api.action(action(devStart, {
      effect: "record", world: "niwa", recovery: "repeat-with-key",
      async run(input, ctx) {
        const { task } = await allowedTask(projects, options.authorize, ctx.caller, input);
        const ref = devRequestRef(ctx.caller, task.key ?? ctx.operationId);
        const hash = digest(task);
        const flight = pending.get(ref);
        if (flight) {
          if (flight.hash !== hash) throw new Error("DevStart key was used for a different task");
          return flight.promise;
        }
        const promise = launch(ref, task, ctx);
        pending.set(ref, { hash, promise });
        try { return await promise; } finally { pending.delete(ref); }
      },
    }));
  }, { skill: "niwa-dev", summary: "Start development through a policy-bound workflow and follow its verified result" });
}
