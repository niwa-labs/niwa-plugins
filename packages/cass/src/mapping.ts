/**
 * Canonical root matching, per-source coverage checks, and native session ID extraction between
 * `cass` connectors and Niwa storage groups.
 *
 * Only formats whose storage layout and native session identifiers map losslessly between `cass`
 * and Niwa are accelerated. Unsupported harnesses (such as minimax/mcode/ncode, agy, zcode,
 * deepseek, custom homes, pi subagent `run-N/session.jsonl`, and sessions modified after `cass`'s
 * last index timestamp) always stay on Niwa's native FTS5.
 */

import { realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/** Niwa storage formats that `cass` indexes with clean root and native-ID parity. */
export type SupportedCassFormat = "claude" | "codex" | "pi" | "grok" | "opencode";

/** Mapping from Niwa `storageGroup().format` to `cass` connector / `--agent` slug. */
export const FORMAT_TO_CASS_AGENT: Readonly<Record<SupportedCassFormat, string>> = {
  claude: "claude_code",
  codex: "codex",
  pi: "pi_agent",
  grok: "grok",
  opencode: "opencode",
};

/** Reverse mapping from `cass` connector / hit `agent` slug to Niwa `storageGroup().format`. */
export const CASS_AGENT_TO_FORMAT: Readonly<Record<string, SupportedCassFormat>> = {
  claude_code: "claude",
  codex: "codex",
  pi_agent: "pi",
  grok: "grok",
  opencode: "opencode",
};

const CLAUDE_SESSION_FILE = /^[0-9a-fA-F-]{36}\.jsonl$/;
const CLAUDE_SUBAGENT_FILE = /^agent-(.+)\.jsonl$/;
const CODEX_ROLLOUT_FILE = /^rollout-.+-([0-9a-fA-F-]{36})\.jsonl$/;
const PI_SESSION_DIR = /^--.+--$/;
const PI_SESSION_FILE =
  /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/;
const PI_NOT_A_SESSION = [".pass1.jsonl", "run-history.jsonl"];

/** Type guard for formats supported cleanly by `@niwa-labs/niwa-cass`. */
export function isSupportedCassFormat(format: string): format is SupportedCassFormat {
  return format in FORMAT_TO_CASS_AGENT;
}

/**
 * Resolve symlinks as deeply as the filesystem allows, falling back to resolving the deepest
 * existing ancestor so symlinked roots (e.g. `~/.claude/projects` -> `~/.claude-my/projects` or
 * macOS `/tmp` -> `/private/tmp`) compare canonically even for non-existent leaf paths.
 */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const tail: string[] = [];
    let current = absolute;
    for (;;) {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.push(basename(current));
      current = parent;
      try {
        return join(realpathSync(current), ...tail.reverse());
      } catch {
        // Walk up until an existing ancestor resolves.
      }
    }
  }
}

/** Compute the expected canonical Niwa `storageGroup().root` for a `cass` connector path. */
export function expectedNiwaRootForConnector(
  format: SupportedCassFormat,
  connectorPath: string,
): string | undefined {
  const trimmed = connectorPath.trim();
  if (trimmed.length === 0 || trimmed === "(not detected)") return undefined;
  if (format === "claude") {
    const resolved = resolve(trimmed);
    const projects = basename(resolved) === "projects" ? resolved : join(resolved, "projects");
    return canonicalPath(projects);
  }
  return canonicalPath(trimmed);
}

/** Whether a `cass` connector path canonically matches a Niwa storage group root. */
export function matchConnectorRoot(
  format: SupportedCassFormat,
  connectorPath: string,
  groupRoot: string,
): boolean {
  const expected = expectedNiwaRootForConnector(format, connectorPath);
  if (expected === undefined) return false;
  return expected === canonicalPath(groupRoot);
}

/**
 * Canonicalize a hit or probed `sourcePath` relative to `canonicalGroupRoot`, handling OpenCode's
 * virtual `<opencode.db>/<sessionId>` paths where only the database prefix exists on disk.
 */
