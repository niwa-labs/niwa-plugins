/**
 * The triage plugin: shadow diagnosis of stuck sessions and paused workflow runs.
 *
 * - **Tier 1 (deterministic, 0 tokens)**: reads facts already in Niwa's journal (open human
 *   requests, reverse permission prompts, sandbox denial hints, structured `TurnFailure`,
 *   `watch.stuck`, `workflow.run.paused`) and classifies clear cases immediately.
 * - **Tier 2 (read-only agent)**: for grey-zone cases (silent stalls, looping, opaque failures,
 *   paused workflows) or explicit `mode: "agent"` calls, launches an ephemeral session restricted
 *   to `tools: "niwa-only"` and `TRIAGE_READ_ONLY_ACTIONS` so it can inspect transcripts and
 *   internal Niwa state without mutating anything, returning a structured `TriageVerdict`.
 * - **Shadow-only**: triage writes `triage.reported` records and never sends messages to, interrupts,
 *   retries, or cancels the subject being diagnosed.
 */

import { randomBytes } from "node:crypto";

import { action, resolveQuery } from "@niwa-labs/core";
import type { StoredRecord } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import type { Plugin } from "@niwa-labs/plugin";
import { WatchStuck, runSubject } from "@niwa-labs/watch/records";
import type { Subject } from "@niwa-labs/watch/records";
import { RunPaused } from "@niwa-labs/workflow/records";

import {
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_MAX_TOOL_CALLS,
  DiagnosticAgentError,
  runDiagnosticAgent,
  validateReadOnlyActions,
} from "./agent.ts";
import { analyzeDeterministically, resolveSubject } from "./deterministic.ts";
import {
  TRIAGE_READ_ONLY_ACTIONS,
  TRIAGE_TYPES,
  TriageIdSchema,
  TriageReportSchema,
  TriageReported,
  triageAnalyze,
  triageGet,
  triageList,
} from "./records.ts";
import type { TriageId, TriageReport } from "./records.ts";

export * from "./records.ts";
export { DEFAULT_AGENT_TIMEOUT_MS, DEFAULT_MAX_TOOL_CALLS, DiagnosticAgentError, UnsafeTriageActions } from "./agent.ts";
export { UnknownTriageSubject } from "./deterministic.ts";

/** Default per-subject cooldown between automatic shadow triage runs (5 minutes). */
export const DEFAULT_COOLDOWN_MS = 5 * 60_000;

/** Configuration for the triage plugin. */
export interface TriageOptions {
  /** Harness used for Tier 2 read-only diagnostic sessions (e.g. `"ncode-flash"`). Absent disables Tier 2 unless specified per call. */
  readonly harness?: string;
  /** Optional model override for Tier 2 diagnostic sessions. */
  readonly model?: string;
  /** Working directory for ephemeral Tier 2 sessions. Default: `process.cwd()`. */
  readonly cwd?: string;
  /** Automatically subscribe to `watch.stuck` and `workflow.run.paused` in shadow mode. Default: `true`. */
  readonly auto?: boolean;
  /** Minimum interval in milliseconds between automatic shadow reports for the same subject. Default: 5 minutes. */
  readonly cooldownMs?: number;
  /** Default timeout in milliseconds for Tier 2 diagnostic turns. Default: 90 seconds. */
  readonly timeoutMs?: number;
  /** Maximum read-only tool calls instructed to Tier 2 agents. Default: 4. */
  readonly maxToolCalls?: number;
  /** Subset of `TRIAGE_READ_ONLY_ACTIONS` exposed to Tier 2 agents. Non-read-only actions are rejected. */
  readonly readOnlyActions?: readonly string[];
}

/** Error thrown when `triage.get` is called with an unknown report id. */
export class UnknownTriageReport extends Error {
  override name = "UnknownTriageReport";
  constructor(readonly id: string) {
    super(`no triage report with id ${JSON.stringify(id)}`);
  }
}

