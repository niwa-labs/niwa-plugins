import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Caller } from "@niwa-labs/niwa/core";
import type { DevBrief, DevExecutor, Delivery } from "./records.ts";
import { validateScenarios, type VisualScenario } from "./visual.ts";

export type DevTask = DevBrief & { delivery: Delivery };
export interface DevProject {
  /** Exact checkout. A linked checkout must be authorized separately. */
  root: string;
  deliveries: readonly Delivery[];
  session?: { harness: string; profile?: never } | { profile: string; harness?: never };
  /** Pinned project fixtures. A brief can select a name, never a URL, script or file. */
  visuals?: readonly VisualScenario[];
  /** argv only. No command, cwd or credentials from the calling agent. */
  checks?: readonly { cmd: readonly string[]; timeout?: number }[];
  swarm?: { rootPin: { id: string; rev: number }; profile: string };
  pstack?: { host: string; path: string; base: string; worktrees: string };
  /** Bind a reviewed workflow to a project. Match and encode run on the trusted host. */
  procedures?: readonly {
    id: string;
    version: string;
    match: (task: Readonly<DevTask>) => boolean;
    args: (task: Readonly<DevTask>) => unknown;
    independentReview?: boolean;
    multiRepository?: boolean;
  }[];
  supply?: { plugin: string; targets: readonly string[]; pollMs?: number; attempts?: number };
}
export interface DevOptions {
  projects: readonly DevProject[];
  /** Requires explicit opt-in for every caller other than the host and owner. */
  authorize?: (caller: Caller, task: Readonly<DevTask>, project: Readonly<DevProject>) => boolean | Promise<boolean>;
  policy?: {
    id: string;
    /** A policy may choose among admitted executors only. No model is required. */
    select: (context: Readonly<Choice>) => DevExecutor | Promise<DevExecutor>;
  };
  deadlineMs?: number;
}
export interface Choice {
  task: Readonly<DevTask>;
  eligible: readonly DevExecutor[];
  preferred: DevExecutor;
}
export type Pin = { id: string; version: string };
export interface Available {
  session: boolean;
  checks: boolean;
  swarm: boolean;
  pstack?: Pin;
  procedure?: Pin;
  supply: boolean;
}
export type Route = { executor: DevExecutor; reason: string; policy: string };
export function canonical(path: string) {
  if (!isAbsolute(path)) throw new Error("DevStart requires an absolute checkout path");
  const real = realpathSync(path);
  if (!statSync(real).isDirectory()) throw new Error("DevStart checkout is not a directory");
  return real;
}

export function projectsOf(options: DevOptions) {
  const projects = new Map<string, DevProject>();
  if (options.policy && !options.policy.id.trim()) throw new Error("Missing DevStart policy id");
  if (!options.projects.length) throw new Error("DevStart needs at least one approved checkout");
  for (const project of options.projects) {
    const root = canonical(project.root);
    if (projects.has(root)) throw new Error("Duplicate DevStart root " + root);
    if (!project.deliveries.length) throw new Error("No permitted outcomes for " + root);
    for (const check of project.checks ?? []) {
      if (!check.cmd[0]?.trim() || (check.timeout !== undefined &&
          (!Number.isInteger(check.timeout) || check.timeout < 1 || check.timeout > 3_600_000)))
        throw new Error("Invalid DevStart check on " + root);
    }
    validateScenarios(project.visuals ?? []);
    const s = project.supply;
    if (s && (!s.plugin.trim() || !s.targets.length || !Number.isSafeInteger(s.pollMs ?? 1) ||
      (s.pollMs ?? 1) < 1 || !Number.isSafeInteger(s.attempts ?? 1) || (s.attempts ?? 1) < 1 || (s.attempts ?? 1) > 500))
      throw new Error("Invalid DevStart delivery configuration");
    projects.set(root, { ...project, root });
  }
  return projects;
}

export async function allowedTask(
  projects: ReadonlyMap<string, DevProject>, authorize: DevOptions["authorize"], caller: Caller, input: DevBrief,
) {
  const cwd = canonical(input.cwd);
  const delivery = input.delivery ?? (input.kind === "research" ? "research" : "local");
  const task: DevTask = { ...input, cwd, delivery };
  const directories = new Set([cwd, ...(input.repositories ?? []).map(canonical)]);
  if (input.repositories) task.repositories = [...directories].slice(1);
  if (input.kind === "research" && delivery !== "research") throw new Error("Research cannot publish or change the checkout");
  if (caller.kind !== "host" && (caller.kind !== "client" || !caller.principal))
    throw new Error("DevStart needs an authenticated principal");
  const permitted = authorize ?? ((actor: Caller) => actor.kind === "host" || (actor.kind === "client" && actor.principal?.kind === "owner"));
  for (const dir of directories) {
    const p = projects.get(dir);
    if (!p || !p.deliveries.includes(delivery) || !await permitted(caller, task, p))
      throw new Error("DevStart checkout or requested outcome is not authorized");
  }
  const project = projects.get(cwd)!;
  if (task.visual && delivery === "research") throw new Error("Research cannot request a visual scenario");
  if (task.visual && !project.visuals?.some(item => item.id === task.visual)) {
    const ids = project.visuals?.map(item => item.id).join(", ");
    throw new Error(ids ? "Select an approved visual scenario from " + ids : "No visual scenario is configured for this project");
  }
  if (isSupply(delivery)) {
    if (!task.target || !project.supply?.targets.includes(task.target))
      throw new Error("Select an approved delivery target");
  } else if (task.target) throw new Error("Target requires merge, release or deploy");
  return { task, project };
}

