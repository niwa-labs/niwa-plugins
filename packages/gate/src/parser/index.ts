/**
 * Zero-dependency POSIX shell analyzer for `@niwa-labs/niwa-gate`.
 *
 * Parses a raw shell command into structured segments with:
 *   1. Clean `env` flag & transparent wrapper stripping (`env -u`, `env -i`, `env -C`, `env --unset=`)
 *   2. Balanced subshell `( ... )` unwrapping with isolated working-directory tracking
 *   3. Sequential `cd`, `pushd`/`popd`, `env -C`, and `git -C` cwd tracking
 *   4. Safe vs dangerous `git -c` / `git config` classification and full redirect / `tee` target extraction
 */

import os from "node:os";
import path from "node:path";

import { expandHomePath, resolveAgainstCwd } from "./path-identity.ts";
import { extractRedirects, isDiscardSink, isDynamicPathToken } from "./redirects.ts";
import { splitShellScript } from "./split.ts";
import type { SplitNode } from "./split.ts";
import { shellTokenizeDetailed } from "./tokenize.ts";
import type { ShellToken } from "./tokenize.ts";
import type { AnalyzedSegment, ShellAnalysis, ShellAnalysisContext, TargetPath } from "./types.ts";
import { executableBasename, extractOuterShellWrapper, stripEnvAndWrappers } from "./unwrap.ts";

export * from "./types.ts";
export { isShellCommentStart, readShellExpansion } from "./expansion.ts";
export { shellTokenize, shellTokenizeDetailed } from "./tokenize.ts";
export type { ShellToken, TokenizeResult } from "./tokenize.ts";
export { splitShellScript } from "./split.ts";
export type { SplitNode, SplitOperator, SplitResult } from "./split.ts";
export { consumeEnvPrefix, executableBasename, extractOuterShellWrapper, stripEnvAndWrappers } from "./unwrap.ts";
export { DISCARD_SINKS, extractRedirects, isDiscardSink, isDynamicPathToken } from "./redirects.ts";
export {
  expandHomePath,
  isPathInsideRoots,
  isPathInsideTmp,
  resolveAgainstCwd,
  resolveCanonicalPath,
  resolvePathIdentities,
} from "./path-identity.ts";

/** Safe `git -c key=value` configuration keys (author identity and harmless display options). */
const SAFE_GIT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "user.name",
  "user.email",
  "user.useconfigonly",
  "color.ui",
  "diff.algorithm",
  "diff.colormoved",
  "log.date",
]);

/** Explicitly dangerous `git -c` keys that can execute arbitrary commands or redirect remotes/hooks. */
function isDangerousGitConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower.startsWith("core.") ||
    lower.startsWith("alias.") ||
    lower.startsWith("credential.") ||
    lower.startsWith("filter.") ||
    lower.startsWith("protocol.") ||
    lower.startsWith("http.") ||
    lower.startsWith("uploadpack.") ||
    lower.startsWith("receivepack.") ||
    lower === "diff.external" ||
    lower.endsWith(".textconv") ||
    lower.endsWith(".driver") ||
    lower === "gpg.program" ||
    lower === "ssh.variant"
  );
}

interface CwdState {
  cwd: string;
  previousCwd?: string;
  dirStack: string[];
  uncertain: boolean;
}

function cloneCwdState(state: CwdState): CwdState {
  return {
    cwd: state.cwd,
    ...(state.previousCwd === undefined ? {} : { previousCwd: state.previousCwd }),
    dirStack: [...state.dirStack],
    uncertain: state.uncertain,
  };
}

interface GitGlobalScan {
  readonly chdirs: readonly { raw: string; dynamic: boolean }[];
  readonly safeConfigs: readonly string[];
  readonly unsafeConfigs: readonly string[];
  readonly dangerousConfigs: readonly string[];
  readonly subcommand?: string;
  readonly subcommandIndex: number;
}

