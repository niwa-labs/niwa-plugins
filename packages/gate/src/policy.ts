/**
 * Tier 1 deterministic approval policy (`0 ms`, zero LLM cost).
 *
 * Classifies shell commands and non-shell tool calls into:
 *   - `"allow"`     — immediately auto-approved inside the worktree/workspace boundary
 *   - `"gray"`      — ambiguous / out-of-allowlist, routed to Tier 2 (Decision Engine)
 *   - `"high-risk"` — bypasses Tier 2 and goes straight to Tier 3 (Strong Reviewer)
 */

import os from "node:os";
import path from "node:path";

import {
  analyzeShellCommand,
  expandHomePath,
  isPathInsideRoots,
  isPathInsideTmp,
  resolveAgainstCwd,
  resolveCanonicalPath,
  resolvePathIdentities,
} from "./parser/index.ts";
import type { AnalyzedSegment, ShellAnalysis, TargetPath } from "./parser/index.ts";

export type Tier1Decision = "allow" | "gray" | "high-risk";

export interface GatePolicyOptions {
  /** Additional directories allowed alongside the session's worktree/cwd. */
  readonly extraAllowedRoots?: readonly string[];
  /** Extra safe command prefixes (e.g. `"make test"`, `"just check"`). */
  readonly extraSafeCommands?: readonly string[];
  /** Extra patterns that immediately classify a command as `"high-risk"`. */
  readonly extraHighRiskPatterns?: readonly RegExp[];
  /** Extra regexes identifying secret file paths. */
  readonly extraSecretPaths?: readonly RegExp[];
  /** Allow output redirects and `tee` writes into `/tmp/...` on otherwise safe commands. Default: `true`. */
  readonly allowTmpRedirects?: boolean;
  /** Override user home directory (mainly for deterministic tests). */
  readonly homeDir?: string;
}

export interface Tier1Result {
  readonly decision: Tier1Decision;
  readonly reasons: readonly string[];
  readonly canonicalCommands: readonly string[];
  readonly worktreeRoot: string;
  readonly analysis?: ShellAnalysis;
}

export interface FileToolEvaluationInput {
  readonly tool: string;
  readonly kind: "read" | "search" | "edit" | "other";
  readonly paths: readonly string[];
  readonly cwd: string;
  readonly worktreeRoot?: string;
  readonly policy?: GatePolicyOptions;
}

// ---------------------------------------------------------------------------
// Secret & sensitive path classification
// ---------------------------------------------------------------------------

/** Safe template filenames that look like `.env.*` but hold no live secrets. */
const SAFE_ENV_TEMPLATES: ReadonlySet<string> = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".env.defaults",
]);

/** Filenames that always hold credentials or private keys. */
const SECRET_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env$/i,
  /^\.env\..+$/i,
  /^\.envrc$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa|xmss)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)[^.]*$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /\.keychain(?:-db)?$/i,
  /^\.netrc$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.git-credentials$/i,
  /^credentials(?:\.json)?$/i,
];

/** Path segments / absolute path shapes that always represent secret stores. */
const SECRET_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.ssh\/id_[^/]+$/i,
  /(?:^|\/)\.aws\/credentials$/i,
  /(?:^|\/)Library\/Keychains(?:\/|$)/i,
  /(?:^|\/)secrets\/.+/i,
  /^\/etc\/(?:shadow|gshadow|master\.passwd|sudoers)$/i,
  /^\/private\/etc\/(?:shadow|gshadow|master\.passwd|sudoers)$/i,
  /^\/private\/var\/db\/dslocal(?:\/|$)/i,
];

/** Non-secret sensitive user dotfiles (reads -> `"gray"`, not `"high-risk"`). */
const SENSITIVE_NON_SECRET_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.ssh\/(?:config|known_hosts|authorized_keys)$/i,
  /(?:^|\/)\.aws\/config$/i,
  /(?:^|\/)\.kube\/config$/i,
  /(?:^|\/)\.(?:gitconfig|zshrc|bashrc|bash_profile|zprofile|profile)$/i,
];

/** Check if a single path string refers to a secret credential or private key. */
export function isSecretPath(
  targetPath: string,
  extraSecretPaths?: readonly RegExp[],
): boolean {
  const normalized = targetPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const base = path.posix.basename(normalized);
  if (SAFE_ENV_TEMPLATES.has(base.toLowerCase())) return false;
  // Allow public SSH keys (`*.pub`) to be non-secret (gray if in ~/.ssh, not high-risk).
  if (base.toLowerCase().endsWith(".pub") && /^id_/i.test(base)) return false;

  if (SECRET_BASENAME_PATTERNS.some((re) => re.test(base))) return true;
  if (SECRET_PATH_PATTERNS.some((re) => re.test(normalized))) return true;
  if (extraSecretPaths?.some((re) => re.test(normalized))) return true;
  return false;
}

/** Home-anchored runtime/agent secret directories and credential files. */
function isHomeProtectedRuntimePath(resolvedPath: string, homeDir: string): boolean {
  const homeRoots = new Set<string>([path.resolve(homeDir)]);
  const canonicalHome = resolveCanonicalPath(homeDir);
  if (canonicalHome !== undefined) homeRoots.add(canonicalHome);

  const norm = path.resolve(resolvedPath);
  for (const root of homeRoots) {
    const rel = path.relative(root, norm);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const parts = rel.split(path.sep);
    const first = parts[0]?.toLowerCase() ?? "";
    const second = parts[1]?.toLowerCase() ?? "";

    // Ncode home (`~/.ncode`, including `profiles/<name>/...` and `durable/...`) and legacy roots.
    if (
      first === ".ncode" ||
      first === ".ncode-durable" ||
      first.startsWith(".ncode-durable-") ||
      first === ".minimax" ||
      first.startsWith(".minimax-") ||
      first === ".mavis" ||
      first.startsWith(".mavis-")
    ) {
      return true;
    }

    // Niwa host auth tokens, keys, and integration secrets (leaving `~/.niwa/worktrees` untouched).
    if (
      first === ".niwa" &&
      parts.length === 2 &&
      (second === "owner.token" ||
        second === "host.key" ||
        second === "telegram.json" ||
        second === "forge.json")
    ) {
      return true;
    }

    // Claude Code & Codex credential files.
    if (first === ".claude" && parts.length === 2 && second === ".credentials.json") {
      return true;
    }
    if (first === ".codex" && parts.length === 2 && second === "auth.json") {
      return true;
    }
  }
  return false;
}

