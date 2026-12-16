/**
 * Optional `cass` cross-session history search accelerator plugin (`@niwa-labs/niwa-cass`).
 *
 * Offers `HISTORY_ACCELERATOR` to `@niwa-labs/niwa/history` and `@niwa-labs/niwa/sessions`. When `cass` is
 * installed and its index is ready, cross-session search delegates supported, canonically
 * root-matched harnesses (`claude`, `codex`, `pi`, `grok`, `opencode`) to `cass` while leaving all
 * unsupported harnesses (`minimax`/`ncode`/`mcode`, `agy`, `zcode`, `deepseek`, custom profiles),
 * pi subagent runs, and sessions modified after `cass`'s last index timestamp to Niwa's built-in
 * SQLite + FTS5 index, merging results seamlessly.
 */

import { existsSync } from "node:fs";

import { action } from "@niwa-labs/niwa/core";
import { HISTORY_ACCELERATOR, plugin } from "@niwa-labs/niwa/plugin";
import type {
  HistoryAcceleratorCoverage,
  HistoryAcceleratorHit,
  HistoryAcceleratorOffer,
  HistoryAcceleratorSearchRequest,
  HistoryAcceleratorSearchResult,
  HistoryStorageDescriptor,
  Plugin,
} from "@niwa-labs/niwa/plugin";

import {
  CassClient,
  expandWorkspaceVariants,
  matchesAllQueryWords,
  stripCassBold,
} from "./client.ts";
import type { CassClientOptions } from "./client.ts";
import {
  CASS_AGENT_TO_FORMAT,
  FORMAT_TO_CASS_AGENT,
  canonicalPath,
  extractNativeId,
  isSupportedCassFormat,
  makeCoversSource,
  matchConnectorRoot,
} from "./mapping.ts";
import type { SupportedCassFormat } from "./mapping.ts";
import { cassIndex, cassStatus } from "./records.ts";

export * from "./records.ts";
export {
  CassClient,
  DEFAULT_CASS_BINARY,
  DEFAULT_DIAG_TTL_MS,
  DEFAULT_FRESHNESS_SKEW_MS,
  DEFAULT_HEALTH_TIMEOUT_MS,
  DEFAULT_HEALTH_TTL_MS,
  DEFAULT_INDEX_TIMEOUT_MS,
  DEFAULT_MAX_CONTENT_LENGTH,
  DEFAULT_SEARCH_TIMEOUT_MS,
  expandWorkspaceVariants,
  formatCassSince,
  matchesAllQueryWords,
  stripCassBold,
} from "./client.ts";
export type { CassClientOptions, CassSearchParams, RawCassHit, RawCassSearchResponse } from "./client.ts";
export {
  CASS_AGENT_TO_FORMAT,
  FORMAT_TO_CASS_AGENT,
  canonicalPath,
  expectedNiwaRootForConnector,
  extractNativeId,
  isSupportedCassFormat,
  makeCoversSource,
  matchConnectorRoot,
} from "./mapping.ts";
export type { SupportedCassFormat } from "./mapping.ts";

/** Options accepted by `cassPlugin()`. */
export interface CassOptions extends CassClientOptions {
  /**
   * Optional allowlist of Niwa storage formats to accelerate via `cass`.
   * Defaults to all cleanly mappable formats: `claude`, `codex`, `pi`, `grok`, `opencode`.
   */
  readonly formats?: readonly SupportedCassFormat[];
}

/** Max hits requested from `cass` per query (over-fetched to compensate for exact post-filtering). */
const MAX_CASS_FETCH_LIMIT = 1_000;

function normalizeHitKind(role: string | undefined): string {
  if (role === "user" || role === "assistant") return role;
  return "message";
}

