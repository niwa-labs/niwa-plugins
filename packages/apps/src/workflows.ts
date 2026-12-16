/**
 * Workflow discovery, atomic pre-publish validation (`workflow.check`),
 * and immutable prepared registrations (`workflow.register` without mutating live bindings)
 * for generation-atomic Niwa App releases (Astra §2.7).
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { and, eq } from "drizzle-orm";

import { EntityDescription, DESCRIPTION_MAX, DESCRIPTION_MIN } from "@niwa-labs/niwa/core";
import type { ActionContext } from "@niwa-labs/niwa/core";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import { workflowCheck, workflowGet, workflowRegister } from "@niwa-labs/niwa/workflow/records";

import { appWorkflowArtifactsTable } from "./db.ts";
import { AppRefusal, AppWorkflowCheckError } from "./errors.ts";
import type { AppWorkflowCheckReport, AppWorkflowDiagnosticItem } from "./errors.ts";
import type { AppId, AppTriggerSpec, AppWorkflowBinding } from "./records.ts";

/** One workflow script discovered under `workflows/*.ts` inside a bundle. */
export interface DiscoveredWorkflow {
  /** Filename stem (`review` for `workflows/review.ts`). */
  readonly name: string;
  /** Relative bundle path (`workflows/review.ts`). */
  readonly relPath: string;
  /** Content sha256 hex of this workflow script. */
  readonly scriptHash: string;
}

const WORKFLOW_FILE_RE = /^workflows\/([^/]+)\.ts$/;
const HELPER_CODE_EXTS = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"]);

/**
 * Discover top-level `workflows/*.ts` scripts inside a bundle.
 * Excludes type declarations (`*.d.ts`), tests (`*.test.ts`, `*.spec.ts`), and private helpers (`_*.ts`).
 *
 * Computes a transitive `scriptHash` incorporating the entry script plus all local code helper files
 * (e.g. `workflows/_*.ts`, `workflows/lib/*.ts`, shared non-manifest `.ts`/`.js`/`.json` helpers), so
 * modifying a helper always produces a distinct immutable workflow artifact while HTML-only edits reuse
 * the existing immutable workflow registration.
 */
export function discoverBundleWorkflows(files: ReadonlyMap<string, Buffer>): DiscoveredWorkflow[] {
  const topLevelWorkflows = new Set<string>();
  for (const relPath of files.keys()) {
    if (relPath.endsWith(".d.ts") || relPath.endsWith(".test.ts") || relPath.endsWith(".spec.ts")) continue;
    const match = WORKFLOW_FILE_RE.exec(relPath);
    if (match === null) continue;
    const name = match[1] ?? "";
    if (name.length > 0 && !name.startsWith("_")) {
      topLevelWorkflows.add(relPath);
    }
  }

  // Collect sorted helper code files that any workflow script may import locally.
  const helperPaths: string[] = [];
  for (const relPath of files.keys()) {
    if (relPath === "app.json" || topLevelWorkflows.has(relPath)) continue;
    if (relPath.endsWith(".d.ts") || relPath.endsWith(".test.ts") || relPath.endsWith(".spec.ts")) continue;
    const dot = relPath.lastIndexOf(".");
    const ext = dot >= 0 ? relPath.slice(dot).toLowerCase() : "";
    if (HELPER_CODE_EXTS.has(ext)) {
      helperPaths.push(relPath);
    }
  }
  helperPaths.sort();

  const found: DiscoveredWorkflow[] = [];
  for (const relPath of [...topLevelWorkflows].sort()) {
    const match = WORKFLOW_FILE_RE.exec(relPath)!;
    const name = match[1]!;
    const bytes = files.get(relPath)!;
    const hasher = createHash("sha256");
    hasher.update(`entry:${relPath}\0`);
    hasher.update(bytes);
    for (const helperPath of helperPaths) {
      hasher.update(`\0helper:${helperPath}\0`);
      hasher.update(files.get(helperPath)!);
    }
    found.push({ name, relPath, scriptHash: hasher.digest("hex") });
  }
  found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return found;
}

/** Assign canonical stable trigger IDs to triggers that omit `id`. */
export function normalizeTriggers(triggers: readonly AppTriggerSpec[] | undefined): AppTriggerSpec[] {
  if (triggers === undefined || triggers.length === 0) return [];
  const usedIds = new Set<string>();
  return triggers.map((spec, idx) => {
    const baseId = spec.id ?? `${spec.workflow}:${spec.every !== undefined ? `every-${String(spec.every)}` : `on-${String(idx)}`}`;
    if (usedIds.has(baseId)) {
      throw new AppRefusal("invalid-trigger", `duplicate trigger id "${baseId}" in app.json`);
    }
    usedIds.add(baseId);
    return { ...spec, id: baseId };
  });
}

/** Validate `app.json` trigger declarations against the discovered bundle workflows. */
export function validateTriggers(
  workflows: readonly DiscoveredWorkflow[],
  triggers: readonly AppTriggerSpec[] | undefined,
): AppTriggerSpec[] {
  if (triggers === undefined || triggers.length === 0) return [];
  const known = new Set(workflows.map((wf) => wf.name));
  for (const trigger of triggers) {
    if (!known.has(trigger.workflow)) {
      throw new AppRefusal(
        "invalid-trigger",
        `app.json trigger references unknown workflow "${trigger.workflow}" (expected workflows/${trigger.workflow}.ts)`,
      );
    }
  }
  return normalizeTriggers(triggers);
}

/**
 * Atomically check EVERY workflow script via `workflow.check` before committing or moving head.
 */