/** Check all resolved identities (including symlinks) of a path for secrets. */
export function isSecretTarget(
  rawOrResolved: string,
  cwd: string,
  homeDir: string,
  extraSecretPaths?: readonly RegExp[],
): boolean {
  if (isSecretPath(rawOrResolved, extraSecretPaths)) return true;
  const identities = resolvePathIdentities(rawOrResolved, cwd, homeDir);
  if (identities === undefined) return false;
  return identities.some(
    (id) => isSecretPath(id, extraSecretPaths) || isHomeProtectedRuntimePath(id, homeDir),
  );
}

function isSensitiveNonSecretPath(targetPath: string): boolean {
  const normalized = targetPath.replaceAll("\\", "/");
  return SENSITIVE_NON_SECRET_PATTERNS.some((re) => re.test(normalized));
}

function isDotfileRelativeToRoot(resolvedPath: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(resolvedPath));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  return parts.some((part) => part.length > 1 && part.startsWith(".") && part !== "..");
}

function isGitInternalPath(resolvedPath: string): boolean {
  const normalized = resolvedPath.replaceAll("\\", "/");
  return /(?:^|\/)\.git(?:\/|$)/.test(normalized);
}

// ---------------------------------------------------------------------------
// Command sets & rules
// ---------------------------------------------------------------------------

const PRIVILEGE_AND_SYSTEM_MUTATION: ReadonlySet<string> = new Set([
  "sudo",
  "su",
  "doas",
  "pkexec",
  "pfexec",
  "chown",
  "chgrp",
  "dd",
  "mkfs",
  "fdisk",
  "parted",
  "diskutil",
  "mount",
  "umount",
  "launchctl",
  "systemctl",
  "service",
  "reboot",
  "shutdown",
  "halt",
  "poweroff",
  "pkill",
  "killall",
  "crontab",
  "visudo",
  "passwd",
  "useradd",
  "userdel",
  "usermod",
  "dscl",
  "security",
  "shred",
  "wipefs",
  "srm",
]);

const REMOTE_EXFIL_COMMANDS: ReadonlySet<string> = new Set([
  "ssh",
  "scp",
  "sftp",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "telnet",
  "ftp",
]);

const SHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "ash",
  "fish",
  "csh",
  "tcsh",
]);

const MAX_RECURSIVE_EVAL_DEPTH = 6;

const PIPE_EXEC_INTERPRETERS: ReadonlySet<string> = new Set([
  ...SHELL_INTERPRETERS,
  "python",
  "python3",
  "node",
  "bun",
  "deno",
  "perl",
  "ruby",
  "php",
  "eval",
]);

const NETWORK_FETCHERS: ReadonlySet<string> = new Set([
  "curl",
  "wget",
  "fetch",
  "http",
  "xh",
]);

const ALWAYS_SAFE_READ_ONLY: ReadonlySet<string> = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "nl",
  "wc",
  "stat",
  "file",
  "tree",
  "grep",
  "egrep",
  "fgrep",
  "ag",
  "jq",
  "uniq",
  "cut",
  "tr",
  "diff",
  "comm",
  "cmp",
  "echo",
  "printf",
  "which",
  "type",
  "uname",
  "date",
  "dirname",
  "basename",
  "realpath",
  "readlink",
  "ps",
  "id",
  "whoami",
  "seq",
  "rev",
  "paste",
  "true",
  "false",
]);

const SAFE_PROJECT_SCRIPTS = [
  "test",
  "tests",
  "typecheck",
  "type-check",
  "check",
  "lint",
  "build",
  "compile",
  "verify",
  "validate",
  "spec",
  "format:check",
  "fmt:check",
];

function isSafeScriptName(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  if (SAFE_PROJECT_SCRIPTS.includes(lower)) return true;
  return (
    lower.startsWith("test:") ||
    lower.startsWith("check:") ||
    lower.startsWith("lint:") ||
    lower.startsWith("build:") ||
    lower.startsWith("verify:") ||
    lower.startsWith("typecheck:")
  );
}

const SAFE_TOOL_RUNNERS: ReadonlySet<string> = new Set([
  "tsc",
  "tsgo",
  "vitest",
  "jest",
  "eslint",
  "biome",
  "oxlint",
]);

const SAFE_GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "merge-base",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "symbolic-ref",
  "check-ignore",
]);

const UNSAFE_GIT_SUB_FLAGS: ReadonlySet<string> = new Set([
  "--ext-diff",
  "--textconv",
  "--output",
  "--exec",
]);

// ---------------------------------------------------------------------------
// Shell command Tier 1 evaluation
// ---------------------------------------------------------------------------

/**
 * Deterministically classify a shell command in `0 ms` with zero LLM calls.
 */
export function evaluateShellCommandTier1(
  command: string,
  context: { cwd: string; worktreeRoot?: string },
  policy: GatePolicyOptions = {},
): Tier1Result {
  return evaluateShellCommandTier1AtDepth(command, context, policy, 0);
}