function inspectGitGlobals(tokens: readonly ShellToken[], cmdStart: number): GitGlobalScan {
  const chdirs: Array<{ raw: string; dynamic: boolean }> = [];
  const safeConfigs: string[] = [];
  const unsafeConfigs: string[] = [];
  const dangerousConfigs: string[] = [];

  const classifyConfig = (pair: string): void => {
    const eq = pair.indexOf("=");
    const key = (eq === -1 ? pair : pair.slice(0, eq)).trim().toLowerCase();
    if (!key) {
      unsafeConfigs.push(pair);
      return;
    }
    if (SAFE_GIT_CONFIG_KEYS.has(key)) {
      safeConfigs.push(pair);
    } else if (isDangerousGitConfigKey(key)) {
      dangerousConfigs.push(pair);
    } else {
      unsafeConfigs.push(pair);
    }
  };

  let idx = cmdStart + 1;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    const arg = tok.value;

    if (arg === "-C") {
      const next = tokens[idx + 1];
      if (next) {
        chdirs.push({ raw: next.value, dynamic: next.pathSyntax.dynamic || next.pathSyntax.glob });
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      chdirs.push({ raw: arg.slice(2), dynamic: tok.pathSyntax.dynamic || tok.pathSyntax.glob });
      idx += 1;
      continue;
    }
    if (arg === "-c") {
      const next = tokens[idx + 1];
      if (next) {
        classifyConfig(next.value);
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    if (arg.startsWith("-c") && arg.length > 2) {
      classifyConfig(arg.slice(2));
      idx += 1;
      continue;
    }
    if (
      arg === "--git-dir" ||
      arg === "--work-tree" ||
      arg === "--namespace" ||
      arg === "--super-prefix" ||
      arg === "--exec-path" ||
      arg === "--config-env"
    ) {
      dangerousConfigs.push(`${arg}=${tokens[idx + 1]?.value ?? ""}`);
      idx += 2;
      continue;
    }
    if (
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--work-tree=") ||
      arg.startsWith("--namespace=") ||
      arg.startsWith("--super-prefix=") ||
      arg.startsWith("--exec-path=") ||
      arg.startsWith("--config-env=")
    ) {
      dangerousConfigs.push(arg);
      idx += 1;
      continue;
    }
    if (arg === "--no-pager" || arg === "-P" || arg === "--bare" || arg === "--literal-pathspecs") {
      idx += 1;
      continue;
    }
    if (arg === "--") {
      idx += 1;
      break;
    }
    if (arg.startsWith("-")) {
      idx += 1;
      continue;
    }
    return {
      chdirs,
      safeConfigs,
      unsafeConfigs,
      dangerousConfigs,
      subcommand: arg,
      subcommandIndex: idx,
    };
  }

  return { chdirs, safeConfigs, unsafeConfigs, dangerousConfigs, subcommandIndex: -1 };
}

function extractTeeTargets(
  args: readonly ShellToken[],
  effectiveCwd: string,
  homeDir: string,
): { targets: TargetPath[]; hasDynamic: boolean } {
  const targets: TargetPath[] = [];
  let hasDynamic = false;
  let append = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const v = tok.value;
    if (!afterDoubleDash && v === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && v.startsWith("-") && v !== "-") {
      if (v === "-a" || v === "--append") append = true;
      if (v === "--output-error" && i + 1 < args.length) i += 1;
      continue;
    }
    if (v === "-") continue;
    const dynamic = tok.pathSyntax.dynamic || tok.pathSyntax.glob || isDynamicPathToken(v, homeDir);
    if (dynamic) {
      hasDynamic = true;
      targets.push({ raw: v, dynamic: true, source: "tee", append });
      continue;
    }
    const resolved = resolveAgainstCwd(v, effectiveCwd, homeDir);
    if (isDiscardSink(resolved)) continue;
    targets.push({ raw: v, resolved, dynamic: false, source: "tee", append });
  }

  return { targets, hasDynamic };
}

/** Commands whose positional arguments (non-flags) are file paths read from disk. */
const PURE_PATH_READ_COMMANDS: ReadonlySet<string> = new Set([
  "cat",
  "head",
  "tail",
  "nl",
  "wc",
  "stat",
  "file",
  "ls",
  "tree",
  "diff",
  "comm",
  "cmp",
  "realpath",
  "readlink",
  "less",
  "more",
  "strings",
  "xxd",
  "hexdump",
  "od",
  "base64",
  "sort",
  "uniq",
  "cut",
  "paste",
]);

/** Commands that do not read file contents from their positional arguments. */
const NON_FILE_ARG_COMMANDS: ReadonlySet<string> = new Set([
  "echo",
  "printf",
  "true",
  "false",
  "pwd",
  "which",
  "type",
  "command",
  "uname",
  "date",
  "seq",
  "set",
  "export",
  "unset",
  "cd",
  "pushd",
  "popd",
  "ps",
  "id",
  "whoami",
  "dirname",
  "basename",
  "sleep",
  "kill",
  "pkill",
  "killall",
]);

/** Valued short flags for common read/search tools so flag values aren't mistaken for paths. */
const VALUED_FLAGS_BY_EXE: Readonly<Record<string, ReadonlySet<string>>> = {
  head: new Set(["-n", "-c"]),
  tail: new Set(["-n", "-c"]),
  grep: new Set(["-e", "-f", "-m", "-A", "-B", "-C", "--include", "--exclude", "--exclude-dir"]),
  egrep: new Set(["-e", "-f", "-m", "-A", "-B", "-C"]),
  fgrep: new Set(["-e", "-f", "-m", "-A", "-B", "-C"]),
  rg: new Set(["-e", "-f", "-g", "--glob", "-t", "--type", "-T", "--type-not", "-A", "-B", "-C", "-m", "--max-count", "--max-depth", "--pre", "--hostname-bin"]),
  sed: new Set(["-e", "-f"]),
  awk: new Set(["-F", "-v", "-f"]),
  cut: new Set(["-d", "-f", "-c", "-b"]),
  sort: new Set(["-k", "-t", "-o", "--output", "-T"]),
  find: new Set(["-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-size", "-mtime", "-newer", "-perm", "-user", "-group"]),
  fd: new Set(["-t", "--type", "-e", "--extension", "-E", "--exclude", "-d", "--max-depth", "-x", "-X"]),
  jq: new Set(["--arg", "--argjson", "--slurpfile", "--rawfile", "-f"]),
  git: new Set(["-m", "-am", "-F", "-C", "-c", "--author", "--date", "-n", "--format", "--pretty", "--message", "--file"]),
};

const GIT_PATH_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "add",
  "rm",
  "mv",
  "checkout",
  "restore",
  "diff",
  "show",
  "status",
  "grep",
  "blame",
  "ls-files",
  "check-ignore",
  "hash-object",
  "apply",
]);

