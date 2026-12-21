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
 * - **Shadow-only**: triage writes `triage.reported` records and persists reports, own ephemeral
 *   sessions, and per-subject auto-triage cooldowns in indexed SQLite tables.
 */

import { randomBytes } from "node:crypto";
import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { DeniedError, ValidationError, action, actionName, actionRef, decodeCursor, encodeCursor, hashCursorFilter, previewText } from "@niwa-labs/niwa/core";
import type { StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { DrizzleDb, Plugin, PluginDb, PluginMigration } from "@niwa-labs/niwa/plugin";
import { SessionMarked, sessionTurnSubmit } from "@niwa-labs/niwa/sessions/records";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";
import { WatchStuck, runSubject } from "@niwa-labs/niwa-watch/records";
import type { Subject } from "@niwa-labs/niwa-watch/records";
import { RunPaused } from "@niwa-labs/niwa/workflow/records";

import {
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_MAX_TOOL_CALLS,
  DiagnosticAgentError,
  DiagnosticToolCallGuard,
  TRIAGE_DIAGNOSTIC_ACTION,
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
import type { TriageAnalyzeOutput, TriageId, TriageListItem, TriageReport } from "./records.ts";
import { createTriageSurface, type TriageDiagnosisRow } from "./surface.ts";

export * from "./records.ts";
export {
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_MAX_TOOL_CALLS,
  DiagnosticAgentError,
  DiagnosticToolCallGuard,
  TRIAGE_DIAGNOSTIC_ACTION,
  UnsafeTriageActions,
  disabledToolsForHarness,
  normalizeToolCallArgs,
} from "./agent.ts";
export { UnknownTriageSubject } from "./deterministic.ts";

/** Action exposed to Tier 2 diagnostic sessions: an allowlisted, guarded read-only proxy. */
export const triageDiagnosticCall = actionRef(TRIAGE_DIAGNOSTIC_ACTION, {
  description:
    "Call an allowlisted read-only Niwa inspection action for the bound Tier 2 diagnostic session (internal proxy).",
  input: z.object({
    action: z.string().min(1).describe("Allowlisted read-only Niwa action name"),
    input: z.unknown().optional().describe("Arguments for the read-only action"),
  }),
  output: z.unknown(),
});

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

/** Drizzle table storing triage reports indexed for filtering and newest-first listing. */
export const triageReportsTable = sqliteTable(
  "triage_reports",
  {
    id: text("id").primaryKey(),
    subject: text("subject").notNull(),
    trigger: text("trigger").notNull(),
    tier: text("tier").notNull(),
    category: text("category").notNull(),
    triageSession: text("triage_session"),
    reportJson: text("report_json").notNull(),
    at: integer("at").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    index("triage_reports_subject_seq_idx").on(table.subject, table.seq),
    index("triage_reports_category_idx").on(table.category),
    index("triage_reports_tier_idx").on(table.tier),
    index("triage_reports_seq_idx").on(table.seq),
  ],
);

/** Drizzle table tracking ephemeral diagnostic sessions to prevent recursive triage. */
export const triageOwnSessionsTable = sqliteTable("triage_own_sessions", {
  key: text("key").primaryKey(),
});

/** Drizzle table persisting per-subject automatic triage cooldown timestamps. */
export const triageCooldownsTable = sqliteTable("triage_cooldowns", {
  subject: text("subject").primaryKey(),
  lastAutoAt: integer("last_auto_at").notNull(),
});

const TRIAGE_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_triage_tables",
    sql: `
CREATE TABLE IF NOT EXISTS triage_reports (
  id             TEXT    PRIMARY KEY,
  subject        TEXT    NOT NULL,
  trigger        TEXT    NOT NULL,
  tier           TEXT    NOT NULL,
  category       TEXT    NOT NULL,
  triage_session TEXT,
  report_json    TEXT    NOT NULL,
  at             INTEGER NOT NULL,
  seq            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS triage_reports_subject_seq_idx ON triage_reports (subject, seq);
CREATE INDEX IF NOT EXISTS triage_reports_category_idx ON triage_reports (category);
CREATE INDEX IF NOT EXISTS triage_reports_tier_idx ON triage_reports (tier);
CREATE INDEX IF NOT EXISTS triage_reports_seq_idx ON triage_reports (seq);

CREATE TABLE IF NOT EXISTS triage_own_sessions (
  key TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS triage_cooldowns (
  subject      TEXT    PRIMARY KEY,
  last_auto_at INTEGER NOT NULL
);
`,
  },
  {
    version: 2,
    name: "index_triage_reports_at_id_trigger",
    sql: `
CREATE INDEX IF NOT EXISTS triage_reports_at_id_idx ON triage_reports (at DESC, id DESC);
CREATE INDEX IF NOT EXISTS triage_reports_trigger_idx ON triage_reports (trigger);
`,
  },
];