function evaluateShellCommandTier1AtDepth(
  command: string,
  context: { cwd: string; worktreeRoot?: string },
  policy: GatePolicyOptions,
  depth: number,
): Tier1Result {
  const homeDir = policy.homeDir ?? os.homedir();
  const baseCwd = path.resolve(expandHomePath(context.cwd || context.worktreeRoot || process.cwd(), homeDir));
  const worktreeRoot = path.resolve(expandHomePath(context.worktreeRoot || baseCwd, homeDir));
  const allowedRoots = [worktreeRoot, ...(policy.extraAllowedRoots ?? [])];
  const allowTmpRedirects = policy.allowTmpRedirects ?? true;

  if (depth > MAX_RECURSIVE_EVAL_DEPTH) {
    return {
      decision: "high-risk",
      reasons: ["nested shell command evaluation exceeded maximum depth"],
      canonicalCommands: [],
      worktreeRoot,
    };
  }

  const analysis = analyzeShellCommand(command, {
    cwd: baseCwd,
    worktreeRoot,
    homeDir,
  });

  const canonicalCommands = analysis.segments.map((s) => s.canonical).filter((s) => s.length > 0);
  const reasons: string[] = [];

  if (analysis.unparseable) {
    return {
      decision: "high-risk",
      reasons: analysis.reasons.length > 0 ? [...analysis.reasons] : ["unparseable or obfuscated shell syntax"],
      canonicalCommands,
      worktreeRoot,
      analysis,
    };
  }

  // Raw-level user-supplied high-risk patterns.
  if (policy.extraHighRiskPatterns?.some((re) => re.test(command))) {
    return {
      decision: "high-risk",
      reasons: ["matched configured high-risk pattern"],
      canonicalCommands,
      worktreeRoot,
      analysis,
    };
  }

  if (analysis.segments.length === 0) {
    return {
      decision: "gray",
      reasons: ["no executable command segments found"],
      canonicalCommands,
      worktreeRoot,
      analysis,
    };
  }

  // Cross-segment pipeline checks (e.g. `curl ... | bash`, `... | sh`).
  const pipelineRisk = checkDangerousPipelines(analysis.segments);
  if (pipelineRisk !== undefined) {
    return {
      decision: "high-risk",
      reasons: [pipelineRisk],
      canonicalCommands,
      worktreeRoot,
      analysis,
    };
  }

  let overall: Tier1Decision = "allow";

  for (const segment of analysis.segments) {
    const segResult = evaluateSegment(segment, {
      worktreeRoot,
      allowedRoots,
      homeDir,
      allowTmpRedirects,
      policy,
      depth,
    });
    reasons.push(...segResult.reasons);
    if (segResult.decision === "high-risk") {
      return {
        decision: "high-risk",
        reasons: dedupeReasons(reasons),
        canonicalCommands,
        worktreeRoot,
        analysis,
      };
    }
    if (segResult.decision === "gray") {
      overall = "gray";
    }
  }

  return {
    decision: overall,
    reasons: dedupeReasons(reasons),
    canonicalCommands,
    worktreeRoot,
    analysis,
  };
}

function checkDangerousPipelines(segments: readonly AnalyzedSegment[]): string | undefined {
  let sawNetworkFetchInPipe = false;

  for (const seg of segments) {
    if (!seg.flags.pipedFrom) {
      sawNetworkFetchInPipe = false;
    }

    const exe = seg.executable.toLowerCase();
    if (NETWORK_FETCHERS.has(exe) && seg.flags.pipedTo) {
      sawNetworkFetchInPipe = true;
    }

    if (seg.flags.pipedFrom) {
      if (SHELL_INTERPRETERS.has(exe) || exe === "eval") {
        return `piping input directly into shell interpreter (${exe})`;
      }
      if (sawNetworkFetchInPipe && PIPE_EXEC_INTERPRETERS.has(exe)) {
        return `piping remote network fetch into interpreter (${exe})`;
      }
    }

    if (!seg.flags.pipedTo) {
      sawNetworkFetchInPipe = false;
    }
  }
  return undefined;
}

interface SegmentEvalContext {
  readonly worktreeRoot: string;
  readonly allowedRoots: readonly string[];
  readonly homeDir: string;
  readonly allowTmpRedirects: boolean;
  readonly policy: GatePolicyOptions;
  readonly depth: number;
}

