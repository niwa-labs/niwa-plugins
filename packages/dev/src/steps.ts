import { action, actionName, providerWrote, record } from "@niwa-labs/niwa/core";
import type { Caller } from "@niwa-labs/niwa/core";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { procRun } from "@niwa-labs/niwa/proc/records";
import { RunFinished, workflowStart, workflowsOf } from "@niwa-labs/niwa/workflow/records";
import { z } from "zod";
import { cancelUnfinished } from "./lifecycle.ts";
import { capture, Snapshot } from "./visual.ts";
import { admitted, childArgs, journal, operation, provider, requestFor } from "./admission.ts";
import { briefText, isSupply } from "./policy.ts";
import type { DevOptions, DevProject } from "./policy.ts";
import { DeliveryEvidence, DeliveryRef, DevResult } from "./records.ts";

const Ref = z.strictObject({ ref: z.string().regex(/^[a-f0-9]{64}$/) });
const SupplyStarted = record("dev.supply.started", Ref.extend(DeliveryRef.shape), { providerOnly: "dev" });
const nonempty = z.string().trim().min(1);
const revision = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
const verified = z.object({
  status: z.literal("verified"), pr: z.number().int().positive(), head: revision,
  ci: z.literal("green"), summary: nonempty,
  verdicts: z.array(z.object({ covered: z.literal(true) })).min(1),
});
const research = z.object({
  status: z.literal("answered"), answer: z.object({ summary: nonempty, sources: z.array(nonempty).min(1) }),
});
const procedure = z.object({
  status: z.enum(["done","blocked","failed"]), summary: nonempty,
  receipt: nonempty.optional(), evidence: z.array(nonempty).optional(), revision: revision.optional(), pr: nonempty.optional(),
});
type Context = Awaited<ReturnType<typeof admitted>>;

function childResult(api: PluginApi, ctx: Context): DevResult {
  const { task, saved, as } = ctx;
  const { executor, child: pin, ref } = saved;
  const linked = requestFor(api, ref, "child");
  if (!pin || !linked || linked.request.workflow !== pin.id || linked.request.version !== pin.version ||
    linked.request.hash !== pin.version || (linked.actor.kind === "client" ? linked.actor.principal?.id : undefined) !== as?.id)
    throw new Error("Untrusted development child");
  const child = linked.request.run;
  const row = journal(api).find({ type: RunFinished.name, field: "run", equals: child })[0];
  if (!row || !providerWrote(row, "workflow")) throw new Error("Missing child completion");
  const { outcome } = RunFinished.schema.parse(row.data);
  const base = { executor, child, evidence: [String(row.id)] };
  if (outcome.status !== "done") return { ...base, status: "failed", summary: "Child workflow " + outcome.status };
  const result = outcome.result;
  if (executor === "workflow") {
    const parsed = procedure.safeParse(result);
    if (parsed.success && (parsed.data.status !== "done" || parsed.data.receipt)) {
      return { ...base, ...parsed.data, evidence: [...base.evidence, ...(parsed.data.evidence ?? [])] };
    }
    return { ...base, status: "blocked", summary: "Procedure returned no verifiable receipt" };
  }
  if (executor !== "pstack") throw new Error("Unexpected development child");
  if (task.delivery === "research") {
    const answered = research.safeParse(result);
    if (answered.success) return { ...base, status: "done", summary: answered.data.answer.summary,
      receipt: "run:" + child, evidence: [...base.evidence, ...answered.data.answer.sources] };
  } else {
    const delivered = verified.safeParse(result);
    if (delivered.success) return { ...base, status: "done", summary: delivered.data.summary,
      receipt: "run:" + child, pr: String(delivered.data.pr), revision: delivered.data.head };
  }
  const problem = z.object({ why: nonempty.optional(), summary: nonempty.optional() }).safeParse(result);
  return { ...base, status: "blocked", summary: problem.data?.why ?? problem.data?.summary ?? "Playbook could not verify the result" };
}

function supply(api: PluginApi, ctx: Context) {
  const port = provider(api, ctx.project);
  const result = childResult(api, ctx);
  const { delivery, target, cwd, refs } = ctx.task;
  if (!port || !isSupply(delivery) || !target || result.status !== "done" || !result.revision)
    throw new Error("No verified revision or approved delivery provider");
  return { port, delivery, target, cwd, refs, revision: result.revision, pr: result.pr };
}