function extractArgTargets(
  exe: string,
  argTokens: readonly ShellToken[],
  effectiveCwd: string,
  homeDir: string,
): { writeTargets: TargetPath[]; readTargets: TargetPath[]; hasDynamicWrite: boolean } {
  const writeTargets: TargetPath[] = [];
  const readTargets: TargetPath[] = [];
  let hasDynamicWrite = false;

  const valuedFlags = VALUED_FLAGS_BY_EXE[exe];
  const positionals: ShellToken[] = [];
  let afterDoubleDash = false;
  let sedInPlace = false;
  let sedHasExplicitScript = false;
  let grepHasExplicitPattern = false;
  let targetDirFlag: ShellToken | undefined;

  for (let i = 0; i < argTokens.length; i += 1) {
    const tok = argTokens[i]!;
    const v = tok.value;

    if (!afterDoubleDash && v === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && v.startsWith("-") && v !== "-") {
      if (exe === "sed" && (v === "-i" || v.startsWith("-i") || v === "--in-place" || v.startsWith("--in-place"))) {
        sedInPlace = true;
        // macOS BSD sed `-i ''` takes a separate empty backup extension argument.
        if (v === "-i" && argTokens[i + 1]?.value === "") {
          i += 1;
        }
        continue;
      }
      if (exe === "sed" && (v === "-e" || v === "-f")) {
        sedHasExplicitScript = true;
        if (v === "-f" && argTokens[i + 1]) {
          addTarget(readTargets, argTokens[i + 1]!, effectiveCwd, homeDir, "arg");
        }
        i += 1;
        continue;
      }
      if ((exe === "grep" || exe === "egrep" || exe === "fgrep" || exe === "rg") && (v === "-e" || v === "-f")) {
        grepHasExplicitPattern = true;
        if (v === "-f" && argTokens[i + 1]) {
          addTarget(readTargets, argTokens[i + 1]!, effectiveCwd, homeDir, "arg");
        }
        i += 1;
        continue;
      }
      if ((exe === "cp" || exe === "mv") && (v === "-t" || v === "--target-directory")) {
        targetDirFlag = argTokens[i + 1];
        i += 1;
        continue;
      }
      if ((exe === "sort" || exe === "base64") && (v === "-o" || v === "--output")) {
        const outTok = argTokens[i + 1];
        if (outTok) {
          if (addTarget(writeTargets, outTok, effectiveCwd, homeDir, "arg")) hasDynamicWrite = true;
        }
        i += 1;
        continue;
      }
      if ((exe === "sort" || exe === "base64") && v.startsWith("--output=")) {
        const raw = v.slice("--output=".length);
        const dynamic = isDynamicPathToken(raw, homeDir);
        if (dynamic) hasDynamicWrite = true;
        writeTargets.push({
          raw,
          ...(dynamic ? {} : { resolved: resolveAgainstCwd(raw, effectiveCwd, homeDir) }),
          dynamic,
          source: "arg",
        });
        continue;
      }
      if (valuedFlags?.has(v)) {
        i += 1;
        continue;
      }
      continue;
    }

    positionals.push(tok);
  }

  if (exe === "cp" || exe === "mv") {
    if (targetDirFlag) {
      if (addTarget(writeTargets, targetDirFlag, effectiveCwd, homeDir, "arg")) hasDynamicWrite = true;
      for (const src of positionals) {
        addTarget(readTargets, src, effectiveCwd, homeDir, "arg");
        if (exe === "mv") {
          if (addTarget(writeTargets, src, effectiveCwd, homeDir, "arg")) hasDynamicWrite = true;
        }
      }
    } else if (positionals.length >= 2) {
      const dst = positionals[positionals.length - 1]!;
      if (addTarget(writeTargets, dst, effectiveCwd, homeDir, "arg")) hasDynamicWrite = true;
      for (const src of positionals.slice(0, -1)) {
        addTarget(readTargets, src, effectiveCwd, homeDir, "arg");
        if (exe === "mv") {
          if (addTarget(writeTargets, src, effectiveCwd, homeDir, "arg")) hasDynamicWrite = true;
        }
      }
    }
    return { writeTargets, readTargets, hasDynamicWrite };
  }

  if (exe === "rm" || exe === "rmdir" || exe === "unlink" || exe === "shred" || exe === "truncate" || exe === "touch" || exe === "mkdir") {
    for (const tok of positionals) {
      if (addTarget(writeTargets, tok, effectiveCwd, homeDir, "arg")) hasDynamicWrite = true;
    }
    return { writeTargets, readTargets, hasDynamicWrite };
  }

  if (exe === "chmod" || exe === "chown") {
    // First positional is mode/owner; remaining positionals are target paths.
    for (const tok of positionals.slice(1)) {
      if (addTarget(writeTargets, tok, effectiveCwd, homeDir, "arg")) hasDynamicWrite = true;
    }
    return { writeTargets, readTargets, hasDynamicWrite };
  }

  if (exe === "sed") {
    const fileArgs = sedHasExplicitScript ? positionals : positionals.slice(1);
    for (const tok of fileArgs) {
      if (sedInPlace) {
        if (addTarget(writeTargets, tok, effectiveCwd, homeDir, "arg")) hasDynamicWrite = true;
      } else {
        addTarget(readTargets, tok, effectiveCwd, homeDir, "arg");
      }
    }
    return { writeTargets, readTargets, hasDynamicWrite };
  }

  if (exe === "awk" || exe === "jq" || exe === "yq") {
    for (const tok of positionals.slice(1)) {
      addTarget(readTargets, tok, effectiveCwd, homeDir, "arg");
    }
    return { writeTargets, readTargets, hasDynamicWrite };
  }

  if (exe === "grep" || exe === "egrep" || exe === "fgrep" || exe === "rg" || exe === "ag") {
    const fileArgs = grepHasExplicitPattern ? positionals : positionals.slice(1);
    for (const tok of fileArgs) {
      addTarget(readTargets, tok, effectiveCwd, homeDir, "arg");
    }
    return { writeTargets, readTargets, hasDynamicWrite };
  }

  if (exe === "find") {
    // Starting paths come before the first `-expr` / `(` / `!` predicate.
    for (const tok of argTokens) {
      const v = tok.value;
      if (v.startsWith("-") || v === "(" || v === "!" || v === ",") break;
      addTarget(readTargets, tok, effectiveCwd, homeDir, "arg");
    }
    return { writeTargets, readTargets, hasDynamicWrite };
  }

  if (PURE_PATH_READ_COMMANDS.has(exe)) {
    for (const tok of positionals) {
      if (tok.value === "-") continue;
      addTarget(readTargets, tok, effectiveCwd, homeDir, "arg");
    }
    return { writeTargets, readTargets, hasDynamicWrite };
  }

  if (NON_FILE_ARG_COMMANDS.has(exe)) {
    return { writeTargets, readTargets, hasDynamicWrite };
  }

  if (exe === "git") {
    const sub = positionals[0]?.value;
    if (sub === "config") {
      // Check `-f` / `--file` in raw argTokens for `git config -f <file>`.
      for (let i = 0; i < argTokens.length; i += 1) {
        const v = argTokens[i]!.value;
        if ((v === "-f" || v === "--file") && argTokens[i + 1]) {
          addTarget(writeTargets, argTokens[i + 1]!, effectiveCwd, homeDir, "arg");
        } else if (v.startsWith("--file=")) {
          const raw = v.slice("--file=".length);
          const dynamic = isDynamicPathToken(raw, homeDir);
          writeTargets.push({
            raw,
            ...(dynamic ? {} : { resolved: resolveAgainstCwd(raw, effectiveCwd, homeDir) }),
            dynamic,
            source: "arg",
          });
        }
      }
      return { writeTargets, readTargets, hasDynamicWrite };
    }
    if (sub !== undefined && GIT_PATH_SUBCOMMANDS.has(sub)) {
      const targetArgs = sub === "grep" ? positionals.slice(2) : positionals.slice(1);
      for (const tok of targetArgs) {
        const v = tok.value;
        if (v === "-" || v === ".") continue;
        addTarget(readTargets, tok, effectiveCwd, homeDir, "arg");
      }
    }
    return { writeTargets, readTargets, hasDynamicWrite };
  }

  // For other commands (e.g. curl, scp, python, bun), record path-like tokens
  // (including `@file` upload forms like `curl -d @.env`) so secret checks see them.
  for (const tok of positionals) {
    const v = tok.value;
    if (v === "-" || v === ".") continue;
    addTarget(readTargets, tok, effectiveCwd, homeDir, "arg");
  }
  for (const tok of argTokens) {
    const v = tok.value;
    if (v.startsWith("@") && v.length > 1) {
      const raw = v.slice(1);
      const dynamic = isDynamicPathToken(raw, homeDir);
      readTargets.push({
        raw,
        ...(dynamic ? {} : { resolved: resolveAgainstCwd(raw, effectiveCwd, homeDir) }),
        dynamic,
        source: "arg",
      });
    }
  }

  return { writeTargets, readTargets, hasDynamicWrite };
}

