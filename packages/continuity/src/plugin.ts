/**
 * Standalone `@niwa-labs/niwa-continuity` Niwa plugin wiring all 40 `continuity.*` actions,
 * SQLite migrations, zero-attach reconciliation, dual-clock idle distillation,
 * Living Blackboard workstreams, 3-valued conditional return triggers, 4 MVP detectors,
 * and 3-stage sleep consolidation (`Light -> REM -> Deep`) with atomic memory apply.
 *
 * Works 100% standalone without any assistant plugin installed.
 */

import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, lte } from "drizzle-orm";
import { action, stableJson } from "@niwa-labs/niwa/core";
import type { ActionContext, Caller, Principal, StoredRecord, SyncResult } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin, PluginApi, ServiceContext } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";
import { sleepKey, timerSleepRequest } from "@niwa-labs/niwa/timer/records";
import { SwarmRollup } from "@niwa-labs/niwa-swarm/records";
import type { HostSourcePortOptions } from "./sources.ts";
import { createContinuitySurfaces } from "./surface.ts";

import {
  assertRequestBodyLimit,
  canonicalSha256,
  decodeSignedCursor,
  encodeSignedCursor,
  fault,
} from "./contracts.ts";
import type {
  Condition,
  Config,
  DistillPath,
  Job,
  JobState,
  ObserverEffort,
  Page,
  Run,
  Source,
} from "./contracts.ts";
import {
  applyTriggerTransitionToSignals,
  closeSignal,
  getSignal,
  listSignals,
  processDueSnoozes,
  runDetectorsForScope,
  snoozeSignal,
} from "./detectors.ts";
import type { ObservedCommitment } from "./detectors.ts";
import {
  DEFAULT_HOST_CONFIG,
  HOST_SCOPE,
  configureDistill,
  createNiwaObserverExtractor,
  defaultDeterministicExtractor,
  getCapsuleFull,
  getEffectiveConfig,
  getVerifiedEvidenceCite,
  nextDistillWakeupAt,
  processDueDistillJobs,
  recoverStaleJobs,
  scheduleDistillForSource,
  toCapsuleShort,
  toJobView,
} from "./distill.ts";
import type { DistillExtractor, ExtractedPointDraft } from "./distill.ts";
import {
  applyDreamOps,
  cancelDreamRun,
  createHostMemoryPort,
  getDreamDecision,
  getDreamDiff,
  getMemoryBinding,
  handleMemoryNoteErased,
  listDreamRuns,
  reconcilePendingDecision,
  rejectDreamOps,
  retryDreamRun,
  setMemoryBinding,
  startDreamRun,
  toRunView,
} from "./dream.ts";
import type { DreamMemoryPort, DreamVerifier, MemoryBindingConfig } from "./dream.ts";
import { flushOutbox, makeId } from "./journal.ts";
import type { ContinuityTx } from "./journal.ts";
import { CONTINUITY_MIGRATIONS } from "./migrations.ts";
import {
  CONTINUITY_TYPES,
  continuityCapsuleGet,
  continuityCapsuleList,
  continuityChangesList,
  continuityDistillClassify,
  continuityDistillConfig,
  continuityDistillConfigure,
  continuityDistillList,
  continuityDistillRun,
  continuityDistillStatus,
  continuityDreamApply,
  continuityDreamCancel,
  continuityDreamDecision,
  continuityDreamDiff,
  continuityDreamList,
  continuityDreamReject,
  continuityDreamRetry,
  continuityDreamRun,
  continuityDreamStatus,
  continuityEvidenceGet,
  continuityOverview,
  continuitySignalClose,
  continuitySignalGet,
  continuitySignalList,
  continuitySignalSnooze,
  continuityTriggerArm,
  continuityTriggerCancel,
  continuityTriggerConfirm,
  continuityTriggerCreate,
  continuityTriggerGet,
  continuityTriggerList,
  continuityTriggerResolve,
  continuityWorkstreamCreate,
  continuityWorkstreamGet,
  continuityWorkstreamLink,
  continuityWorkstreamLinks,
  continuityWorkstreamList,
  continuityWorkstreamPoints,
  continuityWorkstreamSessions,
  continuityWorkstreamUnlink,
  continuityWorkstreamUpdate,
} from "./records.ts";
import {
  armTrigger,
  autoRegisterTriggerFromPoint,
  cancelTrigger,
  canonicalFactKey,
  confirmTrigger,
  createTrigger,
  evaluateTriggersForKeys,
  getTrigger,
  listTriggers,
  resolveTrigger,
  sweepTriggersInScope,
} from "./returns.ts";
import type { CommitmentLookup, CommitmentStatusValue } from "./returns.ts";
import {
  continuityCapsulesTable,
  continuityConfigTable,
  continuityDistillJobsTable,
  continuityDreamRunsTable,
  continuityEvidenceLinksTable,
  continuityMemoryBindingsTable,
  continuityPointsTable,
  continuityRequestsTable,
  continuityReturnTriggersTable,
  continuitySignalRefsTable,
  continuitySourceDetailsTable,
  continuitySourcesTable,
  continuityWorkstreamLinksTable,
  continuityWorkstreamsTable,
} from "./schema.ts";
import {
  createHostSourcePort,
  defaultScopeResolver,
  loadSelfSessions,
  reconcileSources,
  resolveSourceAcrossScopes,
  revokeSourceAccess,
  toSourceView,
  upsertSourceMetadata,
} from "./sources.ts";
import type { ObservedSessionMetadata, ScopeResolver, SourcePort } from "./sources.ts";
import {
  buildOverviewBoard,
  createWorkstream,
  currentContinuitySeq,
  getWorkstreamDetail,
  linkPointToWorkstream,
  listChanges,
  listWorkstreamLinks,
  listWorkstreamPoints,
  listWorkstreamSessions,
  listWorkstreams,
  projectCapsuleIntoWorkstreams,
  unlinkPointFromWorkstream,
  updateWorkstream,
  upsertSwarmMissionAnchor,
} from "./workstreams.ts";

export interface DreamScheduleConfig {
  /** Local wall-clock hour (0–23), e.g. 3 for 03:30. */
  readonly hour: number;
  /** Local wall-clock minute (0–59), e.g. 30 for 03:30. */
  readonly minute: number;
  /** Optional IANA time zone (defaults to host local time zone). */
  readonly timeZone?: string;
}