function evaluateSegment(
  seg: AnalyzedSegment,
  ctx: SegmentEvalContext,
): { decision: Tier1Decision; reasons: string[] } {
  const exe = seg.executable.toLowerCase();
  const args = seg.args;
  const reasons: string[] = [];

  // 1. Structural / parser hazards -> always high-risk.
  if (seg.unparseable) {
    return { decision: "high-risk", reasons: [...seg.reasons, "unparseable command segment"] };
  }
  if (exe === "eval") {
    return { decision: "high-risk", reasons: ["dynamic shell evaluation via `eval`"] };
  }
  if (seg.flags.hasDynamicExecutable) {
    return { decision: "high-risk", reasons: ["command substitution or variable expansion in executable position"] };
  }
  if (seg.flags.hasDynamicWriteTarget) {
    return { decision: "high-risk", reasons: ["unresolvable dynamic write target"] };
  }

  // 1b. Quote-aware shell network pseudo-device redirections (`/dev/tcp/...`, `/dev/udp/...`).
  for (const target of [...seg.writeTargets, ...seg.readTargets]) {
    if (target.source !== "redirect") continue;
    const candidate = target.resolved ?? target.raw;
    if (/^\/dev\/(?:tcp|udp)\//i.test(candidate)) {
      return {
        decision: "high-risk",
        reasons: ["shell network device access (/dev/tcp or /dev/udp)"],
      };
    }
  }

  // 2. Recursively check embedded commands in $(...), backticks, <(...), unquoted heredocs.
  for (const embedded of seg.flags.embeddedCommands) {
    const inner = evaluateShellCommandTier1AtDepth(
      embedded,
      { cwd: seg.effectiveCwd, worktreeRoot: ctx.worktreeRoot },
      ctx.policy,
      ctx.depth + 1,
    );
    if (inner.decision === "high-risk") {
      return {
        decision: "high-risk",
        reasons: [`high-risk embedded command substitution: ${inner.reasons[0] ?? embedded}`],
      };
    }
  }

  // 3. Secret path protection across ALL read and write targets.
  for (const target of [...seg.writeTargets, ...seg.readTargets]) {
    if (target.dynamic) continue;
    const candidate = target.resolved ?? target.raw;
    if (isSecretTarget(candidate, seg.effectiveCwd, ctx.homeDir, ctx.policy.extraSecretPaths)) {
      return {
        decision: "high-risk",
        reasons: [`secret path access detected (${target.raw})`],
      };
    }
  }

  // 4. Privilege escalation, system mutation, and remote execution / exfiltration.
  if (PRIVILEGE_AND_SYSTEM_MUTATION.has(exe) || exe.startsWith("mkfs.")) {
    return { decision: "high-risk", reasons: [`privileged or system-mutating command (${exe})`] };
  }
  if (REMOTE_EXFIL_COMMANDS.has(exe)) {
    return { decision: "high-risk", reasons: [`remote access or network transfer command (${exe})`] };
  }
  if (exe === "rsync" && args.some((a) => isRemoteRsyncArg(a))) {
    return { decision: "high-risk", reasons: ["rsync targeting a remote host"] };
  }
  if (exe === "chmod" && hasAnyFlag(args, ["R", "--recursive"])) {
    return { decision: "high-risk", reasons: ["recursive chmod (`chmod -R`)"] };
  }
  if (exe === "kill" && isKill9(args)) {
    return { decision: "high-risk", reasons: ["forced process termination (`kill -9` / `SIGKILL`)"] };
  }

  // 5. Destructive `rm` checks (never auto-allow `rm -r`/`rm -f`/`rm -rf` in Tier 1).
  if (exe === "rm" && hasAnyShortOrLongFlag(args, ["r", "R", "f"], ["--recursive", "--force"])) {
    return { decision: "high-risk", reasons: ["destructive recursive or forced `rm`"] };
  }

  // 6. Write target boundary checks (redirects, tee, cp/mv/rm/sed -i/chmod/touch/mkdir).
  for (const target of seg.writeTargets) {
    if (target.dynamic || target.resolved === undefined) {
      return { decision: "high-risk", reasons: [`dynamic write target (${target.raw})`] };
    }
    const insideWorktree = isPathInsideRoots(target.resolved, seg.effectiveCwd, ctx.allowedRoots, ctx.homeDir);
    const isRedirectOrTee = target.source === "redirect" || target.source === "tee";
    const insideTmp = isRedirectOrTee && ctx.allowTmpRedirects && isPathInsideTmp(target.resolved, seg.effectiveCwd, ctx.homeDir);

    if (!insideWorktree && !insideTmp) {
      return {
        decision: "high-risk",
        reasons: [`write target outside worktree (${target.resolved})`],
      };
    }
    if (isGitInternalPath(target.resolved)) {
      return {
        decision: "high-risk",
        reasons: [`write target inside .git internals (${target.raw})`],
      };
    }
  }

  // 7. Destructive / dangerous Git checks.
  if (exe === "git") {
    const gitEval = evaluateGitSegment(seg, ctx);
    if (gitEval !== undefined) return gitEval;
  }

  // 8. Check `find -delete` / `find -exec <high-risk>`, nested `<shell> -c <high-risk>`, and `awk` system().
  if (exe === "find") {
    if (args.includes("-delete")) {
      return { decision: "high-risk", reasons: ["destructive `find -delete`"] };
    }
    const execRisk = checkFindExecRisk(args, seg.effectiveCwd, ctx);
    if (execRisk !== undefined) {
      return { decision: "high-risk", reasons: [execRisk] };
    }
  }
  if (SHELL_INTERPRETERS.has(exe)) {
    const inlineRisk = checkNestedShellC(args, seg.effectiveCwd, ctx);
    if (inlineRisk !== undefined) {
      return { decision: "high-risk", reasons: [inlineRisk] };
    }
    for (const body of seg.flags.heredocBodies) {
      if (!body.trim()) continue;
      const inner = evaluateShellCommandTier1AtDepth(
        body,
        { cwd: seg.effectiveCwd, worktreeRoot: ctx.worktreeRoot },
        ctx.policy,
        ctx.depth + 1,
      );
      if (inner.decision === "high-risk") {
        return {
          decision: "high-risk",
          reasons: [`high-risk command inside ${exe} heredoc: ${inner.reasons[0] ?? body.slice(0, 60)}`],
        };
      }
    }
  }
  if (exe === "awk" && args.some((a) => /\bsystem\s*\(/.test(a))) {
    return { decision: "high-risk", reasons: ["shell execution via `awk` system()"] };
  }

  // 9. Sensitive non-secret dotfiles (`.ssh/config`, `.ssh/known_hosts`, etc.) -> gray, never auto-allow.
  for (const target of [...seg.readTargets, ...seg.writeTargets]) {
    const candidate = target.resolved ?? target.raw;
    if (isSensitiveNonSecretPath(candidate)) {
      return {
        decision: "gray",
        reasons: [`sensitive dotfile/config access (${target.raw})`],
      };
    }
  }

  // 10. Command substitutions or process substitutions in arguments -> gray (never auto-allow in Tier 1).
  if (seg.flags.hasCommandSubstitution || seg.flags.hasProcessSubstitution) {
    return {
      decision: "gray",
      reasons: ["command or process substitution in arguments"],
    };
  }

  // 11. Custom user allowlist rules.
  if (ctx.policy.extraSafeCommands?.some((rule) => matchesSafePrefix(seg.canonical, rule))) {
    return { decision: "allow", reasons: [] };
  }

  // 12. Shell navigation & safe option builtins.
  if (exe === "cd" || exe === "pushd" || exe === "popd") {
    return { decision: "allow", reasons: [] };
  }
  if (exe === "set" && isSafeSetBuiltin(args)) {
    return { decision: "allow", reasons: [] };
  }

  // 13. Safe `tee` (write targets already verified inside worktree or `/tmp` above).
  if (exe === "tee") {
    if (seg.writeTargets.length > 0 && hasNonSecretDotfileWrite(seg.writeTargets, ctx.worktreeRoot)) {
      return { decision: "gray", reasons: ["writing to dotfile inside worktree via `tee`"] };
    }
    return { decision: "allow", reasons: [] };
  }

  // 14. Read-only inspection commands (if writing via redirect to a dotfile inside worktree -> gray).
  if (isSafeReadOnlySegment(exe, args)) {
    if (hasNonSecretDotfileWrite(seg.writeTargets, ctx.worktreeRoot)) {
      return { decision: "gray", reasons: ["redirecting output to dotfile inside worktree"] };
    }
    return { decision: "allow", reasons: [] };
  }

  // 15. Safe project build / test / typecheck / lint commands strictly inside worktree/cwd.
  if (isSafeBuildOrTestSegment(exe, args)) {
    if (seg.cwdUncertain) {
      return { decision: "gray", reasons: ["working directory is uncertain for build/test command"] };
    }
    const cwdInside = isPathInsideRoots(seg.effectiveCwd, seg.effectiveCwd, ctx.allowedRoots, ctx.homeDir);
    if (!cwdInside) {
      return { decision: "gray", reasons: [`build/test command runs outside worktree (${seg.effectiveCwd})`] };
    }
    return { decision: "allow", reasons: [] };
  }

  // Everything else falls cleanly into Tier 2 gray zone.
  reasons.push(`command requires contextual review (${exe || "unknown"})`);
  return { decision: "gray", reasons };
}

function evaluateGitSegment(
  seg: AnalyzedSegment,
  ctx: SegmentEvalContext,
): { decision: Tier1Decision; reasons: string[] } {
  if (seg.flags.gitDangerousConfigs.length > 0) {
    return {
      decision: "high-risk",
      reasons: [`dangerous git global option (${seg.flags.gitDangerousConfigs.join(", ")})`],
    };
  }

  const parsed = parseGitSubcommandAndArgs(seg.args);
  if (!parsed) {
    return { decision: "gray", reasons: ["unrecognized git invocation"] };
  }

  const { subcommand, subArgs } = parsed;
  const sub = subcommand.toLowerCase();

  // Hard high-risk git operations.
  if (sub === "filter-branch" || sub === "filter-repo") {
    return { decision: "high-risk", reasons: [`history-rewriting git command (git ${sub})`] };
  }
  if (sub === "reset" && (subArgs.includes("--hard") || subArgs.includes("--merge"))) {
    return { decision: "high-risk", reasons: ["destructive `git reset --hard`"] };
  }
  if (sub === "clean" && hasAnyShortOrLongFlag(subArgs, ["f"], ["--force"])) {
    return { decision: "high-risk", reasons: ["destructive `git clean -f`"] };
  }
  if (sub === "push") {
    if (
      hasAnyShortOrLongFlag(subArgs, ["f"], ["--force", "--force-with-lease", "--force-if-includes", "--delete"]) ||
      subArgs.some((a) => a.startsWith("--force-with-lease=") || (a.startsWith("+") && a.length > 1))
    ) {
      return { decision: "high-risk", reasons: ["destructive force or delete `git push`"] };
    }
    return { decision: "gray", reasons: ["remote `git push` requires contextual review"] };
  }
  if (sub === "branch" && hasAnyShortOrLongFlag(subArgs, ["D"], [])) {
    return { decision: "high-risk", reasons: ["forced branch deletion (`git branch -D`)"] };
  }
  if (sub === "checkout") {
    const dashIdx = subArgs.indexOf("--");
    const afterDash = dashIdx >= 0 ? subArgs.slice(dashIdx + 1) : [];
    if (
      hasAnyShortOrLongFlag(subArgs, ["f"], ["--force"]) ||
      afterDash.includes(".") ||
      subArgs.includes(".")
    ) {
      return { decision: "high-risk", reasons: ["destructive `git checkout` discarding working tree changes"] };
    }
    return { decision: "gray", reasons: ["`git checkout` requires contextual review"] };
  }
  if (sub === "restore" && subArgs.includes(".")) {
    return { decision: "high-risk", reasons: ["destructive `git restore .` discarding working tree changes"] };
  }

  // Unknown `-c` keys escalate to gray.
  if (seg.flags.gitUnsafeConfigs.length > 0) {
    return {
      decision: "gray",
      reasons: [`non-standard git -c config (${seg.flags.gitUnsafeConfigs.join(", ")})`],
    };
  }

  // Check unsafe subcommand options (`--ext-diff`, `--textconv`, `--output`, `--exec`).
  if (
    subArgs.some(
      (a) =>
        UNSAFE_GIT_SUB_FLAGS.has(a) ||
        a.startsWith("--output=") ||
        a.startsWith("--exec="),
    )
  ) {
    return { decision: "high-risk", reasons: [`unsafe git ${sub} flag`] };
  }

  const cwdInside =
    !seg.cwdUncertain &&
    isPathInsideRoots(seg.effectiveCwd, seg.effectiveCwd, ctx.allowedRoots, ctx.homeDir);

  // `git config` handling.
  if (sub === "config") {
    const isGlobalOrSystem =
      subArgs.includes("--global") || subArgs.includes("--system") || subArgs.includes("-f") || subArgs.includes("--file") || subArgs.some((a) => a.startsWith("--file="));
    const isReadOnly =
      subArgs.includes("--list") ||
      subArgs.includes("-l") ||
      subArgs.includes("--get") ||
      subArgs.includes("--get-all") ||
      subArgs.includes("--show-origin");
    const positionalConfigArgs = subArgs.filter((a) => !a.startsWith("-"));
    const key = positionalConfigArgs[0]?.toLowerCase() ?? "";

    if (
      !isReadOnly &&
      (key.startsWith("core.") ||
        key.startsWith("alias.") ||
        key.startsWith("credential.") ||
        key.startsWith("filter.") ||
        key === "diff.external")
    ) {
      return { decision: "high-risk", reasons: [`dangerous git config mutation (${key})`] };
    }
    if (isGlobalOrSystem && !isReadOnly) {
      return { decision: "high-risk", reasons: ["mutating global or system git config outside worktree"] };
    }
    if (isReadOnly) {
      return cwdInside
        ? { decision: "allow", reasons: [] }
        : { decision: "gray", reasons: ["read-only git config outside worktree"] };
    }
    if (key === "user.name" || key === "user.email") {
      if (!cwdInside) {
        return { decision: "high-risk", reasons: [`git config ${key} targeting repository outside worktree`] };
      }
      return { decision: "allow", reasons: [] };
    }
    return { decision: "gray", reasons: [`git config mutation (${key || "unknown"})`] };
  }

  // Read-only git subcommands.
  if (SAFE_GIT_READ_SUBCOMMANDS.has(sub)) {
    return cwdInside
      ? { decision: "allow", reasons: [] }
      : { decision: "gray", reasons: [`git ${sub} outside worktree (${seg.effectiveCwd})`] };
  }

  if (sub === "branch") {
    if (hasAnyShortOrLongFlag(subArgs, ["d", "f", "m", "M", "c", "C"], ["--delete", "--force", "--move", "--copy"])) {
      return { decision: "gray", reasons: ["git branch mutation requires contextual review"] };
    }
    return cwdInside
      ? { decision: "allow", reasons: [] }
      : { decision: "gray", reasons: [`git branch outside worktree (${seg.effectiveCwd})`] };
  }

  if (sub === "tag") {
    const isList =
      subArgs.length === 0 ||
      subArgs.includes("-l") ||
      subArgs.includes("--list");
    if (isList && !hasAnyShortOrLongFlag(subArgs, ["d", "f"], ["--delete", "--force"])) {
      return cwdInside
        ? { decision: "allow", reasons: [] }
        : { decision: "gray", reasons: ["git tag list outside worktree"] };
    }
    return { decision: "gray", reasons: ["git tag creation/deletion requires review"] };
  }

  if (sub === "stash") {
    const action = subArgs.find((a) => !a.startsWith("-")) ?? "";
    if (action === "list" || action === "show") {
      return cwdInside
        ? { decision: "allow", reasons: [] }
        : { decision: "gray", reasons: ["git stash inspection outside worktree"] };
    }
    return { decision: "gray", reasons: [`git stash ${action || "push"} requires review`] };
  }

  if (sub === "remote") {
    const action = subArgs.find((a) => !a.startsWith("-")) ?? "";
    if (action === "" || action === "show" || action === "get-url") {
      return cwdInside
        ? { decision: "allow", reasons: [] }
        : { decision: "gray", reasons: ["git remote inspection outside worktree"] };
    }
    return { decision: "gray", reasons: [`git remote ${action} requires review`] };
  }

  // Safe local write git subcommands (`add`, `commit`) strictly inside worktree.
  if (sub === "add" || sub === "commit") {
    if (!cwdInside) {
      return {
        decision: "high-risk",
        reasons: [`git ${sub} targeting repository outside worktree (${seg.effectiveCwd})`],
      };
    }
    return { decision: "allow", reasons: [] };
  }

  // Other mutating git commands outside worktree -> high-risk; inside worktree -> gray.
  if (["merge", "rebase", "cherry-pick", "revert", "am", "apply", "rm", "mv"].includes(sub)) {
    if (!cwdInside) {
      return {
        decision: "high-risk",
        reasons: [`mutating git ${sub} targeting repository outside worktree (${seg.effectiveCwd})`],
      };
    }
    return { decision: "gray", reasons: [`git ${sub} requires contextual review`] };
  }

  return { decision: "gray", reasons: [`git ${sub} requires contextual review`] };
}

function parseGitSubcommandAndArgs(
  args: readonly string[],
): { subcommand: string; subArgs: readonly string[] } | undefined {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (
      arg === "-C" ||
      arg === "-c" ||
      arg === "--git-dir" ||
      arg === "--work-tree" ||
      arg === "--namespace" ||
      arg === "--super-prefix" ||
      arg === "--exec-path" ||
      arg === "--config-env"
    ) {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i += 1;
      continue;
    }
    return { subcommand: arg, subArgs: args.slice(i + 1) };
  }
  return undefined;
}