function relativeSegmentsUnderRoot(
  format: SupportedCassFormat,
  canonicalGroupRoot: string,
  sourcePath: string,
): readonly string[] | undefined {
  if (sourcePath.length === 0) return undefined;
  const canonicalSource =
    format === "opencode"
      ? (() => {
          // OpenCode uses virtual `<dbPath>/<sessionId>`; canonicalize the parent DB path cleanly.
          const lastSep = Math.max(sourcePath.lastIndexOf("/"), sourcePath.lastIndexOf("\\"));
          if (lastSep <= 0) return canonicalPath(sourcePath);
          const dbPart = sourcePath.slice(0, lastSep);
          const sessionPart = sourcePath.slice(lastSep + 1);
          return join(canonicalPath(dbPart), sessionPart);
        })()
      : canonicalPath(sourcePath);

  const rel = relative(canonicalGroupRoot, canonicalSource);
  if (rel.length === 0 || rel === "." || rel === ".." || rel.startsWith(`..${sep}`)) {
    return undefined;
  }
  // Reject cross-drive relative paths on Windows just in case.
  if (resolve(canonicalGroupRoot, rel) !== canonicalSource) return undefined;
  return rel.split(sep).filter((segment) => segment.length > 0);
}

/**
 * Extract Niwa's exact native session ID from a `cass` `source_path` under `canonicalGroupRoot`.
 * Returns `undefined` when the file does not belong to `canonicalGroupRoot` or is not a session
 * layout that `cass` and Niwa agree on.
 */
export function extractNativeId(
  format: SupportedCassFormat,
  canonicalGroupRoot: string,
  sourcePath: string,
): string | undefined {
  const segments = relativeSegmentsUnderRoot(format, canonicalGroupRoot, sourcePath);
  if (segments === undefined || segments.length === 0) return undefined;

  switch (format) {
    case "claude": {
      if (segments.length === 2) {
        const file = segments[1]!;
        return CLAUDE_SESSION_FILE.test(file) ? file.slice(0, -".jsonl".length) : undefined;
      }
      if (segments.length === 4 && segments[2] === "subagents") {
        const match = CLAUDE_SUBAGENT_FILE.exec(segments[3]!);
        return match?.[1] === undefined ? undefined : `subagent-${match[1]}`;
      }
      return undefined;
    }

    case "codex": {
      const file = segments.at(-1)!;
      const base = file.endsWith(".zst") ? file.slice(0, -".zst".length) : file;
      return CODEX_ROLLOUT_FILE.exec(base)?.[1];
    }

    case "pi": {
      // Standard pi sessions live directly at `<sessionsRoot>/--slug--/<ts>_<native>.jsonl`.
      // Subagent runs (`run-N/session.jsonl`) are intentionally excluded for native FTS5.
      if (segments.length !== 2) return undefined;
      const [projectDir, file] = segments;
      if (!PI_SESSION_DIR.test(projectDir!)) return undefined;
      if (!PI_SESSION_FILE.test(file!)) return undefined;
      if (PI_NOT_A_SESSION.some((suffix) => file!.endsWith(suffix))) return undefined;
      const sepIdx = file!.indexOf("_");
      if (sepIdx < 0) return undefined;
      return file!.slice(sepIdx + 1, -".jsonl".length);
    }

    case "grok": {
      // Grok sessions live at `<sessionsRoot>/<encoded-cwd>/<native>/updates.jsonl`.
      if (segments.length < 2) return undefined;
      const native = segments[1]!;
      return native.length > 0 ? native : undefined;
    }

    case "opencode": {
      // OpenCode sessions appear as `<opencode.db>/<sessionId>`.
      if (segments.length !== 1) return undefined;
      const native = segments[0]!;
      return native.length > 0 ? native : undefined;
    }
  }
}

/**
 * Whether a specific on-disk (or virtual DB) source file is covered by `cass` for `format` under
 * `canonicalGroupRoot`. Excludes pi subagent runs, non-session files, and any file modified after
 * `lastIndexedAtMs - freshnessSkewMs`.
 */
export function makeCoversSource(
  format: SupportedCassFormat,
  canonicalGroupRoot: string,
  lastIndexedAtMs: number | undefined,
  freshnessSkewMs: number,
): (sourcePath: string, mtimeMs?: number) => boolean {
  if (lastIndexedAtMs === undefined || !Number.isFinite(lastIndexedAtMs)) {
    return () => false;
  }
  const cutoff = lastIndexedAtMs - Math.max(0, freshnessSkewMs);
  return (sourcePath: string, mtimeMs?: number): boolean => {
    if (mtimeMs !== undefined && mtimeMs > cutoff) {
      return false;
    }
    if (format === "grok" && !sourcePath.endsWith(`${sep}updates.jsonl`) && !sourcePath.endsWith("/updates.jsonl")) {
      return false;
    }
    return extractNativeId(format, canonicalGroupRoot, sourcePath) !== undefined;
  };
}
