/**
 * Surface sources, glance slices, and UI module manifest for `@niwa-labs/niwa-continuity`.
 *
 * Pure server module (zero React or browser UI imports).
 */

import { fileURLToPath } from "node:url";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import type { Caller } from "@niwa-labs/niwa/core";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Change,
  type Commit,
  type Item,
  type Measure,
  type ReadContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import type { Detector, JobState, RunState, Signal, SignalState, TrState, Truth, WsState } from "./contracts.ts";
import {
  ContinuityCapsuleCreated,
  ContinuityDistillChanged,
  ContinuityDreamApplied,
  ContinuityDreamChanged,
  ContinuityDreamDecided,
  ContinuitySignalChanged,
  ContinuityTriggerChanged,
  ContinuityWorkstreamChanged,
} from "./records.ts";
import {
  continuityDistillJobsTable,
  continuityDreamOpsTable,
  continuityDreamRunsTable,
  continuityReturnTriggersTable,
  continuitySignalRefsTable,
  continuitySourceDetailsTable,
  continuitySourcesTable,
  continuityWorkstreamsTable,
} from "./schema.ts";

// ---------------------------------------------------------------------------
// Row projections (internal domain shapes + redacted SafeRow variants)
// ---------------------------------------------------------------------------

export interface StreamRow {
  readonly id: string;
  readonly scope: string;
  readonly title: string;
  readonly goal: string;
  readonly state: WsState;
  readonly rev: number;
  readonly changedAt: number;
  readonly openLoops: number;
  readonly sessionCount: number;
  readonly disputed: boolean;
  readonly deltaText: string | null;
}

export interface SignalRow {
  readonly id: string;
  readonly scope: string;
  readonly streamId: string;
  readonly detector: Detector;
  readonly title: string;
  readonly why: string;
  readonly state: SignalState;
  readonly snoozeUntil: number | null;
  readonly rev: number;
  readonly changedAt: number;
}

export interface TriggerRow {
  readonly id: string;
  readonly scope: string;
  readonly streamId: string;
  readonly intent: string;
  readonly state: TrState;
  readonly truth: Truth;
  readonly why: string;
  readonly needsConfirmation: boolean;
  readonly rev: number;
  readonly expiresAt: number | null;
  readonly updatedAt: number;
}

export interface DreamRow {
  readonly id: string;
  readonly scope: string;
  readonly state: RunState;
  readonly rev: number;
  readonly digest: string | null;
  readonly reason: string | null;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly staged: number;
  readonly blocked: number;
  readonly applied: number;
  readonly rejected: number;
  readonly stale: number;
  readonly canApply: boolean;
}

export interface DistillJobRow {
  readonly id: string;
  readonly scope: string;
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly cause: string;
  readonly state: JobState;
  readonly dueAt: number;
  readonly path: string | null;
  readonly reason: string | null;
  readonly attempts: number;
  readonly updatedAt: number;
}

export interface ContinuitySurfaceDeps {
  readonly db: PluginDb;
  readonly scopesForCaller: (caller: Caller) => readonly string[];
  readonly canCommitMemory: () => boolean;
  readonly clock: () => number;
}

function isRedactedAudience(auth: ReadContext): boolean {
  return auth.audience === "publicLine" || auth.audience === "model";
}

function allowScope(deps: ContinuitySurfaceDeps, auth: ReadContext, scope: string, actionName: string): boolean {
  if (!auth.isOwner && !auth.canCall(actionName)) return false;
  return deps.scopesForCaller(auth.caller).includes(scope);
}

function entityKeysFromCommit(commit: Commit, recordTypes: ReadonlySet<string>): readonly Change<string>[] {
  const keys = new Set<string>();
  let reset = false;
  for (const rec of commit.records) {
    if (!recordTypes.has(rec.type)) continue;
    const data = rec.data as { entityId?: unknown } | null;
    if (typeof data?.entityId === "string" && data.entityId.length > 0) {
      keys.add(data.entityId);
    } else {
      reset = true;
    }
  }
  if (reset) return [{ kind: "reset" }];
  if (keys.size > 0) return [{ kind: "keys", keys: [...keys] }];
  return [];
}

