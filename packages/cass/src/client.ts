/**
 * Subprocess client for the local `cass` CLI (`health`, `diag`, `search`, `index`).
 *
 * All health and coverage probes fail closed (returning `ready: false` without throwing) so missing
 * binaries, uninitialized data directories, active rebuilds, or timeouts degrade cleanly to Niwa's
 * built-in SQLite + FTS5 search index.
 */

import { existsSync } from "node:fs";

import {
  CASS_AGENT_TO_FORMAT,
  canonicalPath,
  expectedNiwaRootForConnector,
} from "./mapping.ts";
import type { CassConnector, CassIndexOutput, CassStatusOutput } from "./records.ts";

/** Default binary name resolved on `PATH`. */
export const DEFAULT_CASS_BINARY = "cass";
/** Default TTL for cached `cass health --json` probes. */
export const DEFAULT_HEALTH_TTL_MS = 15_000;
/** Default TTL for cached `cass diag --json` connector discovery. */
export const DEFAULT_DIAG_TTL_MS = 60_000;
/** Default per-query search timeout in milliseconds. */
export const DEFAULT_SEARCH_TIMEOUT_MS = 5_000;
/** Default health/diag subprocess timeout in milliseconds. */
export const DEFAULT_HEALTH_TIMEOUT_MS = 3_000;
/** Default `cass index` subprocess timeout in milliseconds. */
export const DEFAULT_INDEX_TIMEOUT_MS = 300_000;
/** Clock skew safety margin when deciding whether a source file predates `cass`'s last index. */
export const DEFAULT_FRESHNESS_SKEW_MS = 2_000;
/** Max characters requested per hit content from `cass search --max-content-length`. */
export const DEFAULT_MAX_CONTENT_LENGTH = 8_192;

export interface CassClientOptions {
  /** Path or command name for the `cass` executable. Default: `"cass"`. */
  readonly binary?: string;
  /** Optional `--data-dir` override passed to every `cass` invocation. */
  readonly dataDir?: string;
  /** Optional environment overrides merged onto `process.env` when spawning `cass`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** TTL in ms for cached health status. Default: 15_000. */
  readonly healthTtlMs?: number;
  /** TTL in ms for cached connector discovery. Default: 60_000. */
  readonly diagTtlMs?: number;
  /** Timeout in ms for `cass search`. Default: 5_000. */
  readonly searchTimeoutMs?: number;
  /** Timeout in ms for `cass health` / `cass diag`. Default: 3_000. */
  readonly healthTimeoutMs?: number;
  /** Timeout in ms for `cass index`. Default: 300_000. */
  readonly indexTimeoutMs?: number;
  /** Freshness margin in ms subtracted from `last_indexed_at` when checking source coverage. Default: 2_000. */
  readonly freshnessSkewMs?: number;
  /**
   * Optional hard ceiling on `state.index.age_seconds`. By default historical sessions older than
   * `last_indexed_at` stay accelerated while newer sessions route to native FTS5; setting this
   * refuses `cass` completely once the index is older than the given age.
   */
  readonly maxStaleSeconds?: number;
  /** Character cap passed to `cass search --max-content-length`. Default: 8_192. */
  readonly maxContentLength?: number;
}

export interface RawCassHit {
  readonly agent?: string;
  readonly source_path?: string;
  readonly conversation_id?: number | string;
  readonly line_number?: number;
  readonly created_at?: number;
  readonly title?: string;
  readonly workspace?: string;
  readonly snippet?: string;
  readonly content?: string;
  readonly score?: number;
  readonly role?: string;
  readonly _truncated?: boolean;
}

export interface RawCassSearchResponse {
  readonly hits: readonly RawCassHit[];
  readonly count: number;
  readonly totalMatches?: number;
}

export interface CassSearchParams {
  readonly query: string;
  readonly agents: readonly string[];
  readonly workspaces?: readonly string[];
  readonly sinceMs?: number;
  readonly limit: number;
  readonly offset: number;
}

interface ExecResult {
  readonly ok: boolean;
  readonly missing: boolean;
  readonly timedOut: boolean;
  readonly exitCode: number;
  readonly json: Record<string, unknown> | undefined;
  readonly stderr: string;
}

interface HealthSnapshot {
  readonly fetchedAt: number;
  readonly available: boolean;
  readonly ready: boolean;
  readonly dataDir?: string;
  readonly status?: string;
  readonly lastIndexedAt?: number;
  readonly stale?: boolean;
  readonly rebuilding?: boolean;
  readonly conversations?: number;
  readonly messages?: number;
  readonly documents?: number;
  readonly reason?: string;
}