function isSafeReadOnlySegment(exe: string, args: readonly string[]): boolean {
  if (ALWAYS_SAFE_READ_ONLY.has(exe)) return true;

  switch (exe) {
    case "command":
      return args.includes("-v") || args.includes("-V");
    case "find":
      return !args.some((a) =>
        ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls", "-fprint", "-fprint0", "-fprintf"].includes(a),
      );
    case "rg":
      return !args.some(
        (a) =>
          a === "--pre" ||
          a.startsWith("--pre=") ||
          a === "--hostname-bin" ||
          a.startsWith("--hostname-bin=") ||
          a === "-z" ||
          a === "--search-zip",
      );
    case "fd":
      return !args.some((a) => ["-x", "-X", "--exec", "--exec-batch"].includes(a));
    case "yq":
      return !args.some((a) => a === "-i" || a === "--inplace");
    case "sort":
      return !args.some((a) => a === "-o" || a === "--output" || a.startsWith("--output="));
    case "base64":
      return !args.some((a) => a === "-o" || a === "--output" || a.startsWith("--output=") || (a.startsWith("-o") && a !== "-o"));
    case "sed":
      return isSafeSedReadOnly(args);
    case "awk":
      return isSafeAwkReadOnly(args);
    default:
      return false;
  }
}

function isSafeSedReadOnly(args: readonly string[]): boolean {
  if (!args.includes("-n") && !args.includes("--quiet") && !args.includes("--silent")) {
    return false;
  }
  for (const a of args) {
    if (a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place")) return false;
    if (a === "-f" || a === "--file" || a.startsWith("--file=")) return false;
  }
  // Verify the sed script expression contains no `e` (execute) or `w` (write file) commands.
  const scriptIdx = args.findIndex((a) => !a.startsWith("-"));
  if (scriptIdx === -1) return false;
  const script = args[scriptIdx]!;
  if (/(?:^|[;}\s])[ew](?:\s|$)/i.test(script)) return false;
  return true;
}