const DEFAULT_TRIAGE_LIST_LIMIT = 10;
const TriageCursorKeySchema = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);

function sanitizeReport(report: TriageReport): TriageReport {
  if (report.escalationNote === "") {
    const { escalationNote: _empty, ...rest } = report;
    return rest;
  }
  return report;
}

function receiptOfReport(report: TriageReport): TriageAnalyzeOutput {
  return {
    id: report.id,
    subject: report.subject,
    tier: report.tier,
    at: report.at,
    verdict: {
      category: report.verdict.category,
      confidence: report.verdict.confidence,
      summary: report.verdict.summary,
    },
  };
}

function listCardOfReport(report: TriageReport): TriageListItem {
  const preview = previewText(report.verdict.summary, 240);
  return {
    id: report.id,
    subject: report.subject,
    trigger: report.trigger,
    tier: report.tier,
    at: report.at,
    verdict: {
      category: report.verdict.category,
      confidence: report.verdict.confidence,
      summary: preview.text,
      ...(preview.truncated ? { summaryTruncated: true as const } : {}),
    },
  };
}

function nextTriageId(): TriageId {
  return TriageIdSchema.parse(`triage-${randomBytes(6).toString("hex")}`);
}

function insertReport(client: DrizzleDb, report: TriageReport, atSeq: number): void {
  client
    .insert(triageReportsTable)
    .values({
      id: report.id,
      subject: report.subject,
      trigger: report.trigger,
      tier: report.tier,
      category: report.verdict.category,
      triageSession: report.triageSession ?? null,
      reportJson: JSON.stringify(report),
      at: report.at,
      seq: atSeq,
    })
    .onConflictDoNothing()
    .run();
  if (report.triageSession !== undefined) {
    client.insert(triageOwnSessionsTable).values({ key: report.triageSession }).onConflictDoNothing().run();
  }
}