interface DiagSnapshot {
  readonly fetchedAt: number;
  readonly available: boolean;
  readonly version?: string;
  readonly dataDir?: string;
  readonly connectors: readonly CassConnector[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    // Some CLI subcommands may emit a non-JSON preamble line; scan for the JSON object envelope.
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Format an epoch-ms timestamp as UTC ISO `YYYY-MM-DDTHH:MM:SS` accepted by `cass search --since`. */
export function formatCassSince(sinceMs: number): string {
  const iso = new Date(sinceMs).toISOString();
  return iso.slice(0, 19);
}

/** Strip `**bold**` match markers added by `cass` snippets. */
export function stripCassBold(text: string): string {
  return text.replace(/\*\*/g, "");
}

/**
 * Verify that EVERY whitespace-separated word of `query` appears case-insensitively in `text`.
 * Filters out OR/wildcard fallback hits returned by `cass` so multi-word queries obey Niwa's
 * all-words search contract.
 */
export function matchesAllQueryWords(text: string, query: string): boolean {
  const words = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return true;
  const lower = text.toLowerCase();
  return words.every((word) => lower.includes(word));
}

/** Expand a working directory filter into raw + canonical variants for `--workspace`. */
export function expandWorkspaceVariants(cwd: string | undefined): readonly string[] | undefined {
  if (cwd === undefined || cwd.trim().length === 0) return undefined;
  const set = new Set<string>([cwd, canonicalPath(cwd)]);
  return [...set];
}

/** Async subprocess client around the `cass` CLI with short-lived health/diag caching. */
export class CassClient {
  readonly #binary: string;
  readonly #dataDir: string | undefined;
  readonly #env: Readonly<Record<string, string | undefined>> | undefined;
  readonly #healthTtlMs: number;
  readonly #diagTtlMs: number;
  readonly #searchTimeoutMs: number;
  readonly #healthTimeoutMs: number;
  readonly #indexTimeoutMs: number;
  readonly #freshnessSkewMs: number;
  readonly #maxStaleSeconds: number | undefined;
  readonly #maxContentLength: number;

  #healthCache: HealthSnapshot | undefined;
  #diagCache: DiagSnapshot | undefined;
  #inflightHealth: Promise<HealthSnapshot> | undefined;
  #inflightDiag: Promise<DiagSnapshot> | undefined;

  constructor(options: CassClientOptions = {}) {
    this.#binary = options.binary ?? DEFAULT_CASS_BINARY;
    this.#dataDir = options.dataDir;
    this.#env = options.env;
    this.#healthTtlMs = options.healthTtlMs ?? DEFAULT_HEALTH_TTL_MS;
    this.#diagTtlMs = options.diagTtlMs ?? DEFAULT_DIAG_TTL_MS;
    this.#searchTimeoutMs = options.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
    this.#healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.#indexTimeoutMs = options.indexTimeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS;
    this.#freshnessSkewMs = options.freshnessSkewMs ?? DEFAULT_FRESHNESS_SKEW_MS;
    this.#maxStaleSeconds = options.maxStaleSeconds;
    this.#maxContentLength = options.maxContentLength ?? DEFAULT_MAX_CONTENT_LENGTH;
  }

  get binary(): string {
    return this.#binary;
  }

  get freshnessSkewMs(): number {
    return this.#freshnessSkewMs;
  }

  /** Invalidate cached health and connector discovery snapshots. */
  invalidate(): void {
    this.#healthCache = undefined;
    this.#diagCache = undefined;
  }

  #spawnEnv(): Record<string, string | undefined> {
    if (this.#env === undefined) return { ...process.env };
    return { ...process.env, ...this.#env };
  }

  async #execJson(args: readonly string[], timeoutMs: number): Promise<ExecResult> {
    const argv = [this.#binary, ...args];
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(argv, {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: this.#spawnEnv(),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const missing = code === "ENOENT" || code === "EACCES" || !existsSync(this.#binary);
      return {
        ok: false,
        missing,
        timedOut: false,
        exitCode: -1,
        json: undefined,
        stderr: error instanceof Error ? error.message : String(error),
      };
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }, timeoutMs);

    try {
      const [stdoutText, stderrText, exitCode] = await Promise.all([
        new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
        new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
        proc.exited,
      ]);
      const json = parseJsonObject(stdoutText);
      return {
        ok: !timedOut && exitCode === 0 && json !== undefined,
        missing: false,
        timedOut,
        exitCode,
        json,
        stderr: stderrText.trim(),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async #fetchHealth(forceRefresh: boolean): Promise<HealthSnapshot> {
    const now = Date.now();
    if (!forceRefresh && this.#healthCache !== undefined && now - this.#healthCache.fetchedAt < this.#healthTtlMs) {
      return this.#healthCache;
    }
    if (!forceRefresh && this.#inflightHealth !== undefined) {
      return await this.#inflightHealth;
    }

    const args = ["health", "--json"];
    if (this.#dataDir !== undefined) args.push("--data-dir", this.#dataDir);

    const task = (async (): Promise<HealthSnapshot> => {
      const res = await this.#execJson(args, this.#healthTimeoutMs);
      const fetchedAt = Date.now();
      if (res.missing) {
        return {
          fetchedAt,
          available: false,
          ready: false,
          reason: `cass binary not found (${this.#binary})`,
        };
      }
      if (res.timedOut) {
        return {
          fetchedAt,
          available: true,
          ready: false,
          reason: `cass health timed out after ${String(this.#healthTimeoutMs)}ms`,
        };
      }
      if (res.json === undefined) {
        return {
          fetchedAt,
          available: true,
          ready: false,
          reason: res.stderr || `cass health exited with code ${String(res.exitCode)}`,
        };
      }

      const root = res.json;
      const status = asString(root["status"]);
      const healthy = asBoolean(root["healthy"]) === true;
      const initialized = asBoolean(root["initialized"]) === true;
      const dataDir = asString(root["data_dir"]);
      const db = isRecord(root["db"]) ? root["db"] : undefined;
      const state = isRecord(root["state"]) ? root["state"] : undefined;
      const stateIndex = state !== undefined && isRecord(state["index"]) ? state["index"] : undefined;

      const indexExists = asBoolean(stateIndex?.["exists"]) === true;
      const rebuilding = asBoolean(stateIndex?.["rebuilding"]) === true;
      const partial = asBoolean(stateIndex?.["partial"]) === true;
      const hollow = asBoolean(stateIndex?.["hollow"]) === true;
      const engineIncompatible = asBoolean(stateIndex?.["engine_incompatible"]) === true;
      const emptyWithMessages = asBoolean(stateIndex?.["empty_with_messages"]) === true;
      const stale = asBoolean(stateIndex?.["stale"]);
      const ageSeconds = asNumber(stateIndex?.["age_seconds"]);

      const rawLastIndexed = asString(stateIndex?.["last_indexed_at"]);
      const parsedLastIndexed = rawLastIndexed === undefined ? Number.NaN : Date.parse(rawLastIndexed);
      const lastIndexedAt = Number.isFinite(parsedLastIndexed) && parsedLastIndexed >= 0 ? Math.trunc(parsedLastIndexed) : undefined;

      const conversations = asNonNegInt(db?.["conversations"]);
      const messages = asNonNegInt(db?.["messages"]);
      const documents = asNonNegInt(stateIndex?.["live_documents"]) ?? asNonNegInt(stateIndex?.["documents"]);

      let reason: string | undefined;
      if (!initialized && !healthy) reason = asString(root["explanation"]) ?? "cass index not initialized";
      else if (status === "unhealthy" || status === "not_initialized") reason = `cass status is ${status}`;
      else if (!indexExists) reason = asString(stateIndex?.["reason"]) ?? "cass lexical index missing";
      else if (rebuilding) reason = "cass index is rebuilding";
      else if (partial) reason = asString(stateIndex?.["partial_reason"]) ?? "cass index is partial";
      else if (hollow) reason = "cass index is hollow";
      else if (engineIncompatible) reason = "cass index engine is incompatible";
      else if (emptyWithMessages) reason = "cass lexical index is empty despite archived messages";
      else if (lastIndexedAt === undefined) reason = "cass index timestamp is unavailable";
      else if (
        this.#maxStaleSeconds !== undefined &&
        ageSeconds !== undefined &&
        ageSeconds > this.#maxStaleSeconds
      ) {
        reason = `cass index age (${String(Math.round(ageSeconds))}s) exceeds maxStaleSeconds (${String(this.#maxStaleSeconds)}s)`;
      }

      const ready = reason === undefined;
      return {
        fetchedAt,
        available: true,
        ready,
        ...(dataDir === undefined ? {} : { dataDir }),
        ...(status === undefined ? {} : { status }),
        ...(lastIndexedAt === undefined ? {} : { lastIndexedAt }),
        ...(stale === undefined ? {} : { stale }),
        rebuilding,
        ...(conversations === undefined ? {} : { conversations }),
        ...(messages === undefined ? {} : { messages }),
        ...(documents === undefined ? {} : { documents }),
        ...(reason === undefined ? {} : { reason }),
      };
    })();

    this.#inflightHealth = task;
    try {
      const snapshot = await task;
      this.#healthCache = snapshot;
      return snapshot;
    } finally {
      if (this.#inflightHealth === task) this.#inflightHealth = undefined;
    }
  }

  async #fetchDiag(forceRefresh: boolean): Promise<DiagSnapshot> {
    const now = Date.now();
    if (!forceRefresh && this.#diagCache !== undefined && now - this.#diagCache.fetchedAt < this.#diagTtlMs) {
      return this.#diagCache;
    }
    if (!forceRefresh && this.#inflightDiag !== undefined) {
      return await this.#inflightDiag;
    }

    const args = ["diag", "--json"];
    if (this.#dataDir !== undefined) args.push("--data-dir", this.#dataDir);

    const task = (async (): Promise<DiagSnapshot> => {
      const res = await this.#execJson(args, this.#healthTimeoutMs);
      const fetchedAt = Date.now();
      if (res.missing || res.json === undefined) {
        return { fetchedAt, available: !res.missing, connectors: [] };
      }
      const root = res.json;
      const version = asString(root["version"]);
      const paths = isRecord(root["paths"]) ? root["paths"] : undefined;
      const dataDir = asString(paths?.["data_dir"]);
      const rawConnectors = Array.isArray(root["connectors"]) ? root["connectors"] : [];
      const connectors: CassConnector[] = [];
      for (const item of rawConnectors) {
        if (!isRecord(item)) continue;
        const name = asString(item["name"]);
        const path = typeof item["path"] === "string" ? item["path"] : "";
        const found = asBoolean(item["found"]) === true;
        if (name === undefined) continue;
        const format = CASS_AGENT_TO_FORMAT[name];
        const canonicalRoot =
          found && format !== undefined ? expectedNiwaRootForConnector(format, path) : undefined;
        connectors.push({
          name,
          path,
          found,
          ...(format === undefined ? {} : { format }),
          ...(canonicalRoot === undefined ? {} : { canonicalRoot }),
        });
      }
      return {
        fetchedAt,
        available: true,
        ...(version === undefined ? {} : { version }),
        ...(dataDir === undefined ? {} : { dataDir }),
        connectors,
      };
    })();

    this.#inflightDiag = task;
    try {
      const snapshot = await task;
      this.#diagCache = snapshot;
      return snapshot;
    } finally {
      if (this.#inflightDiag === task) this.#inflightDiag = undefined;
    }
  }

  /** Probe `cass` health and connectors with short TTL caching (never throws). */
  async getStatus(forceRefresh = false): Promise<CassStatusOutput> {
    const [health, diag] = await Promise.all([
      this.#fetchHealth(forceRefresh),
      this.#fetchDiag(forceRefresh),
    ]);
    const available = health.available || diag.available;
    const dataDir = health.dataDir ?? diag.dataDir ?? this.#dataDir;
    return {
      available,
      ready: available && health.ready,
      binary: this.#binary,
      ...(diag.version === undefined ? {} : { version: diag.version }),
      ...(dataDir === undefined ? {} : { dataDir }),
      ...(health.status === undefined ? {} : { status: health.status }),
      ...(health.lastIndexedAt === undefined ? {} : { lastIndexedAt: health.lastIndexedAt }),
      ...(health.stale === undefined ? {} : { stale: health.stale }),
      ...(health.rebuilding === undefined ? {} : { rebuilding: health.rebuilding }),
      ...(health.conversations === undefined ? {} : { conversations: health.conversations }),
      ...(health.messages === undefined ? {} : { messages: health.messages }),
      ...(health.documents === undefined ? {} : { documents: health.documents }),
      connectors: [...diag.connectors],
      ...(health.reason === undefined ? {} : { reason: health.reason }),
    };
  }

  /** Execute a read-only lexical `cass search` query and return parsed raw hits. */
  async search(params: CassSearchParams): Promise<RawCassSearchResponse> {
    const args: string[] = [
      "search",
      "--mode",
      "lexical",
      "--robot-format",
      "compact",
      "--no-maintenance",
      "--no-daemon",
      "--source",
      "local",
      "--max-content-length",
      String(this.#maxContentLength),
      "--limit",
      String(Math.max(1, params.limit)),
      "--offset",
      String(Math.max(0, params.offset)),
    ];
    if (this.#dataDir !== undefined) {
      args.push("--data-dir", this.#dataDir);
    }
    for (const agent of params.agents) {
      args.push("--agent", agent);
    }
    if (params.workspaces !== undefined) {
      for (const workspace of params.workspaces) {
        args.push("--workspace", workspace);
      }
    }
    if (params.sinceMs !== undefined) {
      args.push("--since", formatCassSince(params.sinceMs));
    }
    args.push("--", params.query);

    const res = await this.#execJson(args, this.#searchTimeoutMs);
    if (!res.ok || res.json === undefined) {
      this.#healthCache = undefined;
      throw new Error(
        res.timedOut
          ? `cass search timed out after ${String(this.#searchTimeoutMs)}ms`
          : res.stderr || `cass search failed with exit code ${String(res.exitCode)}`,
      );
    }

    const rawHits = Array.isArray(res.json["hits"]) ? res.json["hits"] : [];
    const hits: RawCassHit[] = [];
    for (const entry of rawHits) {
      if (!isRecord(entry)) continue;
      hits.push({
        ...(asString(entry["agent"]) === undefined ? {} : { agent: asString(entry["agent"]) }),
        ...(asString(entry["source_path"]) === undefined ? {} : { source_path: asString(entry["source_path"]) }),
        ...(typeof entry["conversation_id"] === "number" || typeof entry["conversation_id"] === "string"
          ? { conversation_id: entry["conversation_id"] }
          : {}),
        ...(asNumber(entry["line_number"]) === undefined ? {} : { line_number: asNumber(entry["line_number"]) }),
        ...(asNumber(entry["created_at"]) === undefined ? {} : { created_at: asNumber(entry["created_at"]) }),
        ...(asString(entry["title"]) === undefined ? {} : { title: asString(entry["title"]) }),
        ...(asString(entry["workspace"]) === undefined ? {} : { workspace: asString(entry["workspace"]) }),
        ...(typeof entry["snippet"] === "string" ? { snippet: entry["snippet"] } : {}),
        ...(typeof entry["content"] === "string" ? { content: entry["content"] } : {}),
        ...(asNumber(entry["score"]) === undefined ? {} : { score: asNumber(entry["score"]) }),
        ...(asString(entry["role"]) === undefined ? {} : { role: asString(entry["role"]) }),
        ...(asBoolean(entry["_truncated"]) === true ? { _truncated: true } : {}),
      });
    }
    const count = asNonNegInt(res.json["count"]) ?? hits.length;
    const totalMatches = asNonNegInt(res.json["total_matches"]);
    return {
      hits,
      count,
      ...(totalMatches === undefined ? {} : { totalMatches }),
    };
  }

  /** Run `cass index [--full] --json --no-progress-events` and clear cached status. */
  async index(options: { readonly full?: boolean } = {}): Promise<CassIndexOutput> {
    const args = ["index", "--json", "--no-progress-events"];
    if (options.full) args.push("--full");
    if (this.#dataDir !== undefined) args.push("--data-dir", this.#dataDir);

    const res = await this.#execJson(args, this.#indexTimeoutMs);
    this.invalidate();
    if (res.missing) {
      return { success: false, error: `cass binary not found (${this.#binary})` };
    }
    if (res.timedOut) {
      return { success: false, error: `cass index timed out after ${String(this.#indexTimeoutMs)}ms` };
    }
    if (res.json === undefined) {
      return {
        success: false,
        error: res.stderr || `cass index failed with exit code ${String(res.exitCode)}`,
      };
    }

    const success = asBoolean(res.json["success"]) ?? res.ok;
    const elapsedMs = asNonNegInt(res.json["elapsed_ms"]);
    const conversations = asNonNegInt(res.json["conversations"]);
    const messages = asNonNegInt(res.json["messages"]);
    const dataDir = asString(res.json["data_dir"]) ?? this.#dataDir;
    const error = asString(res.json["error"]) ?? (!success ? res.stderr || `exit code ${String(res.exitCode)}` : undefined);

    return {
      success,
      ...(elapsedMs === undefined ? {} : { elapsedMs }),
      ...(conversations === undefined ? {} : { conversations }),
      ...(messages === undefined ? {} : { messages }),
      ...(dataDir === undefined ? {} : { dataDir }),
      ...(error === undefined ? {} : { error }),
    };
  }
}