function addTarget(
  list: TargetPath[],
  tok: ShellToken,
  effectiveCwd: string,
  homeDir: string,
  source: TargetPath["source"],
): boolean {
  const v = tok.value;
  const dynamic = tok.pathSyntax.dynamic || isDynamicPathToken(v, homeDir);
  if (dynamic) {
    list.push({ raw: v, dynamic: true, source });
    return true;
  }
  const resolved = resolveAgainstCwd(v, effectiveCwd, homeDir);
  if (isDiscardSink(resolved)) return false;
  list.push({ raw: v, resolved, dynamic: false, source });
  return false;
}

function applyCdToState(args: readonly ShellToken[], state: CwdState, homeDir: string): void {
  // Strip `-L`, `-P`, `-e`, `-@`, `--`.
  let targetToken: ShellToken | undefined;
  let afterDash = false;
  for (const tok of args) {
    const v = tok.value;
    if (!afterDash && v === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && v.startsWith("-") && v !== "-") {
      continue;
    }
    targetToken = tok;
    break;
  }

  if (targetToken === undefined) {
    state.previousCwd = state.cwd;
    state.cwd = path.resolve(homeDir);
    state.uncertain = false;
    return;
  }

  const rawTarget = targetToken.value;
  if (rawTarget === "-") {
    if (state.previousCwd !== undefined) {
      const prev = state.previousCwd;
      state.previousCwd = state.cwd;
      state.cwd = prev;
    } else {
      state.uncertain = true;
    }
    return;
  }

  if (targetToken.pathSyntax.dynamic || targetToken.pathSyntax.glob || isDynamicPathToken(rawTarget, homeDir)) {
    state.uncertain = true;
    return;
  }

  const expanded = expandHomePath(rawTarget, homeDir);
  const nextCwd = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(state.cwd, expanded);
  state.previousCwd = state.cwd;
  state.cwd = nextCwd;
  // An absolute `cd /known/path` restores certainty; a relative `cd sub` stays uncertain if base was uncertain.
  if (path.isAbsolute(expanded)) {
    state.uncertain = false;
  }
}