function parseStreamSummary(raw: string): {
  deltaText: string | null;
  openLoops: number;
  sessionCount: number;
  disputed: boolean;
} {
  try {
    const parsed = JSON.parse(raw) as {
      delta?: { text?: string } | null;
      openLoops?: number;
      sessionCount?: number;
      disputed?: boolean;
    };
    return {
      deltaText: typeof parsed.delta?.text === "string" ? parsed.delta.text : null,
      openLoops: typeof parsed.openLoops === "number" ? parsed.openLoops : 0,
      sessionCount: typeof parsed.sessionCount === "number" ? parsed.sessionCount : 0,
      disputed: Boolean(parsed.disputed),
    };
  } catch {
    return { deltaText: null, openLoops: 0, sessionCount: 0, disputed: false };
  }
}

function parseSignalView(raw: string): { title: string; why: string } {
  try {
    const parsed = JSON.parse(raw) as Partial<Signal>;
    return {
      title: typeof parsed.title === "string" ? parsed.title : "Continuity signal",
      why: typeof parsed.why === "string" ? parsed.why : "",
    };
  } catch {
    return { title: "Continuity signal", why: "" };
  }
}

function parseTriggerEval(raw: string): { truth: Truth; why: string; needsConfirmation: boolean } {
  try {
    const parsed = JSON.parse(raw) as { truth?: Truth; why?: string; needsConfirmation?: boolean };
    return {
      truth: parsed.truth ?? "unknown",
      why: typeof parsed.why === "string" ? parsed.why : "",
      needsConfirmation: Boolean(parsed.needsConfirmation),
    };
  } catch {
    return { truth: "unknown", why: "", needsConfirmation: false };
  }
}

function mapStreamRows(rows: readonly (typeof continuityWorkstreamsTable.$inferSelect)[]): StreamRow[] {
  return rows.map((row) => {
    const summary = parseStreamSummary(row.summaryJson);
    return {
      id: row.id,
      scope: row.scope,
      title: row.title,
      goal: row.goal,
      state: row.state as WsState,
      rev: row.rev,
      changedAt: row.changedAt,
      openLoops: summary.openLoops,
      sessionCount: summary.sessionCount,
      disputed: summary.disputed,
      deltaText: summary.deltaText,
    };
  });
}

function mapSignalRows(rows: readonly (typeof continuitySignalRefsTable.$inferSelect)[]): SignalRow[] {
  return rows.map((row) => {
    const view = parseSignalView(row.viewJson);
    return {
      id: row.id,
      scope: row.scope,
      streamId: row.streamId,
      detector: row.detector as Detector,
      title: view.title,
      why: view.why,
      state: row.state as SignalState,
      snoozeUntil: row.snoozeUntil,
      rev: row.rev,
      changedAt: row.changedAt,
    };
  });
}

function readTriggerRows(db: PluginDb, ids?: readonly string[]): TriggerRow[] {
  if (!db.open) return [];
  const raw =
    ids === undefined
      ? db.client.select().from(continuityReturnTriggersTable).all()
      : ids.length === 0
        ? []
        : db.client.select().from(continuityReturnTriggersTable).where(inArray(continuityReturnTriggersTable.id, [...ids])).all();
  if (raw.length === 0) return [];
  const streamIds = [...new Set(raw.map((r) => r.streamId))];
  const streams = db.client
    .select({ id: continuityWorkstreamsTable.id, scope: continuityWorkstreamsTable.scope })
    .from(continuityWorkstreamsTable)
    .where(inArray(continuityWorkstreamsTable.id, streamIds))
    .all();
  const scopeByStream = new Map(streams.map((s) => [s.id, s.scope]));
  return raw.map((row) => {
    const ev = parseTriggerEval(row.evalJson);
    return {
      id: row.id,
      scope: scopeByStream.get(row.streamId) ?? "default",
      streamId: row.streamId,
      intent: row.intent,
      state: row.state as TrState,
      truth: ev.truth,
      why: ev.why,
      needsConfirmation: ev.needsConfirmation,
      rev: row.rev,
      expiresAt: row.expiresAt,
      updatedAt: row.updatedAt,
    };
  });
}