export function isSupply(delivery: Delivery): delivery is "merge" | "release" | "deploy" {
  return delivery === "merge" || delivery === "release" || delivery === "deploy";
}

export function playbookOf(task: DevTask) {
  if (task.delivery === "research") return "investigation";
  if (task.delivery === "local" || task.kind === "procedure") return;
  return task.kind === "refactor" ? "refactoring" : task.kind === "bug-fix" ? "bug-fix" : "feature";
}

export function procedureOf(task: DevTask, project: DevProject) {
  const matches = project.procedures?.filter(p => p.match(task)) ?? [];
  if (matches.length > 1) throw new Error("Ambiguous host procedure binding");
  return matches[0];
}

/** No keyword heuristics, implicit PR permission, or downgrade of required review. */
export async function route(
  task: DevTask, project: DevProject, available: Available, policy?: DevOptions["policy"],
  probe?: (executor: DevExecutor) => Promise<string | undefined>,
): Promise<Route> {
  const many = !!task.repositories?.length;
  const research = task.delivery === "research";
  const publish = !research && task.delivery !== "local";
  if (isSupply(task.delivery) && !available.supply) throw new Error("No approved delivery provider for this target");
  const independent = task.independentReview === true;
  const procedure = procedureOf(task, project);
  const eligible: DevExecutor[] = [];
  if (procedure && available.procedure && (!many || procedure.multiRepository) &&
    (!independent || procedure.independentReview)) eligible.push("workflow");
  if (!many && task.kind !== "procedure") {
    if (!publish && !independent && available.session && (research || available.checks)) eligible.push("session");
    if (available.pstack && playbookOf(task) && (!research || !independent)) eligible.push("pstack");
    if (!publish && !research && !independent && available.swarm && task.budget !== "small") eligible.push("swarm");
  }
  if (!eligible.length) {
    const why = many ? "no registered multi-repository procedure" : independent ? "independent review unavailable"
      : task.kind === "procedure" ? "no matching approved procedure"
      : publish ? "no authorized delivery playbook with suitable roles"
      : !research && available.session ? "no configured check for a local change" : "no eligible executor";
    throw new Error("DevStart blocked: " + why);
  }
  const dynamic = task.parallelism === "coordinated" || task.scope === "evolving" ||
    (task.parallelism === "independent" && task.complexity === "hard");
  const preferBook = research && (task.complexity === "hard" || task.risk === "high");
  const first = eligible.includes("workflow") ? "workflow" :
    dynamic && eligible.includes("swarm") ? "swarm" :
    preferBook && eligible.includes("pstack") ? "pstack" : eligible[0]!;
  const admitted: DevExecutor[] = [];
  const failures: string[] = [];
  for (const candidate of [first, ...eligible.filter(item => item !== first)]) {
    // Declared unavailability may remove a candidate. Transport or schema errors
    // must reach the caller instead of silently changing the requested guarantees.
    const unavailable = await probe?.(candidate);
    if (unavailable) failures.push(candidate + ": " + unavailable);
    else {
      admitted.push(candidate);
      if (!policy) break; // Avoid scanning a repository for an unused team on a routine edit.
    }
  }
  if (!admitted.length) throw new Error("DevStart blocked: " + failures.join(", "));
  const preferred = admitted[0]!;
  const selected = admitted.length > 1 && policy
    ? await policy.select({ task, eligible: Object.freeze(admitted), preferred }) : preferred;
  if (!admitted.includes(selected)) throw new Error("Routing policy selected a forbidden executor");
  const reason = selected !== preferred ? "host policy selected an eligible executor"
    : selected === "workflow" ? "matched a pinned project procedure"
    : selected === "session" ? research ? "bounded read-only investigation" : "one executor and project checks"
    : selected === "pstack" ? research ? "investigation with sources" : "verified pull request with separate roles"
    : dynamic ? "coordinator manages changing work streams" : "available team for local work";
  return { executor: selected, reason, policy: policy?.id ?? "default-v1" };
}

export function briefText(task: DevTask) {
  return [
    task.request,
    ...(task.visual ? ["Visual check: " + task.visual + ". Preserve the fixture. The host compares the same view before and after the change."] : []),
    ...(task.constraints ?? []).map(value => "Constraint: " + value),
    ...(task.acceptance ?? []).map(value => "Accept: " + value),
    ...(task.refs ?? []).map(value => "Reference: " + value),
  ].join("\n");
}
