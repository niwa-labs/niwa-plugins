/**
 * Shell wrapper and `env` flag stripping for `@niwa-labs/niwa-gate`.
 *
 * Strips leading `K=V` assignments, `env` flags (`-u VAR`, `--unset=VAR`, `-i`,
 * `-C DIR`, `--chdir=DIR`, `--`, `K=V`), and transparent execution wrappers
 * (`nohup`, `setsid`, `nice`, `timeout`, `command`, `xargs`, `parallel`, `watch`,
 * `time`, `builtin`) while preserving privilege/shell-eval boundaries (`sudo`,
 * `su`, `doas`, `pkexec`, `exec`, `eval`).
 */

import { shellTokenizeDetailed } from "./tokenize.ts";
import type { ShellToken } from "./tokenize.ts";

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const POSIX_SHELL_NAMES: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
]);

const XARGS_VALUED_SHORT = /^-[dEILnPs]$/;
const WATCH_VALUED_SHORT = /^-n$/;
const PARALLEL_VALUED_SHORT = /^-[dEIjLNnPs]$/;

export interface EnvStripResult {
  readonly nextIndex: number;
  readonly envAssignments: readonly string[];
  readonly envUnsets: readonly string[];
  readonly envChdir?: string;
  readonly envChdirDynamic: boolean;
}

export interface WrapperStripResult {
  readonly startIndex: number;
  readonly envAssignments: readonly string[];
  readonly envUnsets: readonly string[];
  readonly envChdir?: string;
  readonly envChdirDynamic: boolean;
  readonly wrappers: readonly string[];
}

export interface OuterShellUnwrap {
  readonly shell: string;
  readonly script: string;
  readonly dynamicOuterPayload: boolean;
}

export function executableBasename(raw: string): string {
  const normalized = raw.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

/**
 * Strip leading `K=V` assignments and `env` invocations with POSIX/GNU/BSD flags:
 *   - `env -u VAR` / `env -uVAR` / `env --unset=VAR` / `env --unset VAR`
 *   - `env -i` / `env --ignore-environment` / `env -`
 *   - `env -C DIR` / `env -CDIR` / `env --chdir=DIR` / `env --chdir DIR`
 *   - `env -0` / `env --null` / `env -v` / `env --debug`
 *   - `env --`
 *   - `env K=V ... cmd`
 *
 * Bare `env` (no trailing command) and unsupported flags such as `env -S` are
 * NOT stripped so the policy layer evaluates `env` conservatively.
 */
export function consumeEnvPrefix(tokens: readonly ShellToken[], startIndex = 0): EnvStripResult {
  let i = startIndex;
  const envAssignments: string[] = [];
  const envUnsets: string[] = [];
  let envChdir: string | undefined;
  let envChdirDynamic = false;

  // Bare leading K=V assignments.
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (!ENV_ASSIGNMENT_RE.test(tok.value)) break;
    envAssignments.push(tok.value);
    i += 1;
  }

  // Optional `env` (or `/usr/bin/env`) wrapper.
  if (i < tokens.length && executableBasename(tokens[i]!.value) === "env") {
    let j = i + 1;
    const localUnsets: string[] = [];
    const localAssignments: string[] = [];
    let localChdir: string | undefined;
    let localChdirDynamic = false;
    let supported = true;

    while (j < tokens.length) {
      const tok = tokens[j]!;
      const t = tok.value;

      if (t === "--") {
        j += 1;
        break;
      }
      if (t === "-" || t === "-i" || t === "--ignore-environment" || t === "-0" || t === "--null" || t === "-v" || t === "--debug") {
        j += 1;
        continue;
      }
      if (t === "-u" || t === "--unset") {
        const next = tokens[j + 1];
        if (!next) {
          supported = false;
          break;
        }
        localUnsets.push(next.value);
        j += 2;
        continue;
      }
      if (t.startsWith("-u") && t.length > 2) {
        localUnsets.push(t.slice(2));
        j += 1;
        continue;
      }
      if (t.startsWith("--unset=")) {
        localUnsets.push(t.slice("--unset=".length));
        j += 1;
        continue;
      }
      if (t === "-C" || t === "--chdir") {
        const next = tokens[j + 1];
        if (!next) {
          supported = false;
          break;
        }
        localChdir = next.value;
        localChdirDynamic = next.pathSyntax.dynamic || next.pathSyntax.glob;
        j += 2;
        continue;
      }
      if (t.startsWith("-C") && t.length > 2) {
        localChdir = t.slice(2);
        localChdirDynamic = tok.pathSyntax.dynamic || tok.pathSyntax.glob;
        j += 1;
        continue;
      }
      if (t.startsWith("--chdir=")) {
        localChdir = t.slice("--chdir=".length);
        localChdirDynamic = tok.pathSyntax.dynamic || tok.pathSyntax.glob;
        j += 1;
        continue;
      }
      // Combined short boolean flags like `-iv` (but NOT `-S` split-string or unknown flags).
      if (/^-[iv0]+$/.test(t)) {
        j += 1;
        continue;
      }
      if (t.startsWith("-")) {
        // Unknown or complex flag (e.g. `-S` / `--split-string`): bail conservatively.
        supported = false;
        break;
      }
      if (ENV_ASSIGNMENT_RE.test(t)) {
        localAssignments.push(t);
        j += 1;
        continue;
      }
      break;
    }

    // Consume trailing K=V assignments after `--` if present before the executable.
    if (supported) {
      while (j < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[j]!.value)) {
        localAssignments.push(tokens[j]!.value);
        j += 1;
      }
    }

    // Only advance past `env` when a real command token remains after it.
    if (supported && j < tokens.length) {
      i = j;
      envUnsets.push(...localUnsets);
      envAssignments.push(...localAssignments);
      if (localChdir !== undefined) {
        envChdir = localChdir;
        envChdirDynamic = localChdirDynamic;
      }
    }
  }

  return {
    nextIndex: i,
    envAssignments,
    envUnsets,
    ...(envChdir === undefined ? {} : { envChdir }),
    envChdirDynamic,
  };
}