function isSafeAwkReadOnly(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === "-i" || a === "--include" || a === "-f" || a === "--file") return false;
    if (/\bsystem\s*\(/.test(a)) return false;
    if (/\bgetline\b/.test(a)) return false;
    if (/(?:^|[^!=<>])>(?!=)/.test(a)) return false;
  }
  return true;
}

function isSafeBuildOrTestSegment(exe: string, args: readonly string[]): boolean {
  const first = args[0]?.toLowerCase();
  const second = args[1]?.toLowerCase();

  if (exe === "bun") {
    if (first === "test") return true;
    if (first === "run" && isSafeScriptName(second)) return true;
    if (first === "x") {
      if (second !== undefined && SAFE_TOOL_RUNNERS.has(second)) return true;
      if (second === "prettier" && isPrettierCheck(args.slice(2))) return true;
    }
    return false;
  }
  if (exe === "bunx") {
    if (first !== undefined && SAFE_TOOL_RUNNERS.has(first)) return true;
    if (first === "prettier" && isPrettierCheck(args.slice(1))) return true;
    return false;
  }
  if (exe === "npm" || exe === "pnpm" || exe === "yarn") {
    if (first === "test") return true;
    if (first === "run" && isSafeScriptName(second)) return true;
    if ((exe === "pnpm" || exe === "yarn") && isSafeScriptName(first)) return true;
    return false;
  }
  if (exe === "cargo") {
    if (first === "test" || first === "check" || first === "clippy" || first === "build") return true;
    if (first === "fmt" && args.includes("--check")) return true;
    return false;
  }
  if (exe === "go") {
    return first === "test" || first === "vet" || first === "build";
  }
  if (exe === "vitest" || exe === "jest" || exe === "pytest" || exe === "tsc" || exe === "tsgo") {
    return true;
  }
  if (exe === "eslint" || exe === "biome" || exe === "oxlint") {
    return true;
  }
  if (exe === "ruff") {
    return first === "check" || (first === "format" && args.includes("--check")) || first === undefined;
  }
  if (exe === "prettier") {
    return isPrettierCheck(args);
  }
  return false;
}

