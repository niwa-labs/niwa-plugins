/**
 * Workflow discovery, atomic pre-publish validation, registration (`workflow.register`),
 * and trigger subscription management (`workflow.install` / `workflow.uninstall`) for Niwa Apps.
 */

import { join } from "node:path";

import { EntityDescription, DESCRIPTION_MAX, DESCRIPTION_MIN } from "@niwa-labs/core";
import type { ActionContext } from "@niwa-labs/core";
import { workflowCheck, workflowInstall, workflowRegister, workflowUninstall } from "@niwa-labs/workflow/records";

import { AppRefusal, AppWorkflowCheckError } from "./errors.ts";
import type { AppWorkflowCheckReport, AppWorkflowDiagnosticItem } from "./errors.ts";
import type { AppId, AppTriggerSpec } from "./records.ts";

/** One workflow script discovered under `workflows/*.ts` inside a bundle. */
export interface DiscoveredWorkflow {
  /** Filename stem (`review` for `workflows/review.ts`). */
  readonly name: string;
  /** Relative bundle path (`workflows/review.ts`). */
  readonly relPath: string;
}

/** Existing workflow binding stored in SQLite `app_workflows`. */
export interface ExistingWorkflowBinding {
  readonly workflowId: string;
  readonly installationId: string | null;
}

/** Registered workflow binding returned after publish registration. */
export interface RegisteredWorkflowBinding {
  readonly name: string;
  readonly workflowId: string;
  readonly installationId?: string;
}

const WORKFLOW_FILE_RE = /^workflows\/([^/]+)\.ts$/;

/**
 * Discover top-level `workflows/*.ts` scripts inside a bundle.
 * Excludes type declarations (`*.d.ts`), tests (`*.test.ts`, `*.spec.ts`), and private helpers (`_*.ts`).
 */
export function discoverBundleWorkflows(files: ReadonlyMap<string, Buffer>): DiscoveredWorkflow[] {
  const found: DiscoveredWorkflow[] = [];
  for (const relPath of files.keys()) {
    if (relPath.endsWith(".d.ts") || relPath.endsWith(".test.ts") || relPath.endsWith(".spec.ts")) continue;
    const match = WORKFLOW_FILE_RE.exec(relPath);
    if (match === null) continue;
    const name = match[1] ?? "";
    if (name.length === 0 || name.startsWith("_")) continue;
    found.push({ name, relPath });
  }
  found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return found;
}

/** Validate `app.json` trigger declarations against the discovered bundle workflows. */
export function validateTriggers(
  workflows: readonly DiscoveredWorkflow[],
  triggers: readonly AppTriggerSpec[] | undefined,
): void {
  if (triggers === undefined || triggers.length === 0) return;
  const known = new Set(workflows.map((wf) => wf.name));
  const seen = new Set<string>();
  for (const trigger of triggers) {
    if (!known.has(trigger.workflow)) {
      throw new AppRefusal(
        "invalid-trigger",
        `app.json trigger references unknown workflow "${trigger.workflow}" (expected workflows/${trigger.workflow}.ts)`,
      );
    }
    if (seen.has(trigger.workflow)) {
      throw new AppRefusal("invalid-trigger", `app.json declares duplicate trigger entry for workflow "${trigger.workflow}"`);
    }
    seen.add(trigger.workflow);
  }
}

/**
 * Atomically check EVERY workflow script via `workflow.check` before moving the active head pointer
 * or registering any workflow. Throws `AppWorkflowCheckError` with full diagnostics if any fails.
 */
