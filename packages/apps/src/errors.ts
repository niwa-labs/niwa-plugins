/**
 * Structured catchable error types raised by `@niwa-labs/niwa-apps`.
 */

import { CatchableError } from "@niwa-labs/niwa/core";

/** Machine-readable refusal codes for `@niwa-labs/niwa-apps`. */
export type AppRefusalCode =
  | "unknown-app"
  | "unknown-version"
  | "removed"
  | "missing-source"
  | "invalid-source"
  | "empty-bundle"
  | "symlink-escape"
  | "duplicate-normalized-path"
  | "bundle-too-large"
  | "build-failed"
  | "build-timeout"
  | "network-import"
  | "unsafe-inline-handler"
  | "invalid-app-json"
  | "missing-entry"
  | "invalid-entry"
  | "invalid-external"
  | "invalid-path"
  | "invalid-trigger"
  | "corrupt-version"
  | "head-conflict"
  | "incompatible-schema"
  | "not-approved"
  | "unknown-workflow"
  | "policy-denied";

/** A domain refusal from an app action; nothing was published or moved. */
export class AppRefusal extends CatchableError {
  override name = "AppRefusal";
  override readonly code: AppRefusalCode;
  readonly effectPossible = false;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: AppRefusalCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** One structured diagnostic produced while checking an app workflow script. */
export interface AppWorkflowDiagnosticItem {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly code: string;
  readonly message: string;
}

/** Per-workflow check outcome collected during atomic pre-publish validation. */
export interface AppWorkflowCheckReport {
  readonly name: string;
  readonly file: string;
  readonly ok: boolean;
  readonly errors: readonly AppWorkflowDiagnosticItem[];
  readonly errorsTotal: number;
  readonly warnings: readonly AppWorkflowDiagnosticItem[];
  readonly warningsTotal: number;
}

/**
 * Raised when one or more `workflows/*.ts` scripts in an app bundle fail `workflow.check`
 * or lack a valid workflow `description`. Aborts publish before moving the active head pointer.
 */
export class AppWorkflowCheckError extends CatchableError {
  override name = "AppWorkflowCheckError";
  override readonly code = "workflow-check-failed";
  readonly effectPossible = false;

  constructor(readonly diagnostics: readonly AppWorkflowCheckReport[]) {
    const failed = diagnostics.filter((item) => !item.ok);
    const lines: string[] = [
      `app publish aborted: ${String(failed.length)} of ${String(diagnostics.length)} workflow script(s) failed validation`,
    ];
    for (const report of failed) {
      lines.push(`- ${report.file} (${String(report.errorsTotal)} error${report.errorsTotal === 1 ? "" : "s"}):`);
      for (const err of report.errors) {
        const loc = err.line > 0 ? `:${String(err.line)}:${String(err.column)}` : "";
        lines.push(`    ${err.file}${loc} [${err.code}] ${err.message}`);
      }
      if (report.errorsTotal > report.errors.length) {
        lines.push(
          `    ... (${String(report.errorsTotal - report.errors.length)} more error(s); run workflow.check on "${report.file}" to paginate all diagnostics)`,
        );
      }
    }
    super(lines.join("\n"));
  }
}