/**
 * Analyze a raw shell command string into structured, cwd-tracked segments.
 */
export function analyzeShellCommand(
  command: string,
  context: ShellAnalysisContext,
): ShellAnalysis {
  const homeDir = context.homeDir ?? os.homedir();
  const baseCwd = path.resolve(expandHomePath(context.cwd || context.worktreeRoot || process.cwd(), homeDir));
  const globalReasons: string[] = [];
  let globalUnparseable = false;

  // Unwrap an outer `/bin/zsh -lc '...'` or `bash -c "..."` shell wrapper if present.
  let script = command.trim();
  let unwrappedShell: string | undefined;
  const outer = extractOuterShellWrapper(script);
  if (outer) {
    unwrappedShell = outer.shell;
    script = outer.script;
    if (outer.dynamicOuterPayload) {
      globalUnparseable = true;
      globalReasons.push(`outer shell wrapper (${outer.shell} -c) contains unquoted/double-quoted dynamic expansion`);
    }
  }

  if (!script) {
    return {
      raw: command,
      ...(unwrappedShell === undefined ? {} : { unwrappedShell }),
      segments: [],
      unparseable: true,
      reasons: ["empty shell command"],
    };
  }

  const split = splitShellScript(script);
  if (split.unparseable) {
    globalUnparseable = true;
    globalReasons.push(...split.reasons);
  }

  const segments: AnalyzedSegment[] = [];
  const cwdState: CwdState = { cwd: baseCwd, dirStack: [], uncertain: false };

  const walkNodes = (nodes: readonly SplitNode[], state: CwdState, inSubshell: boolean): void => {
    for (const node of nodes) {
      if (node.kind === "subshell") {
        // Subshell `( ... )` clones cwd so inner `cd` never leaks outside;
        // brace group `{ ...; }` shares the current shell's cwd!
        const childState = node.braceGroup ? state : cloneCwdState(state);
        const beforeCount = segments.length;
        walkNodes(node.body, childState, inSubshell || !node.braceGroup);

        // Evaluate any redirections attached to `)` / `}` against the OUTER cwd.
        if (node.trailingRedirects.length > 0) {
          const redir = extractRedirects(node.trailingRedirects, state.cwd, homeDir);
          if (redir.unparseable) {
            globalUnparseable = true;
            globalReasons.push(...redir.reasons);
          }
          if (redir.writeTargets.length > 0 || redir.readTargets.length > 0 || redir.hasDynamicWriteTarget) {
            // Attach group redirects to the last inner segment, or emit a synthetic redirect segment.
            const targetIdx = segments.length > beforeCount ? segments.length - 1 : -1;
            if (targetIdx >= 0) {
              const prev = segments[targetIdx]!;
              segments[targetIdx] = {
                ...prev,
                writeTargets: [...prev.writeTargets, ...redir.writeTargets],
                readTargets: [...prev.readTargets, ...redir.readTargets],
                flags: {
                  ...prev.flags,
                  hasDynamicWriteTarget: prev.flags.hasDynamicWriteTarget || redir.hasDynamicWriteTarget,
                  embeddedCommands: [...prev.flags.embeddedCommands, ...redir.embeddedCommands],
                },
              };
            }
          }
        }
        continue;
      }

      const segment = analyzeSingleCommand(node, state, inSubshell, homeDir);
      segments.push(segment);
      if (segment.unparseable) {
        globalUnparseable = true;
        globalReasons.push(...segment.reasons);
      }
    }
  };

  walkNodes(split.nodes, cwdState, false);

  return {
    raw: command,
    ...(unwrappedShell === undefined ? {} : { unwrappedShell }),
    segments,
    unparseable: globalUnparseable,
    reasons: globalReasons,
  };
}