/** Format `YYYY-MM-DD` and current local hour/minute in `timeZone`. */
export function localWallClock(atMs: number, timeZone?: string): {
  readonly localDate: string;
  readonly hour: number;
  readonly minute: number;
} {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    ...(timeZone ? { timeZone } : {}),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(new Date(atMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const hourNum = Number(get("hour")) % 24;
  return {
    localDate: `${get("year")}-${get("month")}-${get("day")}`,
    hour: hourNum,
    minute: Number(get("minute")),
  };
}

/** Compute the next UTC epoch ms >= `nowMs + 1000` when local wall clock reaches `hour:minute`. */
export function nextDreamWallClockMs(nowMs: number, schedule: DreamScheduleConfig): number {
  const targetH = Math.max(0, Math.min(23, Math.floor(schedule.hour)));
  const targetM = Math.max(0, Math.min(59, Math.floor(schedule.minute)));
  const cur = localWallClock(nowMs, schedule.timeZone);
  const curMins = cur.hour * 60 + cur.minute;
  const targetMins = targetH * 60 + targetM;
  const deltaMins = targetMins > curMins ? targetMins - curMins : 24 * 60 - curMins + targetMins;
  let candidate = Math.floor(nowMs / 60_000) * 60_000 + deltaMins * 60_000;
  // Adjust up to +/- 120 min for DST transitions so local wall clock matches exactly.
  for (let i = 0; i < 6; i++) {
    const check = localWallClock(candidate, schedule.timeZone);
    const diff = targetMins - (check.hour * 60 + check.minute);
    if (diff === 0) break;
    const wrapped = diff > 720 ? diff - 1440 : diff < -720 ? diff + 1440 : diff;
    candidate += wrapped * 60_000;
  }
  if (candidate <= nowMs) candidate += 24 * 60 * 60_000;
  return candidate;
}

export interface ContinuityOptions {
  /** Default single scope when caller omits `scope` (only used if unambiguous). */
  readonly defaultScope?: string;
  /** Authorized scopes for a caller (defaults to all known scopes for owner). */
  readonly allowedScopes?: readonly string[] | ((caller: Caller) => readonly string[]);
  /** Initial explicit scope -> (memoryId, project) bindings for sleep consolidation (use `@host` for default across all scopes). */
  readonly memoryBindings?: readonly MemoryBindingConfig[];
  /** Optional nightly sleep schedule (e.g. `{ hour: 3, minute: 30, timeZone: "Europe/Moscow" }`). */
  readonly dreamSchedule?: DreamScheduleConfig;
  /** Optional base `@host` config overrides (still defaults to `enabled: false, warmHuman: false, warmAi: false`). */
  readonly defaultConfig?: Partial<Config>;
  /** Scope/ACL resolver for observed sessions. */
  readonly scopeResolver?: ScopeResolver;
  /** Optional custom source port (defaults to public Niwa `sessions` + `history` actions). */
  readonly sourcePort?: SourcePort;
  /** Optional custom memory port (defaults to public Niwa `memory.*` actions). */
  readonly memoryPort?: DreamMemoryPort;
  /** Optional custom distillation extractor (defaults to Niwa observer when `observerHarness` is set, else deterministic extractor). */
  readonly extractor?: DistillExtractor;
  /** Optional Niwa harness id enabling the ephemeral LLM observer extractor (e.g. `ncode-flash`). */
  readonly observerHarness?: string;
  /** Optional model override for the Niwa observer extractor. */
  readonly observerModel?: string;
  /** Optional reasoning effort for observer turns (defaults to `defaultConfig.observerEffort`). */
  readonly observerEffort?: ObserverEffort;
  /** Optional working directory for ephemeral observer sessions. */
  readonly observerCwd?: string;
  /** Optional turn timeout in ms for ephemeral observer sessions. */
  readonly observerTimeoutMs?: number;
  /** Optional custom clean-context dream verifier (defaults to deterministic verifier). */
  readonly verifier?: DreamVerifier;
  /** Require an explicit model verifier in Deep (if true and no custom verifier, stages nothing). */
  readonly requireModelVerifier?: boolean;
  /** Per-scope policy controlling whether a model extractor is allowed (false => `limited` capsule). */
  readonly scopeModelAllowed?: (scope: string) => boolean;
  /** Override owner principal authorization check (defaults to signed `client` owner principal). */
  readonly authorizeOwner?: (caller: Caller) => boolean;
  /** Periodic reconciliation interval in ms (default 5 min; 0 disables background poll loop). */
  readonly reconcileIntervalMs?: number;
  /** Secret used to sign portable pagination cursors. */
  readonly cursorSecret?: string;
  /** Optional commitment provider for promise detector and commitment trigger atoms. */
  readonly commitmentsProvider?: () => readonly ObservedCommitment[];
  /** Optional controller hook populated when the plugin starts, useful for tests and local tooling. */
  readonly onReady?: (controller: ContinuityController) => void;
}

export interface ContinuityController {
  /** Run one bounded metadata reconciliation pass. */
  reconcile(opts?: { readonly isInitialScan?: boolean }): Promise<{ scanned: number; updatedSourceIds: string[] }>;
  /** Upsert one observed source metadata record and schedule distillation if enabled. */
  ingestSource(meta: ObservedSessionMetadata, opts?: { readonly isInitialScan?: boolean }): { sourceId: string; scope: string; skipped: boolean };
  /** Revoke access for a source immediately, purging derived points/FTS and blocking pending ops. */
  revokeSource(scope: string, sourceId: string): void;
  /** Run all due distillation jobs, trigger sweeps, due snoozes, and detectors at current host clock. */
  tick(): Promise<{ processedJobs: number; capsuleIds: string[]; warmAttempted: number; warmSucceeded: number }>;
  /** Configure or update an explicit scope -> memory binding. */
  bindMemory(binding: MemoryBindingConfig): { rev: number; changed: boolean };
  /** Run a scheduled dream with DST-safe `scheduleKey = scope + localDate`. */
  runScheduledDream(scope: string, localDate: string, limit?: number): Promise<Run>;
  /** Recover any interrupted `applying` dream decision idempotently. */
  reconcileDecision(decisionId: string, ownerPrincipal?: Principal): Promise<unknown>;
  /** Flush any pending outbox records. */
  flushOutbox(): Promise<number>;
  /** Direct access to underlying plugin DB for inspection in tests. */
  readonly db: PluginApi["db"];
}

export function continuityPlugin(options: ContinuityOptions = {}): Plugin {
  const defaultConfig: Config = {
    ...DEFAULT_HOST_CONFIG,
    ...(options.observerEffort === undefined ? {} : { observerEffort: options.observerEffort }),
    ...options.defaultConfig,
  };
  const cursorSecret = options.cursorSecret ?? randomBytes(32).toString("hex");
  const scopeResolver = options.scopeResolver ?? defaultScopeResolver(options.defaultScope ?? "default");
  const reconcileIntervalMs = options.reconcileIntervalMs ?? 5 * 60_000;

  return plugin(
    "continuity",
    (api) => {
      api.db.migrate(CONTINUITY_MIGRATIONS);
      api.declare(...CONTINUITY_TYPES);

      const selfSessions = new Set<string>();
      let clock: () => number = () => {
        throw fault("UNAVAILABLE", "Continuity clock is unavailable before the host service starts");
      };
      const hostSourcePortOptions: HostSourcePortOptions & { readonly now: () => number } = {
        selfSessions,
        now: () => clock(),
      };
      const sourcePort = options.sourcePort ?? createHostSourcePort(api, hostSourcePortOptions);
      const memoryPort = options.memoryPort ?? createHostMemoryPort(api);
      const extractor =
        options.extractor ??
        (options.observerHarness
          ? createNiwaObserverExtractor(api, {
              harness: options.observerHarness,
              model: options.observerModel,
              effort: options.observerEffort ?? defaultConfig.observerEffort,
              cwd: options.observerCwd,
              timeoutMs: options.observerTimeoutMs,
              selfSessions,
              now: () => clock(),
            })
          : defaultDeterministicExtractor);

      let startupAt = 0;
      let stopped = false;
      let cancelWakeup: (() => void) | null = null;
      let cancelReconcile: (() => void) | null = null;
      let cancelDream: (() => void) | null = null;
      let cancelEventSync: (() => void) | null = null;
      let serviceCtx: ServiceContext | null = null;
      const observedCommitments = new Map<string, ObservedCommitment>();

      const allCommitments = (): readonly ObservedCommitment[] => {
        const provided = options.commitmentsProvider ? options.commitmentsProvider() : [];
        if (observedCommitments.size === 0) return provided;
        const merged = new Map<string, ObservedCommitment>();
        for (const c of observedCommitments.values()) merged.set(c.id, c);
        for (const c of provided) merged.set(c.id, c);
        return [...merged.values()];
      };

      const commitmentLookup: CommitmentLookup = {
        getStatus(scope, ref) {
          const found = allCommitments().find((c) => c.scope === scope && c.id === ref);
          return found?.status;
        },
      };

      const isOwnerCaller = (caller: Caller): boolean => {
        if (options.authorizeOwner !== undefined) return options.authorizeOwner(caller);
        return caller.kind === "client" && caller.principal?.kind === "owner";
      };

      const requireOwner = (caller: Caller): { readonly principal: string; readonly ownerPrincipal?: Principal } => {
        if (!isOwnerCaller(caller)) {
          throw fault("FORBIDDEN", "This Continuity action is restricted to the owner", { retryable: false });
        }
        if (caller.kind === "client" && caller.principal !== undefined) {
          return {
            principal: caller.principal.kind === "owner" ? "owner" : stableJson(caller.principal),
            ownerPrincipal: caller.principal,
          };
        }
        return { principal: "owner", ownerPrincipal: { kind: "owner" } as Principal };
      };

      const principalOf = (caller: Caller): string => {
        if (caller.kind === "client" && caller.principal !== undefined) {
          return caller.principal.kind === "owner" ? "owner" : stableJson(caller.principal);
        }
        if (caller.kind === "host") return "host";
        if (caller.kind === "handler") return `handler:${String(caller.handler)}`;
        return "anonymous";
      };

      /** Collect all scopes known to Continuity in DB + configured options. */
      const knownScopes = (): string[] => {
        const set = new Set<string>();
        if (options.defaultScope) set.add(options.defaultScope);
        for (const b of options.memoryBindings ?? []) set.add(b.scope);
        if (api.db.open) {
          for (const r of api.db.client.select({ scope: continuitySourcesTable.scope }).from(continuitySourcesTable).all()) {
            set.add(r.scope);
          }
          for (const r of api.db.client.select({ scope: continuityWorkstreamsTable.scope }).from(continuityWorkstreamsTable).all()) {
            set.add(r.scope);
          }
          for (const r of api.db.client.select({ scope: continuityMemoryBindingsTable.scope }).from(continuityMemoryBindingsTable).all()) {
            set.add(r.scope);
          }
          for (const r of api.db.client.select({ scope: continuityConfigTable.scope }).from(continuityConfigTable).all()) {
            if (r.scope !== HOST_SCOPE) set.add(r.scope);
          }
        }
        return [...set].sort();
      };

      const scopesForCaller = (caller: Caller): string[] => {
        if (typeof options.allowedScopes === "function") {
          return [...new Set(options.allowedScopes(caller))].sort();
        }
        if (options.allowedScopes !== undefined) {
          if (isOwnerCaller(caller)) {
            return [...new Set([...options.allowedScopes, ...knownScopes()])].sort();
          }
          return [...new Set(options.allowedScopes)].sort();
        }
        if (isOwnerCaller(caller) || caller.kind === "host") {
          return knownScopes();
        }
        // Fail-closed: non-owner with no explicit scope grant sees nothing.
        return [];
      };

      const resolveReadScopes = (caller: Caller, requestedScope?: string): string[] => {
        const allowed = scopesForCaller(caller);
        if (requestedScope === undefined) return allowed;
        if (!allowed.includes(requestedScope)) {
          // Do not leak scope existence to unauthorized callers.
          throw fault("FORBIDDEN", "Caller is not authorized to read the requested scope", { retryable: false });
        }
        return [requestedScope];
      };

      /** Resolve single target scope for object-less commands (Section 9: ambiguous -> SCOPE). */
      const resolveCommandScope = (caller: Caller, requestedScope?: string, allowHost = false): string => {
        if (requestedScope === HOST_SCOPE) {
          if (!allowHost) throw fault("SCOPE", "@host is only valid for installation config actions");
          return HOST_SCOPE;
        }
        const allowed = scopesForCaller(caller);
        if (requestedScope !== undefined) {
          if (!isOwnerCaller(caller) && !allowed.includes(requestedScope)) {
            throw fault("FORBIDDEN", "Caller is not authorized for the requested scope");
          }
          return requestedScope;
        }
        if (allowHost && allowed.length !== 1) return HOST_SCOPE;
        if (allowed.length === 1) return allowed[0]!;
        if (options.defaultScope && allowed.length === 0) return options.defaultScope;
        throw fault("SCOPE", "Scope is required when multiple or zero scopes are active", { retryable: false });
      };

      /** Idempotent command wrapper backed by `continuity_requests`. */
      const runIdempotentTx = <O>(
        ctx: ActionContext,
        params: {
          readonly scope: string;
          readonly principal: string;
          readonly actionName: string;
          readonly key: string;
          readonly bodyForHash: unknown;
        },
        fn: (tx: ContinuityTx) => O & SyncResult<O>,
      ): O => {
        const bodyHash = canonicalSha256(params.bodyForHash);
        return ctx.db.transaction<O>((tx) => {
          const prior = tx
            .select()
            .from(continuityRequestsTable)
            .where(
              and(
                eq(continuityRequestsTable.scope, params.scope),
                eq(continuityRequestsTable.principal, params.principal),
                eq(continuityRequestsTable.action, params.actionName),
                eq(continuityRequestsTable.idem, params.key),
              ),
            )
            .get();
          if (prior !== undefined) {
            if (prior.bodyHash !== bodyHash) {
              throw fault("IDEMPOTENCY", `Idempotency key ${params.key} was reused with a different payload`);
            }
            if (prior.resultJson !== null) {
              return JSON.parse(prior.resultJson) as O & SyncResult<O>;
            }
          }

          const result = fn(tx);

          tx.insert(continuityRequestsTable)
            .values({
              id: makeId("req"),
              scope: params.scope,
              principal: params.principal,
              action: params.actionName,
              idem: params.key,
              bodyHash,
              state: "done",
              resultJson: JSON.stringify(result),
              createdAt: clock(),
            })
            .onConflictDoUpdate({
              target: [
                continuityRequestsTable.scope,
                continuityRequestsTable.principal,
                continuityRequestsTable.action,
                continuityRequestsTable.idem,
              ],
              set: { state: "done", resultJson: JSON.stringify(result) },
            })
            .run();

          return result;
        });
      };

      /** Capsule creation pipeline hook: workstreams -> auto triggers -> keyed trigger eval -> 4 detectors. */
      const onCapsuleCreated = (
        tx: ContinuityTx,
        capsuleId: string,
        scope: string,
        pointIds: readonly string[],
        pointDrafts: readonly ExtractedPointDraft[],
        now: number,
        meta?: {
          readonly streamTitle?: string;
          readonly streamGoal?: string;
          readonly headline?: string;
          readonly path?: DistillPath;
        },
      ) => {
        const cap = tx
          .select({ sourceId: continuityCapsulesTable.sourceId })
          .from(continuityCapsulesTable)
          .where(eq(continuityCapsulesTable.id, capsuleId))
          .get();
        if (cap === undefined) return;

        // Non-human-touched AI workflow/agent capsules may attach to an existing human stream but
        // never create a standalone top-level workstream, regardless of the capsule extraction path.
        const capSource = tx
          .select({ kind: continuitySourcesTable.kind, humanTouched: continuitySourcesTable.humanTouched })
          .from(continuitySourcesTable)
          .where(eq(continuitySourcesTable.id, cap.sourceId))
          .get();
        const aiNonHuman =
          (capSource?.kind === "workflow" || capSource?.kind === "agent") && (capSource.humanTouched ?? 0) === 0;
        const { pointToStream } = projectCapsuleIntoWorkstreams(tx, {
          scope,
          capsuleId,
          sourceId: cap.sourceId,
          pointIds,
          pointDrafts,
          now,
          streamTitle: meta?.streamTitle,
          streamGoal: meta?.streamGoal,
          capsulePath: aiNonHuman ? "receipt" : meta?.path,
        });

        // Auto-register any extracted condition points as triggers (owner unambiguous -> armed, else candidate).
        const lookupKeys = new Set<string>();
        for (let i = 0; i < pointIds.length; i++) {
          const ptId = pointIds[i]!;
          const draft = pointDrafts[i]!;
          const streamId = pointToStream.get(ptId);

          if (draft.fact !== null) {
            lookupKeys.add(`fact:${canonicalFactKey(draft.fact.subject, draft.fact.key, draft.fact.context)}`);
          }
          if (draft.artifactRef) {
            lookupKeys.add(`artifact:${draft.artifactRef}`);
          }

          if (draft.conditionHint && streamId) {
            const h = draft.conditionHint;
            let condition: Condition;
            if (h.artifactRef && h.artifactState) {
              condition = { all: [{ kind: "artifact", ref: h.artifactRef, state: h.artifactState }] };
            } else if (h.subject && h.key && h.context && h.value !== undefined) {
              condition = {
                all: [{ kind: "fact", subject: h.subject, key: h.key, context: h.context, value: h.value, proof: "verified" }],
              };
            } else {
              condition = {
                all: [{ kind: "semantic", query: h.intent.slice(0, 240), criterion: h.intent.slice(0, 1000) }],
              };
            }
            const evIds = tx
              .select({ evidenceId: continuityEvidenceLinksTable.evidenceId })
              .from(continuityEvidenceLinksTable)
              .where(eq(continuityEvidenceLinksTable.targetId, ptId))
              .all()
              .map((r) => r.evidenceId);
            const trEvent = autoRegisterTriggerFromPoint(tx, api.db, {
              scope,
              streamId,
              pointId: ptId,
              intent: h.intent,
              condition,
              refs: evIds,
              ownerVoiced: h.ownerVoiced,
              ambiguous: h.ambiguous === true,
              now,
              commitments: commitmentLookup,
            });
            if (trEvent) applyTriggerTransitionToSignals(tx, trEvent, now);
          }
        }

        // Re-evaluate indexed triggers for newly observed facts/artifacts in this scope.
        if (lookupKeys.size > 0) {
          const events = evaluateTriggersForKeys(tx, scope, [...lookupKeys], now, commitmentLookup);
          for (const ev of events) applyTriggerTransitionToSignals(tx, ev, now);
        }

        // Run contradiction / promise / unverified detectors in this scope.
        runDetectorsForScope(tx, {
          scope,
          now,
          commitments: allCommitments(),
          commitmentLookup,
        });
      };

      /** Arm single nearest wakeup for distill jobs, snoozed signals, and trigger deadlines. */
      const scheduleNextWakeup = () => {
        if (stopped || !api.db.open || serviceCtx === null) return;
        if (cancelWakeup !== null) {
          cancelWakeup();
          cancelWakeup = null;
        }
        const candidates: number[] = [];
        const nextJob = nextDistillWakeupAt(api.db);
        if (nextJob !== null) candidates.push(nextJob);

        const nextSnooze = api.db.client
          .select({ until: continuitySignalRefsTable.snoozeUntil })
          .from(continuitySignalRefsTable)
          .where(eq(continuitySignalRefsTable.state, "snoozed"))
          .orderBy(asc(continuitySignalRefsTable.snoozeUntil))
          .limit(1)
          .get()?.until;
        if (nextSnooze !== null && nextSnooze !== undefined) candidates.push(nextSnooze);

        const nextExpiry = api.db.client
          .select({ expiresAt: continuityReturnTriggersTable.expiresAt })
          .from(continuityReturnTriggersTable)
          .where(inArray(continuityReturnTriggersTable.state, ["candidate", "armed", "matched", "fired"]))
          .orderBy(asc(continuityReturnTriggersTable.expiresAt))
          .limit(1)
          .get()?.expiresAt;
        if (nextExpiry !== null && nextExpiry !== undefined) candidates.push(nextExpiry);

        if (candidates.length === 0) return;
        const earliest = Math.min(...candidates);

        cancelWakeup = serviceCtx.schedule(earliest, async () => {
          cancelWakeup = null;
          if (stopped || !api.db.open) return;
          await runTick();
        });

        // Also register durable timer wakeup via `timer.sleep.request` when timer plugin is installed.
        if (api.actionMeta("timer.sleep.request") !== undefined && earliest > clock()) {
          void api
            .call(timerSleepRequest, {
              key: sleepKey(`continuity:wake:${earliest}`),
              at: earliest,
            })
            .catch(() => {
              // Timer plugin optional; local host schedule still handles wakeup.
            });
        }
      };

      let activeTick: Promise<{ processedJobs: number; capsuleIds: string[]; warmAttempted: number; warmSucceeded: number }> | null = null;

      const runTickInner = async () => {
        const now = clock();
        const res = await processDueDistillJobs({
          db: api.db,
          port: sourcePort,
          extractor,
          now,
          defaultConfig,
          scopeModelAllowed: options.scopeModelAllowed,
          callbacks: { onCapsuleCreated },
        });

        // Sweep triggers (time atoms, expiry, retractions), due snoozes, and detectors across scopes.
        if (api.db.open) {
          const scopes = knownScopes();
          api.db.transaction((tx) => {
            processDueSnoozes(tx, now, commitmentLookup);
            for (const scope of scopes) {
              const events = sweepTriggersInScope(tx, scope, now, commitmentLookup);
              for (const ev of events) applyTriggerTransitionToSignals(tx, ev, now);
              runDetectorsForScope(tx, {
                scope,
                now,
                commitments: allCommitments(),
                commitmentLookup,
              });
            }
          });
        }

        scheduleNextWakeup();
        return {
          processedJobs: res.processed,
          capsuleIds: res.capsuleIds,
          warmAttempted: res.warmAttempted,
          warmSucceeded: res.warmSucceeded,
        };
      };

      const runTick = async () => {
        if (activeTick !== null) {
          await activeTick;
        }
        const promise = runTickInner();
        activeTick = promise;
        try {
          return await promise;
        } finally {
          if (activeTick === promise) activeTick = null;
        }
      };

      const controller: ContinuityController = {
        async reconcile(opts) {
          const res = await reconcileSources({
            db: api.db,
            port: sourcePort,
            scopeResolver,
            now: clock(),
            startupAt,
            isInitialScan: opts?.isInitialScan,
          });
          if (res.updatedSourceIds.length > 0 && api.db.open) {
            api.db.transaction((tx) => {
              for (const sourceId of res.updatedSourceIds) {
                scheduleDistillForSource(tx, api.db, {
                  sourceId,
                  cause: "idle",
                  now: clock(),
                  defaultConfig,
                });
              }
            });
          }
          scheduleNextWakeup();
          return { scanned: res.scanned, updatedSourceIds: res.updatedSourceIds };
        },
        ingestSource(meta, opts) {
          const now = clock();
          const res = api.db.transaction((tx) => {
            const upserted = upsertSourceMetadata(tx, meta, {
              scopeResolver,
              now,
              startupAt,
              isInitialScan: opts?.isInitialScan,
            });
            if (!upserted.skipped && (upserted.generationBumped || upserted.rotatedIncarnation)) {
              scheduleDistillForSource(tx, api.db, {
                sourceId: upserted.sourceId,
                cause: meta.terminal ? "terminal" : "idle",
                now,
                defaultConfig,
              });
            }
            if (upserted.rotatedIncarnation) {
              const events = sweepTriggersInScope(tx, upserted.scope, now, commitmentLookup);
              for (const ev of events) applyTriggerTransitionToSignals(tx, ev, now);
            }
            return upserted;
          });
          scheduleNextWakeup();
          return { sourceId: res.sourceId, scope: res.scope, skipped: res.skipped };
        },
        revokeSource(scope, sourceId) {
          const now = clock();
          api.db.transaction((tx) => {
            revokeSourceAccess(tx, scope, sourceId, now);
            const events = sweepTriggersInScope(tx, scope, now, commitmentLookup);
            for (const ev of events) applyTriggerTransitionToSignals(tx, ev, now);
            runDetectorsForScope(tx, {
              scope,
              now,
              commitments: allCommitments(),
              commitmentLookup,
            });
          });
          scheduleNextWakeup();
        },
        tick: runTick,
        bindMemory(binding) {
          return api.db.transaction((tx) =>
            setMemoryBinding(tx, {
              scope: binding.scope,
              memoryId: binding.memoryId,
              project: binding.project ?? null,
              grantRef: binding.grantRef,
              now: clock(),
            }),
          );
        },
        runScheduledDream(scope, localDate, limit = 200) {
          return startDreamRun({
            db: api.db,
            sourcePort,
            memoryPort,
            verifier: options.verifier,
            requireModelVerifier: options.requireModelVerifier,
            now: clock(),
            scope,
            limit,
            scheduleKey: `${scope}:${localDate}`,
          });
        },
        reconcileDecision(decisionId, ownerPrincipal) {
          return reconcilePendingDecision(
            {
              db: api.db,
              sourcePort,
              memoryPort,
              verifier: options.verifier,
              now: clock(),
              ownerPrincipal,
              onApplied(tx, scope, now) {
                const events = sweepTriggersInScope(tx, scope, now, commitmentLookup);
                for (const ev of events) applyTriggerTransitionToSignals(tx, ev, now);
              },
            },
            decisionId,
          );
        },
        flushOutbox() {
          return flushOutbox(api.db, api.emit.bind(api), clock());
        },
        get db() {
          return api.db;
        },
      };

      const LIFECYCLE_RECORD_TYPES = new Set([
        "session.turn-ended",
        "session.ended",
        "session.detached",
        "session.compacted",
        "session.subagent",
        "session.turn.settled",
        "history.session.seen",
        "history.session.paused",
        "history.session.ended",
      ]);
      let eventSyncRunning = false;
      let eventSyncQueued = false;

      /** Coalesce session/history lifecycle records into one bounded reconcile + tick on the host clock. */
      const requestEventSync = () => {
        if (stopped || !api.db.open || serviceCtx === null) return;
        if (cancelEventSync !== null) return;
        if (eventSyncRunning) {
          eventSyncQueued = true;
          return;
        }
        cancelEventSync = serviceCtx.schedule(clock(), async () => {
          cancelEventSync = null;
          if (stopped || !api.db.open) return;
          eventSyncRunning = true;
          try {
            await controller.reconcile();
            if (!stopped && api.db.open) await runTick();
          } catch {
            // Lifecycle sync is best-effort; the periodic reconcile will retry.
          } finally {
            eventSyncRunning = false;
            if (eventSyncQueued) {
              eventSyncQueued = false;
              requestEventSync();
            }
          }
        });
      };

      // React to journal commits without forcing hard dependencies on optional sibling plugins!
      const handleCommittedRecords = (records: readonly StoredRecord[]) => {
        if (stopped || !api.db.open) return;
        const now = clock();
        let lifecycleChanged = false;
        for (const rec of records) {
          if (LIFECYCLE_RECORD_TYPES.has(rec.type)) {
            lifecycleChanged = true;
          } else if (rec.type === "memory.note.erased") {
            const data = rec.data as { memory?: string; note?: string };
            if (data.memory && data.note) {
              api.db.transaction((tx) => {
                handleMemoryNoteErased(tx, { memoryId: data.memory!, noteId: data.note!, now });
              });
            }
          } else if (rec.type === SwarmRollup.name) {
            const parsed = SwarmRollup.schema.safeParse(rec.data);
            if (parsed.success) {
              api.db.transaction((tx) => {
                upsertSwarmMissionAnchor(tx, parsed.data, {
                  now,
                  defaultScope: options.defaultScope ?? "default",
                });
              });
            }
          } else if (rec.type === "timer.slept") {
            const data = rec.data as { key?: string };
            if (typeof data.key === "string" && data.key.startsWith("continuity:wake:")) {
              void runTick();
            }
          } else if (
            rec.type === "commitment.made" ||
            rec.type === "commitment.delivered" ||
            rec.type === "commitment.kept" ||
            rec.type === "commitment.missed" ||
            rec.type === "commitment.cancelled"
          ) {
            const data = rec.data as { id?: string; text?: string; due?: number; project?: string };
            if (data.id) {
              const scope = data.project ?? options.defaultScope ?? "default";
              const prev = observedCommitments.get(data.id);
              const status: CommitmentStatusValue =
                rec.type === "commitment.kept"
                  ? "kept"
                  : rec.type === "commitment.cancelled"
                    ? "cancelled"
                    : rec.type === "commitment.missed"
                      ? "missed"
                      : rec.type === "commitment.delivered"
                        ? "due"
                        : "open";
              observedCommitments.set(data.id, {
                id: data.id,
                scope: prev?.scope ?? scope,
                text: data.text ?? prev?.text ?? data.id,
                dueAt: data.due ?? prev?.dueAt ?? null,
                status,
              });
            }
          }
        }
        if (lifecycleChanged) requestEventSync();
      };

      api.service((ctx) => {
        stopped = false;
        serviceCtx = ctx;
        clock = () => ctx.now();
        startupAt = ctx.now();

        // Reload observer self-session identities persisted before a host restart so they never become sources.
        if (api.db.open) {
          loadSelfSessions(api.db, selfSessions);
        }

        // Install any declaratively configured scope -> memory bindings.
        if (options.memoryBindings && options.memoryBindings.length > 0 && api.db.open) {
          api.db.transaction((tx) => {
            for (const b of options.memoryBindings!) {
              setMemoryBinding(tx, {
                scope: b.scope,
                memoryId: b.memoryId,
                project: b.project ?? null,
                grantRef: b.grantRef,
                now: startupAt,
              });
            }
          });
        }

        // Recover any overdue leases from prior host run.
        if (api.db.open) {
          api.db.transaction((tx) => {
            recoverStaleJobs(tx, startupAt);
          });
        }

        const unsubCommit = api.onCommit(handleCommittedRecords);
        scheduleNextWakeup();

        // Schedule fast initial bounded scan on boot (without 22k LLM fanout), then periodic reconciliation.
        const armReconcile = () => {
          if (stopped || reconcileIntervalMs <= 0 || serviceCtx === null) return;
          cancelReconcile = serviceCtx.schedule(clock() + reconcileIntervalMs, async () => {
            cancelReconcile = null;
            if (stopped || !api.db.open) return;
            try {
              await controller.reconcile();
            } catch {
              // Non-fatal; retry next interval.
            }
            armReconcile();
          });
        };
        if (reconcileIntervalMs > 0 && serviceCtx !== null) {
          cancelReconcile = serviceCtx.schedule(clock() + Math.min(2_500, reconcileIntervalMs), async () => {
            cancelReconcile = null;
            if (stopped || !api.db.open) return;
            try {
              await controller.reconcile({ isInitialScan: true });
            } catch {
              // Non-fatal; periodic reconcile will retry.
            }
            armReconcile();
          });
        }

        // Schedule optional nightly sleep consolidation across active scopes with a memory binding.
        const armNightlyDream = () => {
          if (stopped || !options.dreamSchedule || serviceCtx === null) return;
          const nextAt = nextDreamWallClockMs(clock(), options.dreamSchedule);
          cancelDream = serviceCtx.schedule(nextAt, async () => {
            cancelDream = null;
            if (stopped || !api.db.open || !options.dreamSchedule) return;
            const { localDate } = localWallClock(clock(), options.dreamSchedule.timeZone);
            try {
              const scopes = [
                ...new Set(
                  api.db.client
                    .select({ scope: continuitySourcesTable.scope })
                    .from(continuitySourcesTable)
                    .where(eq(continuitySourcesTable.state, "active"))
                    .all()
                    .map((r) => r.scope),
                ),
              ];
              for (const scope of scopes) {
                if (stopped) break;
                if (getMemoryBinding(api.db, scope) === undefined) continue;
                try {
                  await controller.runScheduledDream(scope, localDate);
                } catch {
                  // Non-fatal per scope (e.g. already running or no new capsules).
                }
              }
            } catch {
              // Non-fatal; retry next night.
            }
            armNightlyDream();
          });
        };
        armNightlyDream();

        options.onReady?.(controller);

        return () => {
          stopped = true;
          unsubCommit();
          if (cancelWakeup !== null) {
            cancelWakeup();
            cancelWakeup = null;
          }
          if (cancelReconcile !== null) {
            cancelReconcile();
            cancelReconcile = null;
          }
          if (cancelDream !== null) {
            cancelDream();
            cancelDream = null;
          }
          if (cancelEventSync !== null) {
            cancelEventSync();
            cancelEventSync = null;
          }
          eventSyncQueued = false;
          // Release active Continuity leases cleanly on shutdown/disable without deleting primary sources!
          if (api.db.open) {
            try {
              api.db.transaction((tx) => {
                tx.update(continuityDistillJobsTable)
                  .set({ state: "scheduled", leaseUntil: null, cause: "recovery", path: "observer", updatedAt: clock() })
                  .where(inArray(continuityDistillJobsTable.state, ["leased", "reading", "verifying"]))
                  .run();
              });
            } catch {
              // Ignore if DB already closed during teardown.
            }
          }
          serviceCtx = null;
        };
      });

      // ===================== ACTION REGISTRATIONS (ALL 40 continuity.*) =====================

      // 1. continuity.overview
      api.action(
        action(continuityOverview, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            const principal = principalOf(ctx.caller);
            return buildOverviewBoard({
              db: api.db,
              scopes,
              principal,
              cursorSecret,
              since: input.since,
              limit: input.limit,
              now: clock(),
              listAttention: (at) =>
                listSignals(api.db, {
                  scopes,
                  principal,
                  cursorSecret,
                  state: "visible",
                  limit: input.limit,
                  pinnedAt: at,
                }),
              listDreams: (at) =>
                listDreamRuns(api.db, {
                  scopes,
                  principal,
                  cursorSecret,
                  reviewOnly: true,
                  limit: input.limit,
                  pinnedAt: at,
                  canCommitMemory: memoryPort.canCommit,
                }),
            });
          },
        }),
      );

      // 2. continuity.changes.list
      api.action(
        action(continuityChangesList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return listChanges(api.db, {
              scopes,
              principal: principalOf(ctx.caller),
              cursorSecret,
              since: input.since,
              stream: input.stream,
              limit: input.limit,
              cursor: input.cursor,
            });
          },
        }),
      );

      // 3. continuity.evidence.get
      api.action(
        action(continuityEvidenceGet, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: async (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return getVerifiedEvidenceCite({
              db: api.db,
              port: sourcePort,
              allowedScopes: scopes,
              requestedScope: input.scope,
              id: input.id,
              now: clock(),
            });
          },
        }),
      );

      // 4. continuity.workstream.list
      api.action(
        action(continuityWorkstreamList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return listWorkstreams(api.db, {
              scopes,
              principal: principalOf(ctx.caller),
              cursorSecret,
              state: input.state,
              q: input.q,
              current: input.current,
              limit: input.limit,
              cursor: input.cursor,
            });
          },
        }),
      );

      // 5. continuity.workstream.get
      api.action(
        action(continuityWorkstreamGet, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return getWorkstreamDetail(api.db, {
              allowedScopes: scopes,
              requestedScope: input.scope,
              principal: principalOf(ctx.caller),
              cursorSecret,
              id: input.id,
            });
          },
        }),
      );

      // 6. continuity.workstream.points
      api.action(
        action(continuityWorkstreamPoints, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return listWorkstreamPoints(api.db, {
              allowedScopes: scopes,
              requestedScope: input.scope,
              principal: principalOf(ctx.caller),
              cursorSecret,
              id: input.id,
              kind: input.kind,
              limit: input.limit,
              cursor: input.cursor,
            });
          },
        }),
      );

      // 7. continuity.workstream.links
      api.action(
        action(continuityWorkstreamLinks, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return listWorkstreamLinks(api.db, {
              allowedScopes: scopes,
              requestedScope: input.scope,
              principal: principalOf(ctx.caller),
              cursorSecret,
              id: input.id,
              limit: input.limit,
              cursor: input.cursor,
            });
          },
        }),
      );

      // 8. continuity.workstream.sessions
      api.action(
        action(continuityWorkstreamSessions, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return listWorkstreamSessions(api.db, {
              allowedScopes: scopes,
              requestedScope: input.scope,
              principal: principalOf(ctx.caller),
              cursorSecret,
              id: input.id,
              limit: input.limit,
              cursor: input.cursor,
            });
          },
        }),
      );

      // 9. continuity.workstream.create
      api.action(
        action(continuityWorkstreamCreate, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scope = resolveCommandScope(ctx.caller, input.scope);
            return runIdempotentTx(
              ctx,
              {
                scope,
                principal,
                actionName: "continuity.workstream.create",
                key: input.key,
                bodyForHash: { scope, title: input.title, goal: input.goal },
              },
              (tx) => createWorkstream(tx, { scope, title: input.title, goal: input.goal, now: clock() }),
            );
          },
        }),
      );

      // 10. continuity.workstream.update
      api.action(
        action(continuityWorkstreamUpdate, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            return runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.workstream.update",
                key: input.key,
                bodyForHash: { id: input.id, rev: input.rev, title: input.title ?? null, goal: input.goal ?? null, state: input.state ?? null },
              },
              (tx) =>
                updateWorkstream(tx, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  id: input.id,
                  rev: input.rev,
                  title: input.title,
                  goal: input.goal,
                  state: input.state,
                  now: clock(),
                }),
            );
          },
        }),
      );

      // 11. continuity.workstream.link
      api.action(
        action(continuityWorkstreamLink, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            return runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.workstream.link",
                key: input.key,
                bodyForHash: { id: input.id, rev: input.rev, point: input.point },
              },
              (tx) =>
                linkPointToWorkstream(tx, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  id: input.id,
                  rev: input.rev,
                  pointId: input.point,
                  now: clock(),
                }),
            );
          },
        }),
      );

      // 12. continuity.workstream.unlink
      api.action(
        action(continuityWorkstreamUnlink, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            return runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.workstream.unlink",
                key: input.key,
                bodyForHash: { id: input.id, rev: input.rev, point: input.point },
              },
              (tx) =>
                unlinkPointFromWorkstream(tx, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  id: input.id,
                  rev: input.rev,
                  pointId: input.point,
                  now: clock(),
                }),
            );
          },
        }),
      );

      // 13. continuity.capsule.list
      api.action(
        action(continuityCapsuleList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            const principal = principalOf(ctx.caller);
            const scopeKey = [...scopes].sort().join(",");
            const filterHash = canonicalSha256({
              source: input.source ?? null,
              stream: input.stream ?? null,
              since: input.since ?? null,
            });
            let at = currentContinuitySeq(api.db, scopes);
            let afterKey: [number, string] | undefined;

            if (input.cursor !== undefined) {
              const decoded = decodeSignedCursor<[number, string]>(
                input.cursor,
                { action: "continuity.capsule.list", principal, scopeKey, filterHash, sort: "at_desc_id_asc" },
                cursorSecret,
              );
              at = decoded.at;
              afterKey = decoded.k;
            }
            if (scopes.length === 0) return { items: [], nextCursor: null, at };

            let streamCapsuleIds: Set<string> | undefined;
            if (input.stream !== undefined) {
              const ptIds = api.db.client
                .select({ ref: continuityWorkstreamLinksTable.ref })
                .from(continuityWorkstreamLinksTable)
                .where(
                  and(
                    eq(continuityWorkstreamLinksTable.streamId, input.stream),
                    eq(continuityWorkstreamLinksTable.kind, "point"),
                    inArray(continuityWorkstreamLinksTable.disposition, ["auto", "manual"]),
                  ),
                )
                .all()
                .map((r) => r.ref);
              const caps =
                ptIds.length === 0
                  ? []
                  : api.db.client
                      .select({ capsuleId: continuityPointsTable.capsuleId })
                      .from(continuityPointsTable)
                      .where(inArray(continuityPointsTable.id, ptIds))
                      .all();
              streamCapsuleIds = new Set(caps.map((c) => c.capsuleId).filter((x): x is string => x !== null));
            }

            let resolvedSourceId: string | undefined;
            if (input.source !== undefined) {
              try {
                resolvedSourceId = resolveSourceAcrossScopes(api.db, scopes, input.source, input.scope).row.id;
              } catch {
                return { items: [], nextCursor: null, at };
              }
            }

            let rows = api.db.client
              .select({ cap: continuityCapsulesTable })
              .from(continuityCapsulesTable)
              .innerJoin(continuitySourcesTable, eq(continuityCapsulesTable.sourceId, continuitySourcesTable.id))
              .where(
                and(
                  inArray(continuitySourcesTable.scope, scopes),
                  lte(continuityCapsulesTable.seq, at),
                  ...(input.since !== undefined ? [gt(continuityCapsulesTable.seq, input.since)] : []),
                  ...(resolvedSourceId !== undefined ? [eq(continuityCapsulesTable.sourceId, resolvedSourceId)] : []),
                ),
              )
              .orderBy(desc(continuityCapsulesTable.createdAt), asc(continuityCapsulesTable.id))
              .all()
              .map((r) => r.cap);

            if (streamCapsuleIds !== undefined) {
              rows = rows.filter((r) => streamCapsuleIds!.has(r.id));
            }
            if (afterKey !== undefined) {
              rows = rows.filter((r) => r.createdAt < afterKey[0] || (r.createdAt === afterKey[0] && r.id > afterKey[1]));
            }
            const hasMore = rows.length > input.limit;
            const pageRows = rows.slice(0, input.limit);
            const last = pageRows.at(-1);

            return {
              items: pageRows.map(toCapsuleShort),
              nextCursor:
                hasMore && last !== undefined
                  ? encodeSignedCursor(
                      {
                        a: "continuity.capsule.list",
                        p: principal,
                        s: scopeKey,
                        f: filterHash,
                        at,
                        o: "at_desc_id_asc",
                        k: [last.createdAt, last.id],
                      },
                      cursorSecret,
                    )
                  : null,
              at,
            };
          },
        }),
      );

      // 14. continuity.capsule.get
      api.action(
        action(continuityCapsuleGet, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return getCapsuleFull(api.db, scopes, input.id, input.scope);
          },
        }),
      );

      // 15. continuity.distill.classify
      api.action(
        action(continuityDistillClassify, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx): Source => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            const found = resolveSourceAcrossScopes(api.db, scopes, input.source, input.scope);
            return toSourceView(found.row, found.detail);
          },
        }),
      );

      // 16. continuity.distill.config
      api.action(
        action(continuityDistillConfig, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scope =
              input.scope === HOST_SCOPE
                ? HOST_SCOPE
                : input.scope !== undefined
                  ? resolveReadScopes(ctx.caller, input.scope)[0]!
                  : HOST_SCOPE;
            const eff = getEffectiveConfig(api.db, scope, defaultConfig);
            return { scope: eff.scope, rev: eff.rev, config: eff.config };
          },
        }),
      );

      // 17. continuity.distill.configure
      api.action(
        action(continuityDistillConfigure, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scope = resolveCommandScope(ctx.caller, input.scope, true);
            const res = runIdempotentTx(
              ctx,
              {
                scope,
                principal,
                actionName: "continuity.distill.configure",
                key: input.key,
                bodyForHash: { scope, rev: input.rev, config: input.config },
              },
              (tx) => configureDistill(tx, api.db, { scope, rev: input.rev, config: input.config, now: clock(), defaultConfig }),
            );
            scheduleNextWakeup();
            return res;
          },
        }),
      );

      // 18. continuity.distill.run
      api.action(
        action(continuityDistillRun, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx): Job => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            const found = resolveSourceAcrossScopes(api.db, scopes, input.source, input.scope);
            const job = runIdempotentTx(
              ctx,
              {
                scope: found.row.scope,
                principal,
                actionName: "continuity.distill.run",
                key: input.key,
                bodyForHash: { source: found.row.id, mode: input.mode },
              },
              (tx) => {
                const scheduled = scheduleDistillForSource(tx, api.db, {
                  sourceId: found.row.id,
                  cause: "manual",
                  mode: input.mode,
                  now: clock(),
                  defaultConfig,
                });
                if (scheduled === null) {
                  throw fault("UNAVAILABLE", `Source ${found.row.id} is not active`);
                }
                return scheduled;
              },
            );
            scheduleNextWakeup();
            return job;
          },
        }),
      );

      // 19. continuity.distill.status
      api.action(
        action(continuityDistillStatus, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx): Job => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            const job = api.db.client
              .select()
              .from(continuityDistillJobsTable)
              .where(eq(continuityDistillJobsTable.id, input.id))
              .get();
            if (job === undefined) throw fault("NOT_FOUND", `Distill job ${input.id} not found`);
            const src = api.db.client
              .select()
              .from(continuitySourcesTable)
              .where(eq(continuitySourcesTable.id, job.sourceId))
              .get();
            if (src === undefined || !scopes.includes(src.scope) || (input.scope !== undefined && src.scope !== input.scope)) {
              throw fault("NOT_FOUND", `Distill job ${input.id} not found`);
            }
            return toJobView(job, src.clockQuality as Job["clock"]);
          },
        }),
      );

      // 20. continuity.distill.list
      api.action(
        action(continuityDistillList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx): Page<Job> => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            const principal = principalOf(ctx.caller);
            const scopeKey = [...scopes].sort().join(",");
            const filterHash = canonicalSha256({ source: input.source ?? null, state: input.state ?? null });
            let at = currentContinuitySeq(api.db, scopes);
            let afterKey: [number, string] | undefined;

            if (input.cursor !== undefined) {
              const decoded = decodeSignedCursor<[number, string]>(
                input.cursor,
                { action: "continuity.distill.list", principal, scopeKey, filterHash, sort: "updated_desc_id_asc" },
                cursorSecret,
              );
              at = decoded.at;
              afterKey = decoded.k;
            }
            if (scopes.length === 0) return { items: [], nextCursor: null, at };

            let resolvedSourceId: string | undefined;
            if (input.source !== undefined) {
              try {
                resolvedSourceId = resolveSourceAcrossScopes(api.db, scopes, input.source, input.scope).row.id;
              } catch {
                return { items: [], nextCursor: null, at };
              }
            }

            let rows = api.db.client
              .select({ job: continuityDistillJobsTable, clockQuality: continuitySourcesTable.clockQuality })
              .from(continuityDistillJobsTable)
              .innerJoin(continuitySourcesTable, eq(continuityDistillJobsTable.sourceId, continuitySourcesTable.id))
              .where(
                and(
                  inArray(continuitySourcesTable.scope, scopes),
                  ...(resolvedSourceId ? [eq(continuityDistillJobsTable.sourceId, resolvedSourceId)] : []),
                  ...(input.state ? [eq(continuityDistillJobsTable.state, input.state as JobState)] : []),
                ),
              )
              .orderBy(desc(continuityDistillJobsTable.updatedAt), asc(continuityDistillJobsTable.id))
              .all();

            if (afterKey !== undefined) {
              rows = rows.filter(
                (r) => r.job.updatedAt < afterKey[0] || (r.job.updatedAt === afterKey[0] && r.job.id > afterKey[1]),
              );
            }
            const hasMore = rows.length > input.limit;
            const pageRows = rows.slice(0, input.limit);
            const last = pageRows.at(-1);

            return {
              items: pageRows.map((r) => toJobView(r.job, r.clockQuality as Job["clock"])),
              nextCursor:
                hasMore && last !== undefined
                  ? encodeSignedCursor(
                      {
                        a: "continuity.distill.list",
                        p: principal,
                        s: scopeKey,
                        f: filterHash,
                        at,
                        o: "updated_desc_id_asc",
                        k: [last.job.updatedAt, last.job.id],
                      },
                      cursorSecret,
                    )
                  : null,
              at,
            };
          },
        }),
      );

      // 21. continuity.trigger.list
      api.action(
        action(continuityTriggerList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return listTriggers(api.db, {
              scopes,
              principal: principalOf(ctx.caller),
              cursorSecret,
              stream: input.stream,
              state: input.state,
              limit: input.limit,
              cursor: input.cursor,
            });
          },
        }),
      );

      // 22. continuity.trigger.get
      api.action(
        action(continuityTriggerGet, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return getTrigger(api.db, scopes, input.id, input.scope);
          },
        }),
      );

      // 23. continuity.trigger.create
      api.action(
        action(continuityTriggerCreate, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            const trigger = runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.trigger.create",
                key: input.key,
                bodyForHash: {
                  stream: input.stream,
                  intent: input.intent,
                  condition: input.condition,
                  refs: input.refs,
                  expiresAt: input.expiresAt,
                },
              },
              (tx) => {
                const now = clock();
                const ev = createTrigger(tx, api.db, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  streamId: input.stream,
                  intent: input.intent,
                  condition: input.condition,
                  refs: input.refs,
                  expiresAt: input.expiresAt,
                  now,
                  commitments: commitmentLookup,
                });
                applyTriggerTransitionToSignals(tx, ev, now);
                return ev.trigger;
              },
            );
            scheduleNextWakeup();
            return trigger;
          },
        }),
      );

      // 24. continuity.trigger.arm
      api.action(
        action(continuityTriggerArm, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            const trigger = runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.trigger.arm",
                key: input.key,
                bodyForHash: { id: input.id, rev: input.rev },
              },
              (tx) => {
                const now = clock();
                const ev = armTrigger(tx, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  id: input.id,
                  rev: input.rev,
                  now,
                  commitments: commitmentLookup,
                });
                applyTriggerTransitionToSignals(tx, ev, now);
                return ev.trigger;
              },
            );
            scheduleNextWakeup();
            return trigger;
          },
        }),
      );

      // 25. continuity.trigger.confirm
      api.action(
        action(continuityTriggerConfirm, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            return runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.trigger.confirm",
                key: input.key,
                bodyForHash: { id: input.id, rev: input.rev, matchRefs: input.matchRefs },
              },
              (tx) => {
                const now = clock();
                const ev = confirmTrigger(tx, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  id: input.id,
                  rev: input.rev,
                  matchRefs: input.matchRefs,
                  now,
                });
                applyTriggerTransitionToSignals(tx, ev, now);
                return ev.trigger;
              },
            );
          },
        }),
      );

      // 26. continuity.trigger.cancel
      api.action(
        action(continuityTriggerCancel, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            return runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.trigger.cancel",
                key: input.key,
                bodyForHash: { id: input.id, rev: input.rev },
              },
              (tx) => {
                const now = clock();
                const ev = cancelTrigger(tx, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  id: input.id,
                  rev: input.rev,
                  now,
                });
                applyTriggerTransitionToSignals(tx, ev, now);
                return ev.trigger;
              },
            );
          },
        }),
      );

      // 27. continuity.trigger.resolve
      api.action(
        action(continuityTriggerResolve, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            return runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.trigger.resolve",
                key: input.key,
                bodyForHash: { id: input.id, rev: input.rev },
              },
              (tx) => {
                const now = clock();
                const ev = resolveTrigger(tx, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  id: input.id,
                  rev: input.rev,
                  now,
                });
                applyTriggerTransitionToSignals(tx, ev, now);
                return ev.trigger;
              },
            );
          },
        }),
      );

      // 28. continuity.signal.list
      api.action(
        action(continuitySignalList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return listSignals(api.db, {
              scopes,
              principal: principalOf(ctx.caller),
              cursorSecret,
              stream: input.stream,
              state: input.state,
              limit: input.limit,
              cursor: input.cursor,
            });
          },
        }),
      );

      // 29. continuity.signal.get
      api.action(
        action(continuitySignalGet, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return getSignal(api.db, scopes, input.id, input.scope);
          },
        }),
      );

      // 30. continuity.signal.snooze
      api.action(
        action(continuitySignalSnooze, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            const sig = runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.signal.snooze",
                key: input.key,
                bodyForHash: { id: input.id, rev: input.rev, until: input.until },
              },
              (tx) =>
                snoozeSignal(tx, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  id: input.id,
                  rev: input.rev,
                  until: input.until,
                  now: clock(),
                }),
            );
            scheduleNextWakeup();
            return sig;
          },
        }),
      );

      // 31. continuity.signal.close
      api.action(
        action(continuitySignalClose, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            return runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.signal.close",
                key: input.key,
                bodyForHash: { id: input.id, rev: input.rev },
              },
              (tx) =>
                closeSignal(tx, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  id: input.id,
                  rev: input.rev,
                  now: clock(),
                }),
            );
          },
        }),
      );

      // 32. continuity.dream.run
      api.action(
        action(continuityDreamRun, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: async (input, ctx): Promise<Run> => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scope = resolveCommandScope(ctx.caller, input.scope);
            const bodyHash = canonicalSha256({ scope, limit: input.limit });

            const prior = api.db.client
              .select()
              .from(continuityRequestsTable)
              .where(
                and(
                  eq(continuityRequestsTable.scope, scope),
                  eq(continuityRequestsTable.principal, principal),
                  eq(continuityRequestsTable.action, "continuity.dream.run"),
                  eq(continuityRequestsTable.idem, input.key),
                ),
              )
              .get();
            if (prior !== undefined) {
              if (prior.bodyHash !== bodyHash) {
                throw fault("IDEMPOTENCY", `Idempotency key ${input.key} reused with different dream.run payload`);
              }
              if (prior.resultJson !== null) {
                const saved = JSON.parse(prior.resultJson) as Run;
                const latest = api.db.client
                  .select()
                  .from(continuityDreamRunsTable)
                  .where(eq(continuityDreamRunsTable.id, saved.id))
                  .get();
                return latest ? toRunView(api.db.client, latest, memoryPort.canCommit) : saved;
              }
            }

            const run = await startDreamRun({
              db: api.db,
              sourcePort,
              memoryPort,
              verifier: options.verifier,
              requireModelVerifier: options.requireModelVerifier,
              now: clock(),
              scope,
              limit: input.limit,
            });

            api.db.transaction((tx) => {
              tx.insert(continuityRequestsTable)
                .values({
                  id: makeId("req"),
                  scope,
                  principal,
                  action: "continuity.dream.run",
                  idem: input.key,
                  bodyHash,
                  state: "done",
                  resultJson: JSON.stringify(run),
                  createdAt: clock(),
                })
                .onConflictDoNothing()
                .run();
            });
            return run;
          },
        }),
      );

      // 33. continuity.dream.list
      api.action(
        action(continuityDreamList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return listDreamRuns(api.db, {
              scopes,
              principal: principalOf(ctx.caller),
              cursorSecret,
              state: input.state,
              reviewOnly: input.reviewOnly,
              limit: input.limit,
              cursor: input.cursor,
              canCommitMemory: memoryPort.canCommit,
            });
          },
        }),
      );

      // 34. continuity.dream.status
      api.action(
        action(continuityDreamStatus, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx): Run => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            const row = api.db.client
              .select()
              .from(continuityDreamRunsTable)
              .where(eq(continuityDreamRunsTable.id, input.id))
              .get();
            if (
              row === undefined ||
              !scopes.includes(row.scope) ||
              (input.scope !== undefined && row.scope !== input.scope)
            ) {
              throw fault("NOT_FOUND", `Dream run ${input.id} not found`);
            }
            return toRunView(api.db.client, row, memoryPort.canCommit);
          },
        }),
      );

      // 35. continuity.dream.retry
      api.action(
        action(continuityDreamRetry, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: async (input, ctx): Promise<Run> => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            const bodyHash = canonicalSha256({ id: input.id, rev: input.rev });
            const scopeKey = input.scope ?? "@object";
            const prior = api.db.client
              .select()
              .from(continuityRequestsTable)
              .where(
                and(
                  eq(continuityRequestsTable.scope, scopeKey),
                  eq(continuityRequestsTable.principal, principal),
                  eq(continuityRequestsTable.action, "continuity.dream.retry"),
                  eq(continuityRequestsTable.idem, input.key),
                ),
              )
              .get();
            if (prior !== undefined) {
              if (prior.bodyHash !== bodyHash) throw fault("IDEMPOTENCY", "Idempotency key conflict on dream.retry");
              if (prior.resultJson !== null) return JSON.parse(prior.resultJson) as Run;
            }
            const res = await retryDreamRun({
              db: api.db,
              sourcePort,
              memoryPort,
              verifier: options.verifier,
              requireModelVerifier: options.requireModelVerifier,
              now: clock(),
              allowedScopes: scopes,
              requestedScope: input.scope,
              id: input.id,
              rev: input.rev,
            });
            api.db.transaction((tx) => {
              tx.insert(continuityRequestsTable)
                .values({
                  id: makeId("req"),
                  scope: scopeKey,
                  principal,
                  action: "continuity.dream.retry",
                  idem: input.key,
                  bodyHash,
                  state: "done",
                  resultJson: JSON.stringify(res),
                  createdAt: clock(),
                })
                .onConflictDoNothing()
                .run();
            });
            return res;
          },
        }),
      );

      // 36. continuity.dream.cancel
      api.action(
        action(continuityDreamCancel, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            return runIdempotentTx(
              ctx,
              {
                scope: input.scope ?? "@object",
                principal,
                actionName: "continuity.dream.cancel",
                key: input.key,
                bodyForHash: { id: input.id, rev: input.rev },
              },
              (tx) =>
                cancelDreamRun(tx, {
                  allowedScopes: scopes,
                  requestedScope: input.scope,
                  id: input.id,
                  rev: input.rev,
                  now: clock(),
                  canCommitMemory: memoryPort.canCommit,
                }),
            );
          },
        }),
      );

      // 37. continuity.dream.diff
      api.action(
        action(continuityDreamDiff, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return getDreamDiff(api.db, {
              allowedScopes: scopes,
              requestedScope: input.scope,
              principal: principalOf(ctx.caller),
              cursorSecret,
              id: input.id,
              rev: input.rev,
              limit: input.limit,
              cursor: input.cursor,
              canCommitMemory: memoryPort.canCommit,
            });
          },
        }),
      );

      // 38. continuity.dream.apply
      api.action(
        action(continuityDreamApply, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: async (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal, ownerPrincipal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            return applyDreamOps({
              db: api.db,
              sourcePort,
              memoryPort,
              verifier: options.verifier,
              now: clock(),
              allowedScopes: scopes,
              requestedScope: input.scope,
              actor: principal,
              ownerPrincipal,
              key: input.key,
              id: input.id,
              rev: input.rev,
              digest: input.digest,
              ops: input.ops,
              onApplied(tx, scope, now) {
                const events = sweepTriggersInScope(tx, scope, now, commitmentLookup);
                for (const ev of events) applyTriggerTransitionToSignals(tx, ev, now);
                runDetectorsForScope(tx, {
                  scope,
                  now,
                  commitments: allCommitments(),
                  commitmentLookup,
                });
              },
            });
          },
        }),
      );

      // 39. continuity.dream.reject
      api.action(
        action(continuityDreamReject, {
          recovery: "repeat-with-key",
          effect: "record",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const { principal } = requireOwner(ctx.caller);
            const scopes = scopesForCaller(ctx.caller);
            return ctx.db.transaction((tx) =>
              rejectDreamOps(tx, {
                allowedScopes: scopes,
                requestedScope: input.scope,
                actor: principal,
                key: input.key,
                id: input.id,
                rev: input.rev,
                digest: input.digest,
                ops: input.ops,
                reason: input.reason,
                now: clock(),
                canCommitMemory: memoryPort.canCommit,
              }),
            );
          },
        }),
      );

      // 40. continuity.dream.decision
      api.action(
        action(continuityDreamDecision, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => {
            assertRequestBodyLimit(input);
            const scopes = resolveReadScopes(ctx.caller, input.scope);
            return getDreamDecision(api.db, {
              allowedScopes: scopes,
              requestedScope: input.scope,
              id: input.id,
              canCommitMemory: memoryPort.canCommit,
            });
          },
        }),
      );

      const surfaces = createContinuitySurfaces({
        db: api.db,
        scopesForCaller,
        canCommitMemory: () => memoryPort.canCommit,
        clock: () => clock(),
      });
      for (const source of Object.values(surfaces.sources)) {
        api.offer(SURFACE_SOURCE, source);
      }
      for (const slice of surfaces.slices) {
        api.offer(GLANCE_SLICE, slice);
      }
      api.offer(UI_MODULE, surfaces.uiModule);

      api.summarize(() => {
        if (!api.db.open) return { streams: 0, signals: 0, jobs: 0 };
        const streams = api.db.client.select({ id: continuityWorkstreamsTable.id }).from(continuityWorkstreamsTable).all().length;
        const signals = api.db.client
          .select({ id: continuitySignalRefsTable.id })
          .from(continuitySignalRefsTable)
          .where(eq(continuitySignalRefsTable.state, "visible"))
          .all().length;
        const jobs = api.db.client
          .select({ id: continuityDistillJobsTable.id })
          .from(continuityDistillJobsTable)
          .where(inArray(continuityDistillJobsTable.state, ["scheduled", "leased", "reading", "verifying"]))
          .all().length;
        return { streams, signals, jobs };
      });
    },
    {
      version: "0.1.0",
      summary: "Workstreams, idle distillation, return triggers, and reviewed memory sleep",
    },
  );
}
