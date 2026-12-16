/**
 * Structured types for zero-dependency shell command parsing in `@niwa-labs/niwa-gate`.
 */

export interface ShellAnalysisContext {
  /** Starting working directory for the command. */
  readonly cwd: string;
  /** Primary workspace or Git worktree boundary root. Defaults to `cwd`. */
  readonly worktreeRoot?: string;
  /** User home directory used for `~` expansion. Defaults to `os.homedir()`. */
  readonly homeDir?: string;
}

export type TargetSource = "redirect" | "tee" | "arg" | "heredoc";

export interface TargetPath {
  readonly raw: string;
  readonly resolved?: string;
  readonly dynamic: boolean;
  readonly source: TargetSource;
  readonly append?: boolean;
}

export interface SegmentFlags {
  readonly hasCommandSubstitution: boolean;
  readonly hasVariableExpansion: boolean;
  readonly hasDynamicExecutable: boolean;
  readonly hasDynamicWriteTarget: boolean;
  readonly hasProcessSubstitution: boolean;
  readonly hasHeredoc: boolean;
  readonly hasQuotedHeredoc: boolean;
  readonly heredocBodies: readonly string[];
  readonly hasBackground: boolean;
  readonly inSubshell: boolean;
  readonly pipedFrom: boolean;
  readonly pipedTo: boolean;
  readonly envUnsets: readonly string[];
  readonly envAssignments: readonly string[];
  readonly gitSafeConfigs: readonly string[];
  readonly gitUnsafeConfigs: readonly string[];
  readonly gitDangerousConfigs: readonly string[];
  readonly embeddedCommands: readonly string[];
}

export interface AnalyzedSegment {
  readonly raw: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly canonical: string;
  readonly effectiveCwd: string;
  readonly cwdUncertain: boolean;
  readonly writeTargets: readonly TargetPath[];
  readonly readTargets: readonly TargetPath[];
  readonly flags: SegmentFlags;
  readonly unparseable: boolean;
  readonly reasons: readonly string[];
}

export interface ShellAnalysis {
  readonly raw: string;
  readonly unwrappedShell?: string;
  readonly segments: readonly AnalyzedSegment[];
  readonly unparseable: boolean;
  readonly reasons: readonly string[];
}