export async function checkBundleWorkflows(
  ctx: ActionContext,
  stageDir: string,
  workflows: readonly DiscoveredWorkflow[],
  triggers: readonly AppTriggerSpec[] | undefined,
): Promise<AppWorkflowCheckReport[]> {
  validateTriggers(workflows, triggers);
  if (workflows.length === 0) return [];

  const reports: AppWorkflowCheckReport[] = [];

  for (const wf of workflows) {
    const filePath = join(stageDir, wf.relPath);
    const errors: AppWorkflowDiagnosticItem[] = [];
    const warnings: AppWorkflowDiagnosticItem[] = [];
    let errorsTotal = 0;
    let warningsTotal = 0;
    let ok = false;
    let description: string | undefined;

    try {
      const first = await ctx.step(workflowCheck, { file: filePath, limit: 100 });
      ok = first.ok;
      description = first.description;
      if (first.errors !== undefined) errors.push(...first.errors);
      errorsTotal = first.errorsTotal ?? errors.length;
      if (first.warnings !== undefined) warnings.push(...first.warnings);
      warningsTotal = first.warningsTotal ?? warnings.length;

      // Paginate any remaining error diagnostics so nothing is silently dropped.
      let cursor = first.hasMore && !ok ? first.nextCursor : undefined;
      while (cursor !== undefined) {
        const next = await ctx.step(workflowCheck, { file: filePath, section: "errors", limit: 100, cursor });
        if (next.errors !== undefined) errors.push(...next.errors);
        errorsTotal = next.errorsTotal ?? errorsTotal;
        cursor = next.hasMore ? next.nextCursor : undefined;
      }

      // `workflow.register` requires a valid single-line EntityDescription (3..60 chars).
      if (ok && !EntityDescription.safeParse(description).success) {
        ok = false;
        errors.push({
          file: wf.relPath,
          line: 1,
          column: 1,
          code: "no-description",
          message: `a registered workflow must declare workflow({ description }) with ${String(DESCRIPTION_MIN)} to ${String(DESCRIPTION_MAX)} characters on one line`,
        });
        errorsTotal += 1;
      }
    } catch (error) {
      ok = false;
      errors.push({
        file: wf.relPath,
        line: 0,
        column: 0,
        code: "check-failed",
        message: error instanceof Error ? error.message : String(error),
      });
      errorsTotal = errors.length;
    }

    reports.push({
      name: wf.name,
      file: wf.relPath,
      ok,
      errors,
      errorsTotal,
      warnings,
      warningsTotal,
    });
  }

  if (reports.some((report) => !report.ok)) {
    throw new AppWorkflowCheckError(reports);
  }

  return reports;
}

/**
 * Register every checked workflow script from the committed bundle directory, preserving existing
 * `wf-...` ids per `(app_id, name)`, and sync optional `app.json` trigger installations.
 */
export async function registerBundleWorkflows(
  ctx: ActionContext,
  args: {
    readonly appId: AppId;
    readonly versionDir: string;
    readonly workflows: readonly DiscoveredWorkflow[];
    readonly triggers?: readonly AppTriggerSpec[];
    readonly existing: ReadonlyMap<string, ExistingWorkflowBinding>;
  },
): Promise<{
  readonly workflowsMap: Record<string, string>;
  readonly bindings: RegisteredWorkflowBinding[];
}> {
  const { versionDir, workflows, triggers, existing } = args;
  const triggerByWorkflow = new Map((triggers ?? []).map((spec) => [spec.workflow, spec] as const));
  const workflowsMap: Record<string, string> = {};
  const bindings: RegisteredWorkflowBinding[] = [];
  const nextNames = new Set(workflows.map((wf) => wf.name));

  for (const wf of workflows) {
    const prev = existing.get(wf.name);
    const scriptPath = join(versionDir, wf.relPath);
    const registered = await ctx.step(workflowRegister, {
      file: scriptPath,
      ...(prev === undefined ? {} : { id: prev.workflowId as never }),
    });

    const wfId = String(registered.id);
    workflowsMap[wf.name] = wfId;

    let installationId: string | undefined;
    const triggerSpec = triggerByWorkflow.get(wf.name);

    if (triggerSpec !== undefined) {
      if (prev?.installationId && !registered.added) {
        installationId = prev.installationId;
      } else {
        if (prev?.installationId) {
          await tryUninstall(ctx, prev.installationId);
        }
        const installed = await ctx.step(workflowInstall, {
          id: wfId as never,
          description: registered.description,
        });
        installationId = String(installed.id);
      }
    } else if (prev?.installationId) {
      await tryUninstall(ctx, prev.installationId);
    }

    bindings.push({
      name: wf.name,
      workflowId: wfId,
      ...(installationId === undefined ? {} : { installationId }),
    });
  }

  // Uninstall any stale trigger installations for workflows removed from this bundle.
  for (const [oldName, oldBinding] of existing) {
    if (!nextNames.has(oldName) && oldBinding.installationId !== null) {
      await tryUninstall(ctx, oldBinding.installationId);
    }
  }

  return { workflowsMap, bindings };
}

/** Uninstall all recorded workflow trigger installations owned by an app. */
export async function uninstallAppTriggers(
  ctx: ActionContext,
  existing: Iterable<ExistingWorkflowBinding>,
): Promise<number> {
  let count = 0;
  for (const binding of existing) {
    if (binding.installationId === null) continue;
    if (await tryUninstall(ctx, binding.installationId)) {
      count += 1;
    }
  }
  return count;
}

async function tryUninstall(ctx: ActionContext, installationId: string): Promise<boolean> {
  const outcome = await ctx.step.outcome(workflowUninstall, { id: installationId as never });
  return outcome.status === "completed";
}