function nextTriageId(): TriageId {
  return TriageIdSchema.parse(`triage-${randomBytes(6).toString("hex")}`);
}

/** The shadow triage plugin. */
export function triage(options: TriageOptions = {}): Plugin {
  const configuredActions = validateReadOnlyActions(options.readOnlyActions);
  const auto = options.auto ?? true;
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
  const defaultMaxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;

  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0) {
    throw new RangeError(`triage cooldownMs must be a non-negative integer, got ${String(cooldownMs)}`);
  }

  return plugin("triage", (api) => {
    api.declare(...TRIAGE_TYPES);

    // Track ephemeral triage sessions (by Niwa id, ref, and watch subject) to prevent recursive triage.
    const ownSessions = new Set<string>();
    const lastAutoAt = new Map<string, number>();
    let clock: (() => number) | undefined;
    const now = (): number => clock?.() ?? Date.now();

    api.service((ctx) => {
      clock = () => ctx.now();
      return () => {};
    });

    const isOwnSession = (subject: string): boolean => {
      if (ownSessions.has(subject)) return true;
      if (subject.startsWith("session:") && ownSessions.has(subject.slice("session:".length))) return true;
      return false;
    };

    const rememberOwnSession = (info: { id: string; ref: string }): void => {
      ownSessions.add(info.id);
      ownSessions.add(info.ref);
      ownSessions.add(`session:${info.ref}`);
    };

    const readReports = (): TriageReport[] => {
      const journal = api.journal?.();
      if (journal === undefined) return [];
      const rows: StoredRecord[] = journal.query(resolveQuery({ types: [TriageReported.name] }));
      const reports: TriageReport[] = [];
      for (const row of rows) {
        const parsed = TriageReportSchema.safeParse(row.data);
        if (parsed.success) {
          reports.push(parsed.data);
          if (parsed.data.triageSession) ownSessions.add(parsed.data.triageSession);
        }
      }
      return reports;
    };

    const resolveCallerActions = (caller: Parameters<typeof api.narrow>[0]): string[] => {
      const granted = configuredActions.filter((name) => !("refused" in api.narrow(caller, [name])));
      return granted.length > 0 ? granted : [...TRIAGE_READ_ONLY_ACTIONS];
    };

    api.action(
      action(triageAnalyze, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const journal = api.journal?.();
          if (journal === undefined) throw new Error("journal is unavailable");

          const startedAt = now();
          const mode = input.mode ?? "auto";
          const trigger = input.trigger ?? "manual";
          const tier1 = analyzeDeterministically(journal, input.subject, {
            trigger,
            reason: input.reason,
            now: startedAt,
          });

          const harness = input.harness ?? options.harness;
          const model = input.model ?? options.model;
          const shouldRunAgent = mode === "agent" || (mode === "auto" && tier1.needsAgent);

          let report: TriageReport;

          if (!shouldRunAgent) {
            const finishedAt = now();
            report = {
              id: nextTriageId(),
              subject: tier1.resolved.subject,
              trigger,
              tier: "deterministic",
              verdict: tier1.verdict,
              durationMs: Math.max(0, finishedAt - startedAt),
              at: finishedAt,
            };
          } else if (harness === undefined) {
            if (mode === "agent") {
              throw new DiagnosticAgentError("no harness configured for Tier 2 triage; pass `harness` or configure `triage({ harness })`");
            }
            const finishedAt = now();
            report = {
              id: nextTriageId(),
              subject: tier1.resolved.subject,
              trigger,
              tier: "deterministic",
              verdict: tier1.verdict,
              durationMs: Math.max(0, finishedAt - startedAt),
              at: finishedAt,
              escalationNote: "Tier 2 escalation skipped: no triage harness configured",
            };
          } else {
            try {
              const agentResult = await runDiagnosticAgent({
                ctx,
                packet: tier1.packet,
                harness,
                model,
                cwd: options.cwd ?? process.cwd(),
                actions: resolveCallerActions(ctx.caller),
                maxToolCalls: input.maxToolCalls ?? defaultMaxToolCalls,
                timeoutMs: input.timeoutMs ?? defaultTimeoutMs,
                onSessionStarted: rememberOwnSession,
              });
              const finishedAt = now();
              report = {
                id: nextTriageId(),
                subject: tier1.resolved.subject,
                trigger,
                tier: "agent",
                verdict: agentResult.verdict,
                triageSession: agentResult.triageSession,
                harness: agentResult.harness,
                durationMs: Math.max(0, finishedAt - startedAt),
                at: finishedAt,
              };
            } catch (error) {
              if (mode === "agent") throw error;
              const finishedAt = now();
              const message = error instanceof Error ? error.message : String(error);
              const triageSession = error instanceof DiagnosticAgentError ? error.triageSession : undefined;
              report = {
                id: nextTriageId(),
                subject: tier1.resolved.subject,
                trigger,
                tier: "deterministic",
                verdict: tier1.verdict,
                ...(triageSession === undefined ? {} : { triageSession }),
                harness,
                durationMs: Math.max(0, finishedAt - startedAt),
                at: finishedAt,
                escalationNote: `Tier 2 agent failed and fell back to Tier 1: ${message}`,
              };
            }
          }

          await ctx.emit(TriageReported, report);
          return report;
        },
      }),
    );

    api.action(
      action(triageList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const journal = api.journal?.();
          let targetSubject: Subject | undefined;
          if (input.subject !== undefined && journal !== undefined) {
            try {
              targetSubject = resolveSubject(journal, input.subject).subject;
            } catch {
              return { reports: [] };
            }
          }
          const filtered = readReports()
            .filter((r) => (targetSubject === undefined || r.subject === targetSubject))
            .filter((r) => (input.category === undefined || r.verdict.category === input.category))
            .filter((r) => (input.tier === undefined || r.tier === input.tier))
            .reverse();
          const limit = input.limit ?? 20;
          return { reports: filtered.slice(0, limit) };
        },
      }),
    );

    api.action(
      action(triageGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const found = readReports().find((r) => r.id === input.id);
          if (found === undefined) throw new UnknownTriageReport(input.id);
          return found;
        },
      }),
    );

    if (auto) {
      api.on(
        WatchStuck,
        {
          id: "on-watch-stuck",
          from: "now",
          concurrency: { by: (data) => data.subject },
        },
        async (data, step) => {
          if (isOwnSession(data.subject)) return;
          const current = now();
          const previous = lastAutoAt.get(data.subject);
          if (previous !== undefined && current - previous < cooldownMs) return;
          lastAutoAt.set(data.subject, current);
          try {
            await step(
              triageAnalyze,
              {
                subject: data.subject,
                mode: "auto",
                trigger: "watch.stuck",
                reason: `watch.stuck (${data.kind})`,
              },
              { key: "analyze" },
            );
          } catch {
            // Shadow triage must never stall or pause its own subscription.
          }
        },
      );

      api.on(
        RunPaused,
        {
          id: "on-run-paused",
          from: "now",
          concurrency: { by: (data) => data.run },
        },
        async (data, step) => {
          const subject = runSubject(data.run);
          const current = now();
          const previous = lastAutoAt.get(subject);
          if (previous !== undefined && current - previous < cooldownMs) return;
          lastAutoAt.set(subject, current);
          try {
            await step(
              triageAnalyze,
              {
                subject,
                mode: "auto",
                trigger: "workflow.run.paused",
                reason: data.reason,
              },
              { key: "analyze" },
            );
          } catch {
            // Shadow triage must never stall or pause its own subscription.
          }
        },
      );
    }

    api.summarize(() => {
      const reports = readReports();
      const counts: Record<string, number> = { total: reports.length };
      for (const report of reports) {
        const tierKey = `tier:${report.tier}`;
        counts[tierKey] = (counts[tierKey] ?? 0) + 1;
        counts[report.verdict.category] = (counts[report.verdict.category] ?? 0) + 1;
      }
      return counts;
    });
  });
}