export function registerSteps(api: PluginApi, options: DevOptions, projects: Map<string, DevProject>) {
  api.declare(SupplyStarted);
  const resolve = (caller: Caller, ref: string) => admitted(api, caller, ref, projects, options.authorize);
  api.action(action("dev.internal.plan", {
    internal: true, description: "Resolve an admitted development workflow in the current host policy",
    input: Ref, output: z.object({
      brief: nonempty, session: z.object({ harness: nonempty.optional(), profile: nonempty.optional() }).optional(),
      checks: z.number(), swarm: z.object({ rootPin: z.object({ id: nonempty, rev: z.number() }), profile: nonempty }).optional(),
      supply: z.object({ attempts: z.number(), pollMs: z.number() }).optional(),
    }),
    effect: "read", recovery: "repeat",
    async run({ ref }, ctx) {
      const { project, task, saved } = await resolve(ctx.caller, ref);
      return {
        brief: briefText(task), session: saved.executor === "session" ? project.session : undefined,
        checks: task.delivery === "local" ? project.checks?.length ?? 0 : 0,
        swarm: saved.executor === "swarm" ? project.swarm : undefined,
        supply: isSupply(task.delivery) ? { attempts: project.supply!.attempts ?? 60, pollMs: project.supply!.pollMs ?? 60_000 } : undefined,
      };
    },
  }));
  api.action(action("dev.internal.capture", {
    internal: true, description: "Read the approved project fixture at a verified stage",
    input: Ref.extend({ phase: z.enum(["before","after"]), revision: revision.optional() }),
    output: Snapshot, effect: "read", recovery: "repeat",
    async run({ ref, phase, revision }, ctx) {
      const { project, task, run } = await resolve(ctx.caller, ref);
      const scenario = project.visuals?.find(item => item.id === task.visual);
      if (!scenario || task.delivery === "research") throw new Error("Unapproved visual capture");
      const image = await capture(scenario, {
        key: ref + "/" + phase, cwd: task.cwd, phase, run, signal: ctx.signal ?? AbortSignal.timeout(60_000),
        ...(revision ? { revision } : {}),
      });
      await resolve(ctx.caller, ref);
      return image;
    },
  }));
  api.action(action("dev.internal.check", {
    internal: true, description: "Run an approved project check in a sandbox and return its journal evidence",
    input: Ref.extend({ index: z.number().int().nonnegative() }),
    output: z.object({ passed: z.boolean(), record: nonempty, summary: nonempty }),
    effect: "write", world: "local", recovery: "repeat-with-key",
    async run({ ref, index }, ctx) {
      const { project, task, saved, as } = await resolve(ctx.caller, ref);
      const check = project.checks?.[index];
      if (!check || saved.executor !== "session" || task.delivery !== "local") throw new Error("Unapproved project check");
      const res = await api.call(procRun, { cmd: [...check.cmd], cwd: task.cwd, timeout: check.timeout ?? 300_000 },
        { as, signal: ctx.signal, operationId: operation(ref, "check/" + index) });
      return { passed: res.outcome === "exited" && res.exit === 0, record: res.record,
        summary: "Check " + (index + 1) + " " + res.outcome + " (" + res.exit + ")" };
    },
  }));
  // Keep the optional plugin out of the stored workflow's static requirements. These
  // nested calls retain this exact run as caller for Swarm's own root + membership checks.
  api.action(action("dev.internal.team", {
    internal: true, description: "Start the permitted team for this project and workflow only",
    input: Ref, output: z.union([z.object({ blocked: nonempty }), z.object({ mission: nonempty, open_board: nonempty })]),
    effect: "write", world: "local", recovery: "repeat-with-key",
    async run({ ref }, ctx) {
      const { project, task, saved } = await resolve(ctx.caller, ref);
      if (saved.executor !== "swarm" || !project.swarm) throw new Error("Unapproved team");
      const spec = { ...project.swarm, autoStartCoordinator: true };
      const check = z.object({ blocking: z.array(nonempty) }).parse(await ctx.step(actionName("swarm.preflight"), spec));
      if (check.blocking.length) return { blocked: check.blocking.join("\n") };
      const started = z.object({ mission: nonempty, open_board: nonempty, state: nonempty.optional() })
        .parse(await ctx.step(actionName("swarm.launch"), { ...spec, goal: briefText(task), key: ref }));
      if (started.state === "manual") return { blocked: "Autonomous supervisor unavailable" };
      return { mission: started.mission, open_board: started.open_board };
    },
  }));
  api.action(action("dev.internal.status", {
    internal: true, description: "Confirm the state of this run's own mission",
    input: Ref.extend({ mission: nonempty }), output: z.object({ state: nonempty, summary: nonempty.optional() }),
    effect: "read", recovery: "repeat",
    async run({ ref, mission }, ctx) {
      const { saved } = await resolve(ctx.caller, ref);
      if (saved.executor !== "swarm") throw new Error("Unapproved team");
      return z.object({ state: nonempty, summary: nonempty.optional() }).parse(await ctx.step(actionName("swarm.status"), { mission }));
    },
  }));
  api.action(action("dev.internal.child", {
    internal: true, description: "Start the pinned host procedure or playbook for the original principal",
    input: Ref, output: z.object({ run: nonempty }), effect: "record", recovery: "repeat-with-key",
    async run({ ref }, ctx) {
      const { saved, task, project, as } = await resolve(ctx.caller, ref);
      const pin = saved.child;
      if (!pin) throw new Error("This executor has no workflow binding");
      const started = requestFor(api, ref, "child");
      if (started) return { run: started.request.run };
      const entry = workflowsOf(journal(api)).find(w => w.id === pin.id);
      if (!entry || entry.latest.version !== pin.version || entry.latest.candidate || entry.latest.broken || entry.latest.superseded)
        throw new Error("Approved child version is unavailable");
      const { run } = await api.call(workflowStart, { ...pin, args: childArgs(task, project, saved.executor),
        directory: task.cwd, label: task.request.replace(/\s+/g, " ").slice(0, 100),
        limits: { deadline: options.deadlineMs ?? 24 * 60 * 60_000 } },
        { operationId: operation(ref, "child"), as, signal: ctx.signal });
      // An owner can stop the parent while registration is in progress.
      const parent = requestFor(api, ref)!;
      await cancelUnfinished(api, parent.request.run);
      return { run };
    },
  }));
  api.action(action("dev.internal.result", {
    internal: true, description: "Validate the child completion against its pinned workflow and outcome",
    input: Ref, output: DevResult, effect: "read", recovery: "repeat",
    async run({ ref }, ctx) { return childResult(api, await resolve(ctx.caller, ref)); },
  }));
  api.action(action("dev.internal.supply", {
    internal: true, description: "Request delivery of a verified child revision through the selected host binding",
    input: Ref, output: DeliveryRef, effect: "write", world: "external", recovery: "repeat-with-key",
    async run({ ref }, ctx) {
      const context = await resolve(ctx.caller, ref);
      const { port, ...data } = supply(api, context);
      const existing = journal(api).find({ type: SupplyStarted.name, field: "ref", equals: ref })[0];
      if (existing) return { reference: SupplyStarted.schema.parse(existing.data).reference };
      const { reference } = await api.call(port.start, { ...data, key: context.task.key ?? ref },
        { as: context.as, signal: ctx.signal, operationId: operation(ref, "delivery") });
      await ctx.emit(SupplyStarted, { ref, reference });
      return { reference };
    },
  }));
  api.action(action("dev.internal.verify", {
    internal: true, description: "Verify the delivered revision and target against the same provider",
    input: Ref, output: DeliveryEvidence, effect: "record", recovery: "repeat",
    async run({ ref }, ctx) {
      const context = await resolve(ctx.caller, ref);
      const { port, delivery, target, cwd, revision } = supply(api, context);
      const row = journal(api).find({ type: SupplyStarted.name, field: "ref", equals: ref })[0];
      if (!row) throw new Error("Delivery has not started");
      const { reference } = SupplyStarted.schema.parse(row.data);
      const result = await api.call(port.verify, { delivery, target, cwd, revision, reference },
        { as: context.as, signal: ctx.signal });
      if (result.status === "verified" && (!result.receipt || result.revision !== revision))
        return { status: "failed" as const, summary: "Delivery receipt missing or verified a different revision" };
      return result;
    },
  }));
}