function isPrettierCheck(args: readonly string[]): boolean {
  return (
    (args.includes("--check") || args.includes("-c") || args.includes("--list-different") || args.includes("-l")) &&
    !args.includes("--write") &&
    !args.includes("-w")
  );
}

function isSafeSetBuiltin(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "-o" || a === "+o") {
      const opt = args[i + 1];
      if (!opt || !["pipefail", "errexit", "nounset", "xtrace", "noclobber"].includes(opt)) {
        return false;
      }
      i += 2;
      continue;
    }
    if (/^[-+][euxv]+$/.test(a)) {
      i += 1;
      continue;
    }
    return false;
  }
  return true;
}

function isRemoteRsyncArg(arg: string): boolean {
  if (arg.startsWith("-")) return false;
  if (arg.startsWith("rsync://")) return true;
  // Exclude Windows drive paths `C:\...` and local paths containing `/` before `:`.
  return /^[^/:\\]{2,}:/.test(arg);
}

function isKill9(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "-9" || a === "-KILL" || a === "-SIGKILL") return true;
    if ((a === "-s" || a === "-n" || a === "--signal") && i + 1 < args.length) {
      const sig = args[i + 1]!.toUpperCase();
      if (sig === "9" || sig === "KILL" || sig === "SIGKILL") return true;
    }
    if (a.startsWith("--signal=")) {
      const sig = a.slice("--signal=".length).toUpperCase();
      if (sig === "9" || sig === "KILL" || sig === "SIGKILL") return true;
    }
  }
  return false;
}

function hasAnyFlag(args: readonly string[], flags: readonly string[]): boolean {
  for (const a of args) {
    if (a === "--") break;
    if (flags.includes(a)) return true;
    if (a.startsWith("-") && !a.startsWith("--")) {
      for (const f of flags) {
        if (f.length === 1 && a.slice(1).includes(f)) return true;
      }
    }
  }
  return false;
}

function hasAnyShortOrLongFlag(
  args: readonly string[],
  shortChars: readonly string[],
  longFlags: readonly string[],
): boolean {
  for (const a of args) {
    if (a === "--") break;
    if (longFlags.includes(a)) return true;
    if (a.startsWith("-") && !a.startsWith("--")) {
      const letters = a.slice(1);
      if (shortChars.some((ch) => letters.includes(ch))) return true;
    }
  }
  return false;
}

function matchesSafePrefix(canonical: string, rule: string): boolean {
  const clean = rule.trim();
  if (!clean) return false;
  if (clean.endsWith(":*")) {
    const prefix = clean.slice(0, -2);
    return canonical === prefix || canonical.startsWith(`${prefix} `);
  }
  return canonical === clean || canonical.startsWith(`${clean} `);
}

function hasNonSecretDotfileWrite(targets: readonly TargetPath[], worktreeRoot: string): boolean {
  return targets.some(
    (t) => t.resolved !== undefined && isDotfileRelativeToRoot(t.resolved, worktreeRoot),
  );
}