function analyzeSingleCommand(
  node: Extract<SplitNode, { kind: "command" }>,
  state: CwdState,
  inSubshell: boolean,
  homeDir: string,
): AnalyzedSegment {
  const segReasons: string[] = [];
  let segUnparseable = false;

  // Step 1: Extract redirections and strip them from the command text.
  const redir = extractRedirects(node.raw, state.cwd, homeDir);
  if (redir.unparseable) {
    segUnparseable = true;
    segReasons.push(...redir.reasons);
  }

  // Step 2: Tokenize the redirect-free command.
  const tokenized = shellTokenizeDetailed(redir.cleanedCommand);
  if (tokenized.unclosedQuote || tokenized.malformedExpansion) {
    segUnparseable = true;
    if (tokenized.unclosedQuote) segReasons.push("unclosed quote in command segment");
    if (tokenized.malformedExpansion) segReasons.push("malformed shell expansion in command segment");
  }

  const tokens = tokenized.tokens;
  const wrapped = stripEnvAndWrappers(tokens);
  const cmdStart = wrapped.startIndex;
  const headToken = tokens[cmdStart];

  // Determine segment's effective cwd (starting from state.cwd, then applying env -C and git -C).
  let effectiveCwd = state.cwd;
  let cwdUncertain = state.uncertain;

  if (wrapped.envChdir !== undefined) {
    if (wrapped.envChdirDynamic || isDynamicPathToken(wrapped.envChdir, homeDir)) {
      cwdUncertain = true;
      segReasons.push("dynamic `env -C` directory");
    } else {
      const expanded = expandHomePath(wrapped.envChdir, homeDir);
      effectiveCwd = path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : path.resolve(effectiveCwd, expanded);
      if (path.isAbsolute(expanded)) cwdUncertain = false;
    }
  }

  const rawExecutable = headToken?.value ?? "";
  const executable = rawExecutable ? executableBasename(rawExecutable) : "";
  const argTokens = headToken ? tokens.slice(cmdStart + 1) : [];
  const args = argTokens.map((t) => t.value);

  // Step 3: Git global option inspection (`-C`, `-c`, `--git-dir`, `--work-tree`).
  let gitSafeConfigs: readonly string[] = [];
  let gitUnsafeConfigs: readonly string[] = [];
  let gitDangerousConfigs: readonly string[] = [];

  if (executable === "git") {
    const gitScan = inspectGitGlobals(tokens, cmdStart);
    gitSafeConfigs = gitScan.safeConfigs;
    gitUnsafeConfigs = gitScan.unsafeConfigs;
    gitDangerousConfigs = gitScan.dangerousConfigs;

    for (const ch of gitScan.chdirs) {
      if (ch.dynamic || isDynamicPathToken(ch.raw, homeDir)) {
        cwdUncertain = true;
        segReasons.push("dynamic `git -C` directory");
      } else {
        const expanded = expandHomePath(ch.raw, homeDir);
        effectiveCwd = path.isAbsolute(expanded)
          ? path.resolve(expanded)
          : path.resolve(effectiveCwd, expanded);
        if (path.isAbsolute(expanded)) cwdUncertain = false;
      }
    }
  }

  // Re-resolve redirect targets if `env -C` changed effectiveCwd (note: shell opens redirects BEFORE
  // `env -C`, so shell redirects stay resolved against `state.cwd` — which is POSIX-accurate!).
  const writeTargets: TargetPath[] = [...redir.writeTargets];
  const readTargets: TargetPath[] = [...redir.readTargets];
  let hasDynamicWriteTarget = redir.hasDynamicWriteTarget;

  // Step 4: Extract `tee` and argument file targets resolved against `effectiveCwd`.
  if (executable === "tee") {
    const tee = extractTeeTargets(argTokens, effectiveCwd, homeDir);
    writeTargets.push(...tee.targets);
    if (tee.hasDynamic) hasDynamicWriteTarget = true;
  } else if (executable) {
    const extracted = extractArgTargets(executable, argTokens, effectiveCwd, homeDir);
    writeTargets.push(...extracted.writeTargets);
    readTargets.push(...extracted.readTargets);
    if (extracted.hasDynamicWrite) hasDynamicWriteTarget = true;
  }

  // Step 5: Update persistent cwd state for `cd` / `pushd` / `popd` (when NOT isolated by a pipe).
  const isolatedByPipe = node.pipedFrom || node.pipedTo;
  if (!isolatedByPipe) {
    if (executable === "cd") {
      applyCdToState(argTokens, state, homeDir);
      effectiveCwd = state.cwd;
      cwdUncertain = state.uncertain;
    } else if (executable === "pushd") {
      state.dirStack.push(state.cwd);
      applyCdToState(argTokens, state, homeDir);
      effectiveCwd = state.cwd;
      cwdUncertain = state.uncertain;
    } else if (executable === "popd") {
      const popped = state.dirStack.pop();
      if (popped !== undefined) {
        state.previousCwd = state.cwd;
        state.cwd = popped;
      } else {
        state.uncertain = true;
      }
      effectiveCwd = state.cwd;
      cwdUncertain = state.uncertain;
    }
  }

  // Step 6: Collect expansion & substitution flags across all tokens.
  const embeddedCommands: string[] = [...redir.embeddedCommands];
  let hasCommandSubstitution = redir.embeddedCommands.length > 0;
  let hasVariableExpansion = false;
  let hasProcessSubstitution = false;

  for (const tok of tokens) {
    if (tok.pathSyntax.commandSubstitution) hasCommandSubstitution = true;
    if (tok.pathSyntax.processSubstitution) hasProcessSubstitution = true;
    if (tok.pathSyntax.dynamic) hasVariableExpansion = true;
    embeddedCommands.push(...tok.pathSyntax.embeddedCommands);
  }

  const hasDynamicExecutable =
    headToken !== undefined &&
    (headToken.pathSyntax.dynamic || headToken.pathSyntax.commandSubstitution);

  if (hasDynamicExecutable) {
    segReasons.push("dynamic command substitution or variable expansion in executable position");
  }
  if (hasDynamicWriteTarget) {
    segReasons.push("dynamic or unresolvable write target");
  }

  const canonical = executable
    ? [executable, ...args].join(" ").trim()
    : redir.cleanedCommand;

  return {
    raw: node.raw,
    executable,
    args,
    canonical,
    effectiveCwd,
    cwdUncertain,
    writeTargets,
    readTargets,
    flags: {
      hasCommandSubstitution,
      hasVariableExpansion,
      hasDynamicExecutable,
      hasDynamicWriteTarget,
      hasProcessSubstitution,
      hasHeredoc: redir.hasHeredoc,
      hasQuotedHeredoc: redir.hasQuotedHeredoc,
      heredocBodies: redir.heredocBodies,
      hasBackground: node.background,
      inSubshell,
      pipedFrom: node.pipedFrom,
      pipedTo: node.pipedTo,
      envUnsets: wrapped.envUnsets,
      envAssignments: wrapped.envAssignments,
      gitSafeConfigs,
      gitUnsafeConfigs,
      gitDangerousConfigs,
      embeddedCommands,
    },
    unparseable: segUnparseable,
    reasons: segReasons,
  };
}