export async function checkBundleWorkflows(
  ctx: ActionContext,
  stageDir: string,
  workflows: readonly DiscoveredWorkflow[],
  triggers: readonly AppTriggerSpec[] | undefined,
): Promise<{ readonly reports: AppWorkflowCheckReport[]; readonly normalizedTriggers: AppTriggerSpec[] }> {
  const normalizedTriggers = validateTriggers(workflows, triggers);
  if (workflows.length === 0) return { reports: [], normalizedTriggers };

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

      let cursor = first.hasMore && !ok ? first.nextCursor : undefined;
      while (cursor !== undefined) {
        const next = await ctx.step(workflowCheck, { file: filePath, section: "errors", limit: 100, cursor });
        if (next.errors !== undefined) errors.push(...next.errors);
        errorsTotal = next.errorsTotal ?? errorsTotal;
        cursor = next.hasMore ? next.nextCursor : undefined;
      }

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

  return { reports, normalizedTriggers };
}

/**
 * Prepare IMMUTABLE workflow registrations for a release BEFORE the atomic generation commit.
 *
 * Key safety guarantee (Astra §2.7 item 3):
 * - NEVER mutates an existing live `wf-...` id before commit!
 * - Each distinct `(appId, scriptHash)` is registered once as its own immutable `(workflowId, workflowVersion)`.
 * - Prepared registrations do NOT install triggers or run by themselves; only the committed
 *   generation pointer activates them atomically.
 * - Rolling back to an earlier release via `app.activate` automatically re-binds the exact prior
 *   immutable `(workflowId, workflowVersion)` without code drift.
 */
export async function prepareReleaseWorkflows(
  ctx: ActionContext,
  db: PluginDb,
  args: {
    readonly appId: AppId;
    readonly versionDir: string;
    readonly workflows: readonly DiscoveredWorkflow[];
    readonly now: number;
  },
): Promise<{
  readonly workflowsMap: Record<string, string>;
  readonly workflowBindings: Record<string, AppWorkflowBinding>;
}> {
  const { appId, versionDir, workflows, now } = args;
  const workflowsMap: Record<string, string> = {};
  const workflowBindings: Record<string, AppWorkflowBinding> = {};

  for (const wf of workflows) {
    const cached = db.client
      .select()
      .from(appWorkflowArtifactsTable)
      .where(
        and(
          eq(appWorkflowArtifactsTable.appId, String(appId)),
          eq(appWorkflowArtifactsTable.scriptHash, wf.scriptHash),
        ),
      )
      .get();

    let workflowId: string;
    let workflowVersion: string;

    let reusable = false;
    if (cached !== undefined) {
      const checkOutcome = await ctx.step.outcome(workflowGet, {
        id: cached.workflowId as never,
        version: cached.workflowVersion as never,
      });
      reusable = checkOutcome.status === "completed";
    }

    if (reusable && cached !== undefined) {
      workflowId = cached.workflowId;
      workflowVersion = cached.workflowVersion;
    } else {
      const scriptPath = join(versionDir, wf.relPath);
      const registered = await ctx.step(workflowRegister, { file: scriptPath });
      workflowId = String(registered.id);
      workflowVersion = String(registered.version);

      db.client
        .insert(appWorkflowArtifactsTable)
        .values({
          appId: String(appId),
          scriptHash: wf.scriptHash,
          workflowId,
          workflowVersion,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: [appWorkflowArtifactsTable.appId, appWorkflowArtifactsTable.scriptHash],
          set: { workflowId, workflowVersion },
        })
        .run();
    }

    workflowsMap[wf.name] = workflowId;
    workflowBindings[wf.name] = {
      workflowId,
      workflowVersion,
      relPath: wf.relPath,
      scriptHash: wf.scriptHash,
    };
  }

  return { workflowsMap, workflowBindings };
}

/**
 * Verify that every workflow binding of a target release is still available in the host workflow registry
 * before `app.activate` switches to it, re-registering from the immutable stored bundle if needed.
 */
export async function ensureReleaseWorkflowsReady(
  ctx: ActionContext,
  db: PluginDb,
  args: {
    readonly appId: AppId;
    readonly versionDir: string;
    readonly bindings: Readonly<Record<string, AppWorkflowBinding>>;
    readonly now: number;
  },
): Promise<Record<string, AppWorkflowBinding>> {
  const { appId, versionDir, bindings, now } = args;
  const verified: Record<string, AppWorkflowBinding> = {};

  for (const [name, binding] of Object.entries(bindings)) {
    const check = await ctx.step.outcome(workflowGet, {
      id: binding.workflowId as never,
      ...(binding.workflowVersion === undefined ? {} : { version: binding.workflowVersion as never }),
    });
    if (check.status === "completed") {
      verified[name] = binding;
      continue;
    }
    const relPath = binding.relPath ?? `workflows/${name}.ts`;
    const scriptPath = join(versionDir, relPath);
    if (!existsSync(scriptPath)) {
      throw new AppRefusal(
        "corrupt-version",
        `workflow file "${relPath}" is missing for app "${String(appId)}"; cannot activate this release`,
      );
    }
    const scriptHash = createHash("sha256").update(readFileSync(scriptPath)).digest("hex");
    const registered = await ctx.step(workflowRegister, { file: scriptPath });
    const workflowId = String(registered.id);
    const workflowVersion = String(registered.version);

    db.client
      .insert(appWorkflowArtifactsTable)
      .values({
        appId: String(appId),
        scriptHash,
        workflowId,
        workflowVersion,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: [appWorkflowArtifactsTable.appId, appWorkflowArtifactsTable.scriptHash],
        set: { workflowId, workflowVersion },
      })
      .run();

    verified[name] = { workflowId, workflowVersion, relPath, scriptHash };
  }

  return verified;
}