function readDreamRows(db: PluginDb, canCommitMemory: () => boolean, ids?: readonly string[]): DreamRow[] {
  if (!db.open) return [];
  const runs =
    ids === undefined
      ? db.client.select().from(continuityDreamRunsTable).all()
      : ids.length === 0
        ? []
        : db.client.select().from(continuityDreamRunsTable).where(inArray(continuityDreamRunsTable.id, [...ids])).all();
  if (runs.length === 0) return [];
  const runIds = runs.map((r) => r.id);
  const ops = db.client
    .select({ runId: continuityDreamOpsTable.runId, state: continuityDreamOpsTable.state })
    .from(continuityDreamOpsTable)
    .where(inArray(continuityDreamOpsTable.runId, runIds))
    .all();
  const countsByRun = new Map<string, { staged: number; blocked: number; applied: number; rejected: number; stale: number }>();
  for (const op of ops) {
    let entry = countsByRun.get(op.runId);
    if (entry === undefined) {
      entry = { staged: 0, blocked: 0, applied: 0, rejected: 0, stale: 0 };
      countsByRun.set(op.runId, entry);
    }
    if (op.state === "staged") entry.staged += 1;
    else if (op.state === "blocked") entry.blocked += 1;
    else if (op.state === "applied") entry.applied += 1;
    else if (op.state === "rejected") entry.rejected += 1;
    else if (op.state === "stale") entry.stale += 1;
  }
  const canCommit = canCommitMemory();
  return runs.map((run) => {
    const counts = countsByRun.get(run.id) ?? { staged: 0, blocked: 0, applied: 0, rejected: 0, stale: 0 };
    return {
      id: run.id,
      scope: run.scope,
      state: run.state as RunState,
      rev: run.rev,
      digest: run.digest,
      reason: run.reason,
      startedAt: run.startedAt,
      updatedAt: run.updatedAt,
      staged: counts.staged,
      blocked: counts.blocked,
      applied: counts.applied,
      rejected: counts.rejected,
      stale: counts.stale,
      canApply: canCommit && run.state === "review" && run.digest !== null && counts.staged > 0,
    };
  });
}

function readDistillJobRows(db: PluginDb, ids?: readonly string[]): DistillJobRow[] {
  if (!db.open) return [];
  const jobs =
    ids === undefined
      ? db.client.select().from(continuityDistillJobsTable).all()
      : ids.length === 0
        ? []
        : db.client.select().from(continuityDistillJobsTable).where(inArray(continuityDistillJobsTable.id, [...ids])).all();
  if (jobs.length === 0) return [];
  const sourceIds = [...new Set(jobs.map((j) => j.sourceId))];
  const sources = db.client
    .select({ id: continuitySourcesTable.id, scope: continuitySourcesTable.scope })
    .from(continuitySourcesTable)
    .where(inArray(continuitySourcesTable.id, sourceIds))
    .all();
  const details = db.client
    .select({ sourceId: continuitySourceDetailsTable.sourceId, label: continuitySourceDetailsTable.label })
    .from(continuitySourceDetailsTable)
    .where(inArray(continuitySourceDetailsTable.sourceId, sourceIds))
    .all();
  const scopeBySource = new Map(sources.map((s) => [s.id, s.scope]));
  const labelBySource = new Map(details.map((d) => [d.sourceId, d.label]));
  return jobs.map((job) => ({
    id: job.id,
    scope: scopeBySource.get(job.sourceId) ?? "default",
    sourceId: job.sourceId,
    sourceLabel: labelBySource.get(job.sourceId) ?? job.sourceId,
    cause: job.cause,
    state: job.state as JobState,
    dueAt: job.dueAt,
    path: job.path,
    reason: job.reason,
    attempts: job.attempts,
    updatedAt: job.updatedAt,
  }));
}

// ---------------------------------------------------------------------------
// Factory wiring Sources, Slices, and UI Module Manifest
// ---------------------------------------------------------------------------

export interface ContinuitySurfaces {
  readonly sources: {
    readonly streams: Source<string, StreamRow, StreamRow>;
    readonly signals: Source<string, SignalRow, SignalRow>;
    readonly triggers: Source<string, TriggerRow, TriggerRow>;
    readonly dream: Source<string, DreamRow, DreamRow>;
    readonly jobs: Source<string, DistillJobRow, DistillJobRow>;
  };
  readonly slices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
}

const STREAM_RECORD_TYPES = new Set<string>([ContinuityWorkstreamChanged.name, ContinuityCapsuleCreated.name]);
const SIGNAL_RECORD_TYPES = new Set<string>([ContinuitySignalChanged.name]);
const TRIGGER_RECORD_TYPES = new Set<string>([ContinuityTriggerChanged.name]);
const DREAM_RECORD_TYPES = new Set<string>([
  ContinuityDreamChanged.name,
  ContinuityDreamDecided.name,
  ContinuityDreamApplied.name,
]);
const JOB_RECORD_TYPES = new Set<string>([ContinuityDistillChanged.name]);