/** Build the `HistoryAcceleratorOffer` backed by a `CassClient`. */
export function createCassAccelerator(
  client: CassClient,
  options: { readonly formats?: readonly SupportedCassFormat[] } = {},
): HistoryAcceleratorOffer {
  const allowedFormats =
    options.formats === undefined ? undefined : new Set<SupportedCassFormat>(options.formats);

  return {
    id: "cass",

    async coverage(groups: readonly HistoryStorageDescriptor[]): Promise<HistoryAcceleratorCoverage> {
      const covered = new Map<
        string,
        { readonly coversSource?: (sourcePath: string, mtimeMs?: number) => boolean }
      >();
      if (groups.length === 0) return { groups: covered };

      const status = await client.getStatus();
      if (!status.ready || status.lastIndexedAt === undefined) {
        return { groups: covered };
      }

      const connectorByAgent = new Map<string, string>();
      for (const connector of status.connectors) {
        if (connector.found && connector.path.length > 0) {
          connectorByAgent.set(connector.name, connector.path);
        }
      }

      for (const group of groups) {
        if (!isSupportedCassFormat(group.format)) continue;
        if (allowedFormats !== undefined && !allowedFormats.has(group.format)) continue;
        const agentSlug = FORMAT_TO_CASS_AGENT[group.format];
        const connectorPath = connectorByAgent.get(agentSlug);
        if (connectorPath === undefined) continue;
        if (!matchConnectorRoot(group.format, connectorPath, group.root)) continue;

        const canonicalRoot = canonicalPath(group.root);
        covered.set(group.key, {
          coversSource: makeCoversSource(
            group.format,
            canonicalRoot,
            status.lastIndexedAt,
            client.freshnessSkewMs,
          ),
        });
      }

      return { groups: covered };
    },

    async search(request: HistoryAcceleratorSearchRequest): Promise<HistoryAcceleratorSearchResult> {
      if (request.groups.length === 0 || request.limit <= 0) {
        return { hits: [] };
      }

      const agents = new Set<string>();
      const groupsByFormat = new Map<
        SupportedCassFormat,
        Array<{ readonly group: HistoryStorageDescriptor; readonly canonicalRoot: string }>
      >();

      for (const group of request.groups) {
        if (!isSupportedCassFormat(group.format)) continue;
        if (allowedFormats !== undefined && !allowedFormats.has(group.format)) continue;
        agents.add(FORMAT_TO_CASS_AGENT[group.format]);
        const entry = { group, canonicalRoot: canonicalPath(group.root) };
        const bucket = groupsByFormat.get(group.format);
        if (bucket === undefined) groupsByFormat.set(group.format, [entry]);
        else bucket.push(entry);
      }

      if (agents.size === 0) return { hits: [] };

      const desired = Math.min(Math.max(request.offset + request.limit, 1), MAX_CASS_FETCH_LIMIT);
      const fetchLimit = Math.min(Math.max(desired * 3, 60), MAX_CASS_FETCH_LIMIT);
      const workspaces = expandWorkspaceVariants(request.cwd);

      const response = await client.search({
        query: request.query,
        agents: [...agents],
        ...(workspaces === undefined ? {} : { workspaces }),
        ...(request.since === undefined ? {} : { sinceMs: request.since }),
        limit: fetchLimit,
        offset: 0,
      });

      const hits: HistoryAcceleratorHit[] = [];
      for (const raw of response.hits) {
        if (raw.agent === undefined || raw.source_path === undefined) continue;
        const format = CASS_AGENT_TO_FORMAT[raw.agent];
        if (format === undefined) continue;
        const candidates = groupsByFormat.get(format);
        if (candidates === undefined || candidates.length === 0) continue;

        let matchedGroup: HistoryStorageDescriptor | undefined;
        let native: string | undefined;
        for (const candidate of candidates) {
          const extracted = extractNativeId(format, candidate.canonicalRoot, raw.source_path);
          if (extracted !== undefined) {
            matchedGroup = candidate.group;
            native = extracted;
            break;
          }
        }
        if (matchedGroup === undefined || native === undefined) continue;

        // Avoid phantom hits for deleted transcript files (skip for virtual SQLite paths in OpenCode).
        if (format !== "opencode" && !existsSync(raw.source_path)) continue;

        const snippet = raw.snippet ?? raw.content ?? "";
        const haystack = `${raw.content ?? ""}\n${stripCassBold(snippet)}`;
        if (!matchesAllQueryWords(haystack, request.query)) continue;

        const index =
          typeof raw.line_number === "number" && Number.isFinite(raw.line_number) && raw.line_number > 0
            ? Math.trunc(raw.line_number) - 1
            : 0;

        hits.push({
          storageKey: matchedGroup.key,
          native,
          sourcePath: raw.source_path,
          kind: normalizeHitKind(raw.role),
          index,
          snippet,
          ...(raw.content === undefined ? {} : { content: raw.content }),
          ...(raw._truncated === true ? { truncated: true } : {}),
          ...(raw.score === undefined ? {} : { score: raw.score }),
          ...(raw.title === undefined ? {} : { title: raw.title }),
          ...(raw.workspace === undefined ? {} : { cwd: raw.workspace }),
          ...(raw.created_at === undefined ? {} : { at: Math.trunc(raw.created_at) }),
        });
      }

      const page = request.offset > 0 ? hits.slice(request.offset, request.offset + request.limit) : hits.slice(0, request.limit);
      const hasMore =
        hits.length > request.offset + request.limit ||
        (response.totalMatches !== undefined && response.totalMatches > fetchLimit);

      return {
        hits: page,
        ...(hasMore ? { hasMore: true } : {}),
      };
    },
  };
}

/**
 * Install the optional `cass` history search accelerator plugin into a Niwa host.
 *
 * Safe to install even if `cass` is not installed or not indexed: `coverage()` fails closed so
 * Niwa's built-in SQLite + FTS5 index serves every harness seamlessly.
 */
export function cassPlugin(options: CassOptions = {}): Plugin {
  return plugin(
    "cass",
    (api) => {
      const client = new CassClient(options);
      const accelerator = createCassAccelerator(client, {
        ...(options.formats === undefined ? {} : { formats: options.formats }),
      });

      api.offer(HISTORY_ACCELERATOR, accelerator);

      api.action(
        action(cassStatus, {
          effect: "read",
          recovery: "repeat",
          world: "niwa",
          run: async (input) => await client.getStatus(input.refresh === true),
        }),
      );

      api.action(
        action(cassIndex, {
          effect: "write",
          recovery: "repeat",
          world: "niwa",
          run: async (input) => await client.index({ ...(input.full === undefined ? {} : { full: input.full }) }),
        }),
      );
    },
    { summary: "Accelerate cross-session history search with local cass when healthy" },
  );
}