function consumeValuedShortFlagPrefix(
  tokens: readonly string[],
  startIdx: number,
  valuedShort: RegExp,
): number {
  let j = startIdx;
  while (j < tokens.length) {
    const t = tokens[j] ?? "";
    if (t === "--") {
      j += 1;
      break;
    }
    if (!t.startsWith("-")) break;
    if (valuedShort.test(t)) j += 2;
    else j += 1;
  }
  return j;
}

function consumeCommandBuiltinPrefix(tokens: readonly string[], startIdx: number): number | undefined {
  let j = startIdx + 1;
  while (j < tokens.length) {
    const t = tokens[j] ?? "";
    if (t === "-v" || t === "-V" || t === "--help" || t === "--version") return undefined;
    if (t === "-p") {
      j += 1;
      continue;
    }
    if (t === "--") {
      j += 1;
      break;
    }
    break;
  }
  return j;
}

function consumeNicePrefix(tokens: readonly string[], startIdx: number): number | undefined {
  let j = startIdx + 1;
  while (j < tokens.length) {
    const t = tokens[j] ?? "";
    if (t === "--") {
      j += 1;
      break;
    }
    if (t === "-n" && /^-?\d+$/.test(tokens[j + 1] ?? "")) {
      j += 2;
      continue;
    }
    if (/^-\d+$/.test(t)) {
      j += 1;
      continue;
    }
    if (/^--adjustment(?:=|$)/.test(t)) {
      if (t.includes("=")) j += 1;
      else if (/^-?\d+$/.test(tokens[j + 1] ?? "")) j += 2;
      else return undefined;
      continue;
    }
    break;
  }
  return j;
}

function consumeTimeoutPrefix(tokens: readonly string[], startIdx: number): number | undefined {
  let j = startIdx + 1;
  while (j < tokens.length) {
    const t = tokens[j] ?? "";
    if (!t.startsWith("-")) break;
    if (t === "-k" || t === "--kill-after" || t === "-s" || t === "--signal") {
      j += 2;
      continue;
    }
    if (t === "--preserve-status" || t === "--foreground" || t === "-v" || t === "--verbose") {
      j += 1;
      continue;
    }
    if (t.startsWith("--kill-after=") || t.startsWith("--signal=")) {
      j += 1;
      continue;
    }
    return undefined;
  }
  const dur = tokens[j] ?? "";
  if (!/^(?:inf|infinity|\d+(?:\.\d+)?[smhd]?(?:\d+[smhd])*)$/i.test(dur)) return undefined;
  return j + 1;
}

function consumeTimePrefix(tokens: readonly string[], startIdx: number): number {
  let j = startIdx + 1;
  while (j < tokens.length) {
    const t = tokens[j] ?? "";
    if (t === "--") {
      j += 1;
      break;
    }
    if (t === "-p" || t === "-l" || t === "-v") {
      j += 1;
      continue;
    }
    break;
  }
  return j;
}

/**
 * Iteratively strip env prefixes and transparent shell wrappers (bounded depth).
 */