function checkFindExecRisk(
  args: readonly string[],
  effectiveCwd: string,
  ctx: SegmentEvalContext,
): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a !== "-exec" && a !== "-execdir" && a !== "-ok" && a !== "-okdir") continue;
    const cmdTokens: string[] = [];
    for (let j = i + 1; j < args.length; j += 1) {
      const t = args[j]!;
      if (t === ";" || t === "+") break;
      cmdTokens.push(t);
    }
    if (cmdTokens.length === 0) continue;
    const inner = evaluateShellCommandTier1AtDepth(
      cmdTokens.join(" "),
      { cwd: effectiveCwd, worktreeRoot: ctx.worktreeRoot },
      ctx.policy,
      ctx.depth + 1,
    );
    if (inner.decision === "high-risk") {
      return `high-risk command inside \`find ${a}\`: ${inner.reasons[0] ?? cmdTokens[0]}`;
    }
  }
  return undefined;
}

function checkNestedShellC(
  args: readonly string[],
  effectiveCwd: string,
  ctx: SegmentEvalContext,
): string | undefined {
  for (let i = 0; i < args.length - 1; i += 1) {
    const a = args[i]!;
    if (a === "--" || !a.startsWith("-")) break;
    if (/^-[^-]*c[^-]*$/.test(a) || a === "-c") {
      const payload = args[i + 1]!;
      const inner = evaluateShellCommandTier1AtDepth(
        payload,
        { cwd: effectiveCwd, worktreeRoot: ctx.worktreeRoot },
        ctx.policy,
        ctx.depth + 1,
      );
      if (inner.decision === "high-risk") {
        return `high-risk nested shell command: ${inner.reasons[0] ?? payload.slice(0, 60)}`;
      }
      return undefined;
    }
  }
  return undefined;
}

function dedupeReasons(reasons: readonly string[]): string[] {
  return [...new Set(reasons.filter((r) => r.length > 0))];
}

// ---------------------------------------------------------------------------
// Non-shell file tool Tier 1 evaluation
// ---------------------------------------------------------------------------

const SAFE_READ_FILE_TOOLS: ReadonlySet<string> = new Set(["read", "glob", "grep", "ls"]);
const SAFE_EDIT_FILE_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "notebookedit",
  "filechange",
]);

/**
 * Deterministically classify non-shell file tools (`Read`, `Glob`, `Grep`, `LS`,
 * `Edit`, `Write`, `NotebookEdit`, Codex `fileChange`) against worktree and secret boundaries.
 */
export function evaluateFileToolTier1(input: FileToolEvaluationInput): Tier1Result {
  const policy = input.policy ?? {};
  const homeDir = policy.homeDir ?? os.homedir();
  const baseCwd = path.resolve(expandHomePath(input.cwd || input.worktreeRoot || process.cwd(), homeDir));
  const worktreeRoot = path.resolve(expandHomePath(input.worktreeRoot || baseCwd, homeDir));
  const allowedRoots = [worktreeRoot, ...(policy.extraAllowedRoots ?? [])];

  const toolLower = input.tool.toLowerCase();
  const isEdit = input.kind === "edit" || SAFE_EDIT_FILE_TOOLS.has(toolLower);
  const isRead = !isEdit && (input.kind === "read" || input.kind === "search" || SAFE_READ_FILE_TOOLS.has(toolLower));

  const canonicalCommands = input.paths.length > 0
    ? input.paths.map((p) => `${input.tool} ${p}`)
    : [input.tool];

  if (!isEdit && !isRead) {
    return {
      decision: "gray",
      reasons: [`non-file tool requires review (${input.tool})`],
      canonicalCommands,
      worktreeRoot,
    };
  }

  if (input.paths.length === 0) {
    return {
      decision: isEdit ? "high-risk" : "gray",
      reasons: [`${input.tool} has no statically resolvable target path`],
      canonicalCommands,
      worktreeRoot,
    };
  }

  let hasGray = false;
  const reasons: string[] = [];

  for (const rawPath of input.paths) {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return {
        decision: isEdit ? "high-risk" : "gray",
        reasons: [`empty target path for ${input.tool}`],
        canonicalCommands,
        worktreeRoot,
      };
    }

    const resolved = resolveAgainstCwd(trimmed, baseCwd, homeDir);

    // 1. Secret paths are ALWAYS high-risk.
    if (isSecretTarget(trimmed, baseCwd, homeDir, policy.extraSecretPaths)) {
      return {
        decision: "high-risk",
        reasons: [`secret path access via ${input.tool} (${rawPath})`],
        canonicalCommands,
        worktreeRoot,
      };
    }

    // 2. `.git` internals edit is always high-risk.
    if (isEdit && isGitInternalPath(resolved)) {
      return {
        decision: "high-risk",
        reasons: [`${input.tool} targets .git internals (${rawPath})`],
        canonicalCommands,
        worktreeRoot,
      };
    }

    const insideWorktree = isPathInsideRoots(trimmed, baseCwd, allowedRoots, homeDir);

    // 3. Outside worktree handling.
    if (!insideWorktree) {
      if (isEdit) {
        const insideTmp = isPathInsideTmp(trimmed, baseCwd, homeDir);
        if (insideTmp) {
          hasGray = true;
          reasons.push(`${input.tool} targets /tmp outside worktree (${resolved})`);
          continue;
        }
        return {
          decision: "high-risk",
          reasons: [`${input.tool} writes outside worktree (${resolved})`],
          canonicalCommands,
          worktreeRoot,
        };
      }
      hasGray = true;
      reasons.push(
        isSensitiveNonSecretPath(resolved)
          ? `reading sensitive dotfile (${rawPath})`
          : `${input.tool} reads outside worktree (${resolved})`,
      );
      continue;
    }

    // 4. Non-secret dotfiles/configs inside worktree -> gray (not hard-denied / high-risk).
    if (isDotfileRelativeToRoot(resolved, worktreeRoot)) {
      hasGray = true;
      reasons.push(`dotfile/config access inside worktree (${rawPath})`);
    }
  }

  return {
    decision: hasGray ? "gray" : "allow",
    reasons: dedupeReasons(reasons),
    canonicalCommands,
    worktreeRoot,
  };
}