export function createContinuitySurfaces(deps: ContinuitySurfaceDeps): ContinuitySurfaces {
  const streamsSource = defineSource<string, StreamRow, StreamRow>({
    id: "continuity.streams",
    key: (row) => row.id,
    affected(commit) {
      if (commit.records.some((r) => r.type === ContinuityCapsuleCreated.name)) {
        return [{ kind: "reset" }];
      }
      return entityKeysFromCommit(commit, STREAM_RECORD_TYPES);
    },
    snapshot(_partition, at) {
      const rows = deps.db.open ? mapStreamRows(deps.db.client.select().from(continuityWorkstreamsTable).all()) : [];
      return { rows, rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const rows =
        deps.db.open && keys.length > 0
          ? mapStreamRows(
              deps.db.client.select().from(continuityWorkstreamsTable).where(inArray(continuityWorkstreamsTable.id, [...keys])).all(),
            )
          : [];
      return { rows, rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth, row) {
      if (!allowScope(deps, auth, row.scope, "continuity.workstream.list")) return null;
      if (isRedactedAudience(auth)) {
        return {
          ...row,
          title: `Workstream ${row.id}`,
          goal: "",
          deltaText: null,
        };
      }
      return row;
    },
  });

  const signalsSource = defineSource<string, SignalRow, SignalRow>({
    id: "continuity.signals",
    key: (row) => row.id,
    affected(commit) {
      if (commit.records.some((r) => r.type === ContinuityTriggerChanged.name)) {
        return [{ kind: "reset" }];
      }
      return entityKeysFromCommit(commit, SIGNAL_RECORD_TYPES);
    },
    snapshot(_partition, at) {
      const rows = deps.db.open ? mapSignalRows(deps.db.client.select().from(continuitySignalRefsTable).all()) : [];
      return { rows, rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const rows =
        deps.db.open && keys.length > 0
          ? mapSignalRows(
              deps.db.client.select().from(continuitySignalRefsTable).where(inArray(continuitySignalRefsTable.id, [...keys])).all(),
            )
          : [];
      return { rows, rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth, row) {
      if (!allowScope(deps, auth, row.scope, "continuity.signal.list")) return null;
      if (isRedactedAudience(auth)) {
        return {
          ...row,
          title: `Signal (${row.detector})`,
          why: "",
        };
      }
      return row;
    },
    nextChangeAt(row) {
      return row.state === "snoozed" && row.snoozeUntil !== null ? row.snoozeUntil : undefined;
    },
  });

  const triggersSource = defineSource<string, TriggerRow, TriggerRow>({
    id: "continuity.triggers",
    key: (row) => row.id,
    affected(commit) {
      return entityKeysFromCommit(commit, TRIGGER_RECORD_TYPES);
    },
    snapshot(_partition, at) {
      return { rows: readTriggerRows(deps.db), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      return { rows: readTriggerRows(deps.db, keys), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth, row) {
      if (!allowScope(deps, auth, row.scope, "continuity.trigger.list")) return null;
      if (isRedactedAudience(auth)) {
        return {
          ...row,
          intent: `Trigger ${row.id}`,
          why: "",
        };
      }
      return row;
    },
    nextChangeAt(row) {
      return row.expiresAt ?? undefined;
    },
  });

  const dreamSource = defineSource<string, DreamRow, DreamRow>({
    id: "continuity.dream",
    key: (row) => row.id,
    affected(commit) {
      return entityKeysFromCommit(commit, DREAM_RECORD_TYPES);
    },
    snapshot(_partition, at) {
      return { rows: readDreamRows(deps.db, deps.canCommitMemory), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      return { rows: readDreamRows(deps.db, deps.canCommitMemory, keys), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth, row) {
      if (!allowScope(deps, auth, row.scope, "continuity.dream.list")) return null;
      if (isRedactedAudience(auth)) {
        return {
          ...row,
          reason: null,
        };
      }
      return row;
    },
  });

  const jobsSource = defineSource<string, DistillJobRow, DistillJobRow>({
    id: "continuity.jobs",
    key: (row) => row.id,
    affected(commit) {
      return entityKeysFromCommit(commit, JOB_RECORD_TYPES);
    },
    snapshot(_partition, at) {
      return { rows: readDistillJobRows(deps.db), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      return { rows: readDistillJobRows(deps.db, keys), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth, row) {
      if (!allowScope(deps, auth, row.scope, "continuity.distill.list")) return null;
      if (isRedactedAudience(auth)) {
        return {
          ...row,
          sourceLabel: row.sourceId,
          reason: null,
        };
      }
      return row;
    },
    nextChangeAt(row) {
      return row.state === "scheduled" ? row.dueAt : undefined;
    },
  });

  // ---- Slices ---------------------------------------------------------------

  const streamsSlice = defineSlice<StreamRow>({
    id: "continuity.streams",
    source: streamsSource,
    title: "Workstreams",
    more: target.screen("continuity.overview"),
    select: (row) => row.state === "active" || row.state === "provisional" || row.state === "waiting",
    project(row): Item {
      const measures: Measure[] = [];
      if (row.openLoops > 0) measures.push({ kind: "count", value: row.openLoops, label: "loops" });
      if (row.sessionCount > 0) measures.push({ kind: "count", value: row.sessionCount, label: "sessions" });
      return {
        id: `continuity.stream/${row.id}`,
        subject: { kind: "workstream", id: row.id },
        severity: row.disputed || row.openLoops > 0 ? "notice" : "info",
        short: row.disputed ? `Disputed · ${row.title}` : row.openLoops > 0 ? `${row.title} (${String(row.openLoops)} open)` : row.title,
        title: row.title,
        ...(row.deltaText ? { subtitle: row.deltaText } : row.goal ? { subtitle: row.goal } : {}),
        origin: "system",
        measures,
        open: target.entity("workstream", row.id),
        commands: ["continuity.workstream.update"],
        sortAt: row.changedAt,
      };
    },
  });

  const signalsSlice = defineSlice<SignalRow>({
    id: "continuity.signals",
    source: signalsSource,
    title: "Continuity Signals",
    more: target.screen("continuity.overview"),
    select: (row) => row.state === "visible",
    project(row): Item {
      const high = row.detector === "return" || row.detector === "contradiction" || row.detector === "overlap";
      return {
        id: `continuity.signal/${row.id}`,
        subject: { kind: "signal", id: row.id },
        severity: high ? "act" : "notice",
        short: `${row.detector}: ${row.title}`,
        title: row.title,
        ...(row.why ? { subtitle: row.why } : {}),
        origin: "system",
        measures: [{ kind: "time", at: row.changedAt, meaning: "since" }],
        open: target.screen("continuity.workstream", { id: row.streamId, signal: row.id }),
        commands: ["continuity.signal.snooze", "continuity.signal.close"],
        sortAt: row.changedAt,
      };
    },
  });

  const triggersSlice = defineSlice<TriggerRow>({
    id: "continuity.triggers",
    source: triggersSource,
    title: "Return Triggers",
    more: target.screen("continuity.triggers"),
    select: (row) => row.state === "matched" || row.state === "fired" || row.state === "candidate" || row.state === "armed",
    project(row): Item {
      const ready = row.state === "matched" || row.state === "fired";
      const measures: Measure[] = [{ kind: "phase", name: row.state }];
      if (row.expiresAt !== null) measures.push({ kind: "time", at: row.expiresAt, meaning: "due", label: "expires" });
      return {
        id: `continuity.trigger/${row.id}`,
        subject: { kind: "trigger", id: row.id },
        severity: ready ? "act" : row.state === "candidate" ? "notice" : "info",
        short: ready ? `Triggered: ${row.intent}` : row.intent,
        title: row.intent,
        ...(row.why ? { subtitle: row.why } : {}),
        origin: "system",
        measures,
        open: target.screen("continuity.triggers", { id: row.id, stream: row.streamId }),
        commands:
          row.state === "matched"
            ? ["continuity.trigger.confirm", "continuity.trigger.cancel"]
            : row.state === "candidate"
              ? ["continuity.trigger.arm", "continuity.trigger.cancel"]
              : ["continuity.trigger.cancel"],
        ...(row.expiresAt !== null ? { nextChangeAt: row.expiresAt } : {}),
        sortAt: row.updatedAt,
      };
    },
  });

  const dreamSlice = defineSlice<DreamRow>({
    id: "continuity.dream",
    source: dreamSource,
    title: "Dream Review",
    more: target.screen("continuity.dream"),
    select: (row) =>
      row.state === "review" ||
      row.state === "queued" ||
      row.state === "light" ||
      row.state === "rem" ||
      row.state === "deep" ||
      row.state === "applying" ||
      row.state === "failed",
    project(row): Item {
      const reviewReady = row.state === "review" && row.staged > 0;
      const measures: Measure[] = [{ kind: "phase", name: row.state }];
      if (row.staged > 0) measures.push({ kind: "count", value: row.staged, label: "staged" });
      if (row.blocked > 0) measures.push({ kind: "count", value: row.blocked, label: "blocked" });
      return {
        id: `continuity.dream/${row.id}`,
        subject: { kind: "dream", id: row.id },
        ...(reviewReady ? { decisionKey: `continuity.dream:${row.id}:${String(row.rev)}` } : {}),
        severity: row.state === "failed" ? "urgent" : reviewReady ? "act" : "info",
        short: reviewReady
          ? `Dream review (${String(row.staged)} staged)`
          : row.state === "failed"
            ? "Dream failed"
            : `Dream ${row.state}`,
        title: reviewReady
          ? `Nightly dream diff ready (${String(row.staged)} staged changes)`
          : `Dream run ${row.id} (${row.state})`,
        ...(row.reason ? { subtitle: row.reason } : {}),
        origin: "system",
        measures,
        open: target.entity("dream", row.id),
        commands: reviewReady
          ? ["continuity.dream.apply", "continuity.dream.reject"]
          : row.state === "failed"
            ? ["continuity.dream.retry"]
            : ["continuity.dream.cancel"],
        sortAt: row.updatedAt,
      };
    },
  });

  const jobsSlice = defineSlice<DistillJobRow>({
    id: "continuity.jobs",
    source: jobsSource,
    title: "Distillation Jobs",
    more: target.screen("continuity.overview", { tab: "jobs" }),
    select: (row) =>
      row.state === "scheduled" ||
      row.state === "leased" ||
      row.state === "reading" ||
      row.state === "verifying" ||
      row.state === "failed" ||
      row.state === "limited",
    project(row): Item {
      const measures: Measure[] = [{ kind: "phase", name: row.state }];
      if (row.state === "scheduled") {
        measures.push({ kind: "time", at: row.dueAt, meaning: "fire", label: "due" });
      }
      return {
        id: `continuity.job/${row.id}`,
        subject: { kind: "distill-job", id: row.id },
        severity: row.state === "failed" ? "act" : row.state === "limited" ? "notice" : "info",
        short: `${row.state}: ${row.sourceLabel}`,
        title: `Distill ${row.sourceLabel} (${row.state})`,
        ...(row.reason ? { subtitle: row.reason } : {}),
        origin: "system",
        measures,
        open: target.screen("continuity.overview", { tab: "jobs", job: row.id }),
        commands: ["continuity.distill.run"],
        ...(row.state === "scheduled" ? { nextChangeAt: row.dueAt } : {}),
        sortAt: row.updatedAt,
      };
    },
  });

  const uiModule = defineUiModule({
    id: "continuity",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "continuity.overview",
        title: "Continuity",
        params: z.object({
          scope: z.string().optional(),
          tab: z.enum(["overview", "jobs", "changes"]).optional(),
          job: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["continuity.dream.run", "continuity.workstream.create"],
        description: "Living Blackboard overview of workstreams, signals, dream runs, and background distillation jobs.",
      },
      {
        id: "continuity.workstream",
        title: "Workstream",
        owns: "workstream",
        params: z.object({
          id: z.string().min(1),
          scope: z.string().optional(),
          signal: z.string().optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: ["continuity.workstream.update", "continuity.signal.snooze", "continuity.signal.close"],
        description: "Workstream understanding, decisions, open loops, evidence links, and contributing sessions.",
      },
      {
        id: "continuity.triggers",
        title: "Return Triggers",
        params: z.object({
          id: z.string().optional(),
          stream: z.string().optional(),
          scope: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: [
          "continuity.trigger.arm",
          "continuity.trigger.confirm",
          "continuity.trigger.cancel",
          "continuity.trigger.resolve",
        ],
        description: "Conditional return triggers with 3-valued condition atoms and confirmation controls.",
      },
      {
        id: "continuity.dream",
        title: "Dream Diff Review",
        owns: "dream",
        params: z.object({
          id: z.string().optional(),
          rev: z.union([z.number().int().positive(), z.string()]).optional(),
          scope: z.string().optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: [
          "continuity.dream.apply",
          "continuity.dream.reject",
          "continuity.dream.run",
          "continuity.dream.retry",
          "continuity.dream.cancel",
        ],
        description: "Nightly memory consolidation diff review pinned strictly to (run, rev, digest).",
      },
    ],
  });

  return {
    sources: {
      streams: streamsSource,
      signals: signalsSource,
      triggers: triggersSource,
      dream: dreamSource,
      jobs: jobsSource,
    },
    slices: [streamsSlice, signalsSlice, triggersSlice, dreamSlice, jobsSlice],
    uiModule,
  };
}