function readReportsForSurface(db: PluginDb, ids?: readonly TriageId[]): TriageDiagnosisRow[] {
  if (!db.open) return [];
  if (ids !== undefined && ids.length === 0) return [];
  const baseQuery = db.client.select().from(triageReportsTable);
  const rows = (
    ids === undefined
      ? baseQuery
      : baseQuery.where(inArray(triageReportsTable.id, [...ids]))
  )
    .orderBy(desc(triageReportsTable.at), desc(triageReportsTable.seq), desc(triageReportsTable.id))
    .all();

  const latestBySubject = new Map<string, string>();
  if (ids === undefined) {
    for (const row of rows) {
      if (!latestBySubject.has(row.subject)) {
        latestBySubject.set(row.subject, row.id);
      }
    }
  } else {
    const subjects = new Set(rows.map((r) => r.subject));
    for (const subject of subjects) {
      const top = db.client
        .select({ id: triageReportsTable.id })
        .from(triageReportsTable)
        .where(eq(triageReportsTable.subject, subject))
        .orderBy(desc(triageReportsTable.at), desc(triageReportsTable.seq), desc(triageReportsTable.id))
        .limit(1)
        .get();
      if (top !== undefined) latestBySubject.set(subject, top.id);
    }
  }

  return rows.map((row) => ({
    report: sanitizeReport(JSON.parse(row.reportJson) as TriageReport),
    seq: row.seq,
    isLatestForSubject: latestBySubject.get(row.subject) === row.id,
  }));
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
    api.db.migrate(TRIAGE_MIGRATIONS);
    api.declare(...TRIAGE_TYPES);
    const surface = createTriageSurface({
      readReports: (ids) => readReportsForSurface(api.db, ids),
    });
    for (const src of surface.sources) api.offer(SURFACE_SOURCE, src);
    for (const slice of surface.slices) api.offer(GLANCE_SLICE, slice);
    api.offer(UI_MODULE, surface.uiModule);

    let clock: (() => number) | undefined;
    const now = (): number => clock?.() ?? Date.now();

    api.service((ctx) => {
      clock = () => ctx.now();
      return () => {};
    });

    const isOwnSession = (subject: string): boolean => {
      if (!api.db.open) return false;
      const direct = api.db.client
        .select({ key: triageOwnSessionsTable.key })
        .from(triageOwnSessionsTable)
        .where(eq(triageOwnSessionsTable.key, subject))
        .get();
      if (direct !== undefined) return true;
      if (subject.startsWith("session:")) {
        const ref = subject.slice("session:".length);
        const stripped = api.db.client
          .select({ key: triageOwnSessionsTable.key })
          .from(triageOwnSessionsTable)
          .where(eq(triageOwnSessionsTable.key, ref))
          .get();
        if (stripped !== undefined) return true;
      }
      return false;
    };

    const rememberOwnSession = (info: { id: string; ref: string }): void => {
      if (!api.db.open) return;
      api.db.transaction((tx) => {
        for (const key of [info.id, info.ref, `session:${info.ref}`]) {
          tx.insert(triageOwnSessionsTable).values({ key }).onConflictDoNothing().run();
        }
      });
    };

    // Tier 2 sessions see only `triage.diagnostic.call`. Each diagnostic owns a guard bound to the
    // host-stamped session mark from the public `session.marked` record; nothing here touches the
    // host's owner asker or private sessions tables.
    const activeGuards = new Map<string, DiagnosticToolCallGuard>();
    const markOfSession = (ref: string): string | undefined => {
      const journal = api.journal?.();
      if (journal === undefined) return undefined;
      const rows = journal.find({ type: SessionMarked.name, field: "session", equals: ref });
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const parsed = SessionMarked.schema.safeParse(rows[i]!.data);
        if (parsed.success) return parsed.data.mark;
      }
      return undefined;
    };
    const bindGuardToSession = (info: { id: string; ref: string }, guard: DiagnosticToolCallGuard): void => {
      const mark = markOfSession(info.ref);
      if (mark === undefined) {
        throw new DiagnosticAgentError(
          `diagnostic session ${info.id} has no public session.marked record; refusing unguarded Tier 2`,
          info.id,
        );
      }
      if (activeGuards.has(mark)) {
        throw new DiagnosticAgentError(`diagnostic session mark ${mark} is already bound to another guard`, info.id);
      }
      guard.principalIds.add(mark);
      activeGuards.set(mark, guard);
    };
    const releaseGuard = (guard: DiagnosticToolCallGuard): void => {
      for (const mark of guard.principalIds) {
        if (activeGuards.get(mark) === guard) activeGuards.delete(mark);
      }
      guard.principalIds.clear();
    };

    const claimAutoCooldown = (subject: string, current: number): boolean => {
      if (!api.db.open) return true;
      return api.db.transaction((tx) => {
        const row = tx
          .select({ lastAutoAt: triageCooldownsTable.lastAutoAt })
          .from(triageCooldownsTable)
          .where(eq(triageCooldownsTable.subject, subject))
          .get();
        if (row !== undefined && current - row.lastAutoAt < cooldownMs) return false;
        tx.insert(triageCooldownsTable)
          .values({ subject, lastAutoAt: current })
          .onConflictDoUpdate({ target: triageCooldownsTable.subject, set: { lastAutoAt: current } })
          .run();
        return true;
      });
    };

    const resolveCallerActions = (caller: Parameters<typeof api.narrow>[0]): string[] => {
      // Internal automatic triage runs as a handler; every other caller is held to its own grant
      // and fails closed when none of the configured read-only actions are permitted.
      if (caller.kind === "handler") return [...configuredActions];
      return configuredActions.filter((name) => !("refused" in api.narrow(caller, [name])));
    };

    api.action(
      action(triageDiagnosticCall, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          if (ctx.caller.kind !== "client" || ctx.caller.principal?.kind !== "session") {
            throw new DeniedError("triage diagnostic proxy requires a session caller");
          }
          const guard = activeGuards.get(ctx.caller.principal.id);
          if (guard === undefined) {
            throw new DeniedError("triage diagnostic proxy requires an active bound diagnostic session");
          }
          const decision = guard.decide(input.action, input.input);
          if (!decision.allowed) throw new DeniedError(`${decision.reason}: ${decision.message}`);
          try {
            // Host/handler diagnostics keep host scope; a client caller's proxy executes as that
            // exact principal so target ACLs, deny rules, and scopes still apply.
            return await api.call(actionName(input.action), input.input ?? {}, {
              ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
              ...(guard.callerPrincipal === undefined ? {} : { as: guard.callerPrincipal }),
            });
          } catch (error) {
            if (error instanceof ValidationError) guard.refund(input.action, input.input);
            throw error;
          }
        },
      }),
    );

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
            const maxToolCalls = input.maxToolCalls ?? defaultMaxToolCalls;
            const allowedActions = resolveCallerActions(ctx.caller);
            if (allowedActions.length === 0) {
              throw new DeniedError("triage diagnostics require at least one permitted read-only action");
            }
            const callerPrincipal = ctx.caller.kind === "client" ? ctx.caller.principal : undefined;
            if (ctx.caller.kind === "client" && callerPrincipal === undefined) {
              throw new DeniedError("triage diagnostics require an identified caller principal");
            }
            const guard = new DiagnosticToolCallGuard(maxToolCalls, allowedActions);
            guard.callerPrincipal = callerPrincipal;
            try {
              const agentResult = await runDiagnosticAgent({
                ctx,
                packet: tier1.packet,
                harness,
                model,
                cwd: options.cwd ?? process.cwd(),
                actions: allowedActions,
                maxToolCalls,
                timeoutMs: input.timeoutMs ?? defaultTimeoutMs,
                onSessionStarted: (info) => {
                  rememberOwnSession(info);
                  bindGuardToSession(info, guard);
                },
                submitTurn: async (session, message, operation) => {
                  const submitted = await api.call(sessionTurnSubmit, { session, operation, message });
                  return submitted.handle;
                },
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
            } finally {
              releaseGuard(guard);
            }
          }

          const sanitized = sanitizeReport(report);
          ctx.db.transaction((tx) => {
            const stored = tx.emit(TriageReported, sanitized);
            insertReport(tx.client, sanitized, Number(stored.seq));
          });
          return input.includeReport === true ? sanitized : receiptOfReport(sanitized);
        },
      }),
    );

    api.action(
      action(triageList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const detail = input.detail ?? "summary";
          const limit = input.limit ?? DEFAULT_TRIAGE_LIST_LIMIT;
          const journal = api.journal?.();
          let targetSubject: Subject | undefined;
          let unresolvedSubject = false;
          if (input.subject !== undefined && journal !== undefined) {
            try {
              targetSubject = resolveSubject(journal, input.subject).subject;
            } catch {
              unresolvedSubject = true;
            }
          }
          const filterHash = hashCursorFilter({
            subject: targetSubject ?? input.subject?.trim(),
            category: input.category,
            tier: input.tier,
            trigger: input.trigger,
            since: input.since,
            detail,
          });
          const cursor =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: triageList.name,
                  filterHash,
                  keySchema: TriageCursorKeySchema,
                }).key;
          if (!api.db.open || unresolvedSubject) return { reports: [] };
          const conditions = [];
          if (targetSubject !== undefined) conditions.push(eq(triageReportsTable.subject, targetSubject));
          if (input.category !== undefined) conditions.push(eq(triageReportsTable.category, input.category));
          if (input.tier !== undefined) conditions.push(eq(triageReportsTable.tier, input.tier));
          if (input.trigger !== undefined) conditions.push(eq(triageReportsTable.trigger, input.trigger));
          if (input.since !== undefined) conditions.push(gte(triageReportsTable.at, input.since));
          if (cursor !== undefined) {
            const [cursorAt, cursorId] = cursor;
            conditions.push(
              or(
                lt(triageReportsTable.at, cursorAt),
                and(eq(triageReportsTable.at, cursorAt), lt(triageReportsTable.id, cursorId)),
              )!,
            );
          }
          const query = api.db.client.select().from(triageReportsTable);
          const fetched = (
            conditions.length === 0
              ? query
              : query.where(conditions.length === 1 ? conditions[0]! : and(...conditions))
          )
            .orderBy(desc(triageReportsTable.at), desc(triageReportsTable.id))
            .limit(limit + 1)
            .all();
          const hasMore = fetched.length > limit;
          const pageRows = hasMore ? fetched.slice(0, limit) : fetched;
          const reports: TriageListItem[] = pageRows.map((row) => {
            const parsed = sanitizeReport(JSON.parse(row.reportJson) as TriageReport);
            return detail === "full" ? parsed : listCardOfReport(parsed);
          });
          const last = pageRows.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({
                  a: triageList.name,
                  f: filterHash,
                  k: [last.at, last.id] as const,
                })
              : undefined;
          return {
            reports,
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        },
      }),
    );

    api.action(
      action(triageGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          if (!api.db.open) throw new UnknownTriageReport(input.id);
          const row = api.db.client
            .select({ reportJson: triageReportsTable.reportJson })
            .from(triageReportsTable)
            .where(eq(triageReportsTable.id, input.id))
            .get();
          if (row === undefined) throw new UnknownTriageReport(input.id);
          return sanitizeReport(JSON.parse(row.reportJson) as TriageReport);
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
        async (data, ctx) => {
          if (isOwnSession(data.subject)) return;
          if (!claimAutoCooldown(data.subject, now())) return;
          try {
            await ctx.call(
              triageAnalyze,
              {
                subject: data.subject,
                mode: "auto",
                trigger: "watch.stuck",
                reason: `watch.stuck (${data.kind})`,
              },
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
        async (data, ctx) => {
          const subject = runSubject(data.run);
          if (!claimAutoCooldown(subject, now())) return;
          try {
            await ctx.call(
              triageAnalyze,
              {
                subject,
                mode: "auto",
                trigger: "workflow.run.paused",
                reason: data.reason,
              },
            );
          } catch {
            // Shadow triage must never stall or pause its own subscription.
          }
        },
      );
    }

    api.summarize(() => {
      if (!api.db.open) return { total: 0 };
      const rows = api.db.client
        .select({
          tier: triageReportsTable.tier,
          category: triageReportsTable.category,
          total: sql<number>`count(*)`,
        })
        .from(triageReportsTable)
        .groupBy(triageReportsTable.tier, triageReportsTable.category)
        .all();
      const counts: Record<string, number> = { total: 0 };
      for (const row of rows) {
        counts.total = (counts.total ?? 0) + row.total;
        const tierKey = `tier:${row.tier}`;
        counts[tierKey] = (counts[tierKey] ?? 0) + row.total;
        counts[row.category] = (counts[row.category] ?? 0) + row.total;
      }
      return counts;
    });
  }, { summary: "Diagnose stuck or failing runs and sessions" });
}