export function stripEnvAndWrappers(tokens: readonly ShellToken[]): WrapperStripResult {
  const values = tokens.map((t) => t.value);
  const envAssignments: string[] = [];
  const envUnsets: string[] = [];
  const wrappers: string[] = [];
  let envChdir: string | undefined;
  let envChdirDynamic = false;

  let i = 0;
  for (let depth = 0; depth < 6 && i < tokens.length; depth += 1) {
    const envRes = consumeEnvPrefix(tokens, i);
    if (envRes.nextIndex > i) {
      envAssignments.push(...envRes.envAssignments);
      envUnsets.push(...envRes.envUnsets);
      if (envRes.envChdir !== undefined) {
        envChdir = envRes.envChdir;
        envChdirDynamic = envRes.envChdirDynamic;
      }
      i = envRes.nextIndex;
      continue;
    }

    const head = values[i];
    if (!head) break;
    const exe = executableBasename(head).toLowerCase();
    let next: number | undefined;

    switch (exe) {
      case "nohup":
        next = i + 1;
        break;
      case "setsid":
        next = consumeValuedShortFlagPrefix(values, i + 1, /^$/);
        break;
      case "xargs":
        next = consumeValuedShortFlagPrefix(values, i + 1, XARGS_VALUED_SHORT);
        break;
      case "command":
        next = consumeCommandBuiltinPrefix(values, i);
        break;
      case "nice":
        next = consumeNicePrefix(values, i);
        break;
      case "timeout":
        next = consumeTimeoutPrefix(values, i);
        break;
      case "parallel":
        next = consumeValuedShortFlagPrefix(values, i + 1, PARALLEL_VALUED_SHORT);
        break;
      case "watch":
        next = consumeValuedShortFlagPrefix(values, i + 1, WATCH_VALUED_SHORT);
        break;
      case "time":
        next = consumeTimePrefix(values, i);
        break;
      case "builtin":
        next = i + 1;
        break;
      default:
        break;
    }

    if (next === undefined || next <= i || next >= tokens.length) break;
    wrappers.push(exe);
    i = next;
  }

  return {
    startIndex: i,
    envAssignments,
    envUnsets,
    ...(envChdir === undefined ? {} : { envChdir }),
    envChdirDynamic,
    wrappers,
  };
}

/**
 * Detect whether a command string is a single `<shell> [-l] -c "<script>"`
 * wrapper (with no surrounding top-level operators or redirects) and extract
 * its inner script.
 */
export function extractOuterShellWrapper(command: string): OuterShellUnwrap | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  // Quickly verify there are no unquoted command separators or redirects at top level.
  if (hasUnquotedTopLevelSeparatorOrRedirect(trimmed)) return undefined;

  const tokenized = shellTokenizeDetailed(trimmed);
  if (tokenized.unclosedQuote || tokenized.malformedExpansion) return undefined;
  const tokens = tokenized.tokens;
  if (tokens.length < 3) return undefined;

  // Allow optional env prefix before the shell executable (e.g. `env -u FOO /bin/zsh -lc '...'`).
  const env = consumeEnvPrefix(tokens, 0);
  const headIdx = env.nextIndex;
  if (headIdx >= tokens.length) return undefined;

  const shellToken = tokens[headIdx]!;
  const shellName = executableBasename(shellToken.value).toLowerCase();
  if (!POSIX_SHELL_NAMES.has(shellName)) return undefined;

  // Walk shell startup flags until we find `-c` / `-lc` / `-ec` etc.
  let flagIdx = headIdx + 1;
  while (flagIdx < tokens.length - 1) {
    const flag = tokens[flagIdx]!.value;
    if (flag === "--" || !flag.startsWith("-")) return undefined;
    if (/^-[^-]*c[^-]*$/.test(flag) || flag === "-c") {
      const payloadIdx = flagIdx + 1;
      // Only unwrap when the `-c` script is the sole payload (optional `$0` args after are ok only if none).
      if (payloadIdx !== tokens.length - 1) return undefined;
      const payload = tokens[payloadIdx]!;
      return {
        shell: shellToken.value,
        script: payload.value,
        dynamicOuterPayload: !payload.singleQuotedOnly && payload.pathSyntax.dynamic,
      };
    }
    if (/^(?:-[^-]*[oO]|--rcfile|--init-file)$/.test(flag)) {
      flagIdx += 2;
      continue;
    }
    flagIdx += 1;
  }

  return undefined;
}

function hasUnquotedTopLevelSeparatorOrRedirect(input: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === ";" || ch === "|" || ch === "&" || ch === ">" || ch === "<" || ch === "\n") {
      return true;
    }
  }
  return false;
}
