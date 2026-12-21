import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { action } from "@niwa-labs/niwa/core";
import type { Action, ActionContext, Caller, OperationId, StoredRecord } from "@niwa-labs/niwa/core";
import {
  WorktreeCreated,
  WorktreePinned,
  WorktreeUnpinned,
  gitRootResolve,
} from "@niwa-labs/niwa/git/records";
import { BUILTIN_WORKFLOW, SCRIPT_PACKAGE, offerKey, plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin, PluginApi, PluginDb } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";
import {
  SESSION_ENVIRONMENT_CONTEXT,
  harnessList,
  sessionOverview,
  SessionTurnSettled,
} from "@niwa-labs/niwa/sessions/records";
import type { EnvironmentContextProvider } from "@niwa-labs/niwa/sessions/records";
import { workflowCancel, workflowStart } from "@niwa-labs/niwa/workflow/records";

import { authorizeVerb, ensureMissionExists, resolveSwarmActor } from "./acl.ts";
import type { SwarmActor } from "./acl.ts";
import {
  ExternalWaitInputSchema,
  MemberWaitInputSchema,
  swarmAck,
  swarmActivity,
  swarmAdd,
  swarmArtifactImport,
  swarmArtifactRead,
  swarmBind,
  swarmBindSession,
  swarmBuild,
  swarmCancel,
  swarmCapture,
  swarmChanges,
  swarmChannel,
  swarmCheckpoint,
  swarmCleanup,
  swarmCommandGet,
  swarmDecision,
  swarmDrain,
  swarmEdit,
  swarmEvidence,
  swarmFinish,
  swarmInterrupt,
  swarmKill,
  swarmLand,
  swarmLandExec,
  swarmLaunch,
  swarmList,
  swarmMetrics,
  swarmModel,
  swarmModels,
  swarmPause,
  swarmPlanGet,
  swarmPlanPatch,
  swarmPost,
  swarmPreflight,
  swarmPresets,
  swarmProvisionSession,
  swarmRead,
  swarmReel,
  swarmResume,
  swarmReverseAnswer,
  swarmSnapshot,
  swarmStatus,
  swarmSteer,
  swarmThread,
  swarmTick,
  swarmTitle,
  swarmWait,
  swarmWorkReport,
} from "./actions.ts";
import { SwarmArtifactRegistry, makeSwarmId, sha256Hex, verifyImageSignature } from "./artifacts.ts";
import {
  buildMemberView,
  executeMemberWait,
  handleChannelOp,
  makePostInTx,
  readBoard,
} from "./board.ts";
import { BuildProfileRegistry, executeControlledBuild } from "./build-broker.ts";
import type { BuildProfile, BuildTemplate } from "./build-broker.ts";
import { runMissionCleanup } from "./cleanup.ts";
import {
  ackCommandInTx,
  claimCommandsInTx,
  enqueueCommandInTx,
  enqueueWakeForMemberInTx,
  getCommandView,
} from "./commands.ts";
import {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  MONITOR_ALERT_SPACING_MS,
  MONITOR_TICK_MS,
  SUPERVISOR_ROTATE_BYTES,
  RETRIEVAL_POINTERS,
  SUPERVISOR_ROTATE_COMMANDS,
  SWARM_BUILTIN_WORKFLOW_NAME,
  SWARM_COMMAND_KINDS,
  SwarmDeniedError,
  SwarmDomainError,
  TERMINAL_MISSION_STATES,
  assertNever,
} from "./contracts.ts";
import type {
  CatalogModel,
  CommandState,
  EvidenceEntry,
  Goal,
  GoalInput,
  MemberRole,
  MissionBudget,
  MissionKind,
  MissionState,
  ModelSpec,
  PresetView,
  RootPin,
  SwarmCommandKind,
  WorkspaceMode,
} from "./contracts.ts";
import {
  swarmAssignmentsTable,
  swarmCapturesTable,
  swarmChannelsTable,
  swarmCommandsTable,
  swarmDecisionsTable,
  swarmGenerationsTable,
  swarmInboxTable,
  swarmLaunchKeysTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPlansTable,
  swarmProjectionTable,
  swarmRunsTable,
  swarmSubscriptionsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { executeRestrictedEdit } from "./edit-broker.ts";
import {
  SwarmJournalSignalTracker,
  SwarmSessionIndex,
  SwarmWaitBus,
  emitSwarmRecord,
} from "./events.ts";
import { canonicalDigest, grantExternalAccess, revokeExternalAccess } from "./external.ts";
import { ExternalWaitTracker, executeExternalWait } from "./external-wait.ts";
import { applyPlanPatchInTx, checkFinishGates, getPlanView, reportWorkInTx } from "./graph.ts";
import {
  computeGitPatchId,
  executeRealGitLand,
  findRunningJobsInTx,
  findRunningSubagentsInJournal,
  findUnreadNonChannelMentionsInTx,
  isGitWorktree,
  listGitDiffPaths,
  readGitCurrentBranch,
  resolveGitCommit,
  runGit,
  verifyCleanRebaseChain,
  verifyCleanRebaseWaiver,
  verifyGitScope,
} from "./landing.ts";
import {
  PREFIX_CACHE_GATE_TIMEOUT_MS,
  PrefixCacheGate,
  partitionSiblingProvisionBatches,
  prefixCacheGroupKey,
  tryNativeSessionForkOrFallback,
} from "./prefix-cache.ts";
import { computeMetricsSnapshot } from "./metrics.ts";
import { callerRun, checkDevStartMission, checkDevStartRoot, devStartActor, supervisorCanBind } from "./launch-policy.ts";
import type { DevStartPolicy } from "./launch-policy.ts";
import { bindProvisionInTx, currentSession } from "./session-binding.ts";
import { SupervisorLaunches, autonomousModel } from "./supervisor-launch.ts";
import { SWARM_MIGRATIONS } from "./migrations.ts";
import {
  buildMissionRow,
  buildMissionSnapshot,
  listActivityView,
  listEvidenceView,
  listMissions,
  listReelView,
  listThreadDetail,
  missionBudget,
} from "./mission-list.ts";
import {
  buildStallTriageContext,
  formatStallTriageNote,
  optionalTriageAnalyzeRef,
  resolveStallTriageConfig,
  runDeterministicMonitorTickInTx,
} from "./monitor.ts";
import type { StallTriageOptions } from "./monitor.ts";
import { SwarmProjector, emitMissionRollupInTx } from "./projector.ts";
import { answerReverseRequest } from "./reverse.ts";
import {
  SWARM_TYPES,
  SwarmBound,
  SwarmCaptured,
  SwarmCheckpointed,
  SwarmCreated,
  SwarmDecisionChanged,
  SwarmGenerationBound,
  SwarmStateChanged,
  SwarmWorkspaceChanged,
} from "./records.ts";
import { isMemberStoppedByUser } from "./forensics.ts";
import { buildCoordinatorRecoveryNoteInTx, clearStoppedByUserInTx, reviveStoppedMemberInTx } from "./recovery.ts";
import {
  BUDGET_MAX_LIVE_MEMBERS,
  DEFAULT_MISSION_POLICY,
  addMembersInTx,
  commitGenerationSwitchInTx,
  filterCatalogByBudget,
  missionKindOf,
  missionTargetBranchOf,
  modelAllowedByPolicy,
  finalizeKillInTx,
  requestKillInTx,
  requestModelSwitchInTx,
  resolveApprovedModel,
  visibleActionsForRole,
} from "./roster.ts";
import type { MissionPolicy } from "./roster.ts";
import { captureDirectoryManifest, createWorkspaceInTx, reserveOwnershipClaimsInTx } from "./workspace.ts";
import { createSwarmSurface, swarmDecisionKey, swarmUiModule } from "./surface.ts";
import { createSwarmEnvironmentContextProvider } from "./system-rules.ts";

export * from "./records.ts";
export * from "./db.ts";
export { SWARM_MIGRATIONS } from "./migrations.ts";
export { BuildProfileRegistry, executeControlledBuild } from "./build-broker.ts";
export type { BuildProfile, BuildTemplate } from "./build-broker.ts";
export { grantExternalAccess, revokeExternalAccess } from "./external.ts";
export { computeRealizedCpm, computeMetricsSnapshot } from "./metrics.ts";
export {
  DEFAULT_STALL_TRIAGE_TIMEOUT_MS,
  buildStallTriageContext,
  deriveAttentionItems,
  findCircularWaits,
  formatStallTriageNote,
  optionalTriageAnalyzeRef,
  resolveStallTriageConfig,
  runDeterministicMonitorTickInTx,
} from "./monitor.ts";
export type {
  StallTriageCandidate,
  StallTriageContext,
  StallTriageContextInput,
  StallTriageOptions,
  StallTriageVerdictResult,
} from "./monitor.ts";
export { parseBoardTokens } from "./board.ts";
export {
  normalizeOwnedPath,
  prefixesOverlap,
  pathCoveredByPrefix,
  assertNoSymlinkEscape,
  captureDirectoryManifest,
  auditManifestDiff,
  reserveOwnershipClaimsInTx,
  releaseOwnershipClaimsInTx,
} from "./workspace.ts";
export { executeRestrictedEdit, EMPTY_FILE_DIGEST } from "./edit-broker.ts";
export { hasCycle } from "./graph.ts";
export { runMissionCleanup } from "./cleanup.ts";
export type { CleanupResult } from "./cleanup.ts";
export { missionCleanupPolicy, missionKindOf, missionTargetBranchOf } from "./roster.ts";
export { SWARM_COMMAND_KINDS, assertNever } from "./contracts.ts";
export type { MissionKind, SwarmCommandKind } from "./contracts.ts";
export {
  computeGitPatchId,
  executeRealGitLand,
  findRunningJobsInTx,
  findRunningSubagentsInJournal,
  findUnreadNonChannelMentionsInTx,
  isGitWorktree,
  listGitDiffPaths,
  readGitCurrentBranch,
  resolveGitCommit,
  runGit,
  verifyCleanRebaseChain,
  verifyCleanRebaseWaiver,
  verifyGitScope,
} from "./landing.ts";
export type {
  CleanRebaseWaiverResult,
  ExecuteLandParams,
  ExecuteLandResult,
  GitScopeCheckResult,
} from "./landing.ts";
export {
  PREFIX_CACHE_GATE_TIMEOUT_MS,
  PrefixCacheGate,
  partitionSiblingProvisionBatches,
  prefixCacheGroupKey,
  tryNativeSessionForkOrFallback,
} from "./prefix-cache.ts";
export type {
  ForkAttemptResult,
  NativeForkSuccess,
  PrefixCacheBatchResult,
  PrefixCacheGateOptions,
  WarmBundleForkFallback,
} from "./prefix-cache.ts";
export { SwarmProjector, emitMissionRollupInTx } from "./projector.ts";
export { createSwarmSurface, swarmDecisionKey, swarmUiModule } from "./surface.ts";
export {
  SWARM_BASE_SYSTEM_RULES,
  SWARM_COORDINATOR_ADDENDUM,
  SWARM_COORDINATOR_SYSTEM_RULES,
  SWARM_SYSTEM_PROVIDER_ID,
  SWARM_SYSTEM_SECTION_ID,
  createSwarmEnvironmentContextProvider,
  detectSwarmRoleFromDb,
  detectSwarmRoleFromSnapshot,
  swarmSystemSections,
} from "./system-rules.ts";
export type { SwarmSystemRole } from "./system-rules.ts";

export interface ResolvedRootInfo {
  readonly id: string;
  readonly rev: number;
  readonly label: string;
  readonly local: string;
  readonly base: string;
  readonly remote?: string | null;
}

export interface PresetDefinition extends PresetView {
  readonly policy: Partial<MissionPolicy>;
}

export type { DevStartPolicy } from "./launch-policy.ts";

export interface SwarmOptions {
  /** Permit only the installed dev/start workflow to start and observe its own scoped missions. */
  readonly devStart?: DevStartPolicy;
  /** Optional direct attachment for an authenticated host session in an allowed checkout. */
  readonly currentCoordinator?: DevStartPolicy;
  /** Approved presets exposed by `swarm.presets`, `swarm.preflight`, and `swarm.launch`. */
  readonly presets?: readonly PresetDefinition[];
  /** Approved host build profiles for mandatory 3A `swarm.build` execution. */
  readonly buildProfiles?: readonly BuildProfile[];
  /** Approved model catalog (capabilities only; zero subscription pool metadata). */
  readonly catalog?: readonly CatalogModel[];
  /** Optional root resolver override (defaults to `git.root.resolve`). */
  readonly resolveRoot?: (pin: RootPin, ctx: ActionContext) => Promise<ResolvedRootInfo>;
  /** Optional app file bytes loader for `swarm.artifact.import`. */
  readonly readAppFile?: (appFileId: string, owner: string) => Promise<Uint8Array | undefined>;
  /** Optional build command runner override for deterministic tests. */
  readonly buildRunner?: (opts: {
    argv: readonly string[];
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
  }) => Promise<{ exit: number; output: string }>;
  /** Whether to offer the built-in `swarm-supervisor` workflow to `@niwa-labs/niwa/workflow` (default true). */
  readonly registerBuiltinWorkflow?: boolean;
  /** Whether `swarm.launch` should attempt to start the supervisor workflow run (default true when workflow is present). */
  readonly autoStartSupervisor?: boolean;
  /** Optional bridge to `@niwa-labs/niwa-triage` (`triage.analyze`) on stall incidents (enabled automatically when installed). */
  readonly stallTriage?: boolean | StallTriageOptions;
}

const DEFAULT_PRESETS: readonly PresetDefinition[] = [
  {
    id: "standard",
    title: "Standard Engineering Swarm",
    description: "Coordinator plus vertical-slice workers with independent cross-review and 3A ownership controls.",
    workspaceMode: "inherit",
    requireIndependentReview: true,
    maxLiveMembers: 32,
    maxDepth: 2,
    policy: {
      defaultWorkspaceMode: "inherit",
      requireIndependentReview: true,
      maxLiveMembers: 32,
      maxDepth: 2,
    },
  },
  {
    id: "isolated-branches",
    title: "Branch-Isolated Swarm",
    description: "Dedicated linked Git worktrees per author with pinned lifecycle and reviewed landing.",
    workspaceMode: "branch",
    requireIndependentReview: true,
    maxLiveMembers: 16,
    maxDepth: 2,
    policy: {
      defaultWorkspaceMode: "branch",
      requireIndependentReview: true,
      maxLiveMembers: 16,
      maxDepth: 2,
    },
  },
  {
    id: "review-audit",
    title: "Read-Only Audit Swarm",
    description: "Parallel read-only scouts synthesizing a cited architecture or security dossier.",
    workspaceMode: "inherit",
    requireIndependentReview: true,
    maxLiveMembers: 16,
    maxDepth: 1,
    policy: {
      defaultWorkspaceMode: "inherit",
      requireIndependentReview: true,
      maxLiveMembers: 16,
      maxDepth: 1,
    },
  },
];

const DEFAULT_CATALOG: readonly CatalogModel[] = [
  {
    harness: "default",
    model: "default",
    displayName: "Default Configured Model",
    efforts: ["low", "medium", "high"],
    supportsMcp: true,
    supportsResume: true,
    supportsLiveSteer: false,
    recommendedRoles: ["coordinator", "worker", "verifier"],
  },
];

function normalizeGoal(input: GoalInput | undefined, fallback?: Goal): Goal {
  if (input === undefined) {
    if (fallback !== undefined) return fallback;
    throw new SwarmDomainError({
      status: "invalid",
      code: "missing-goal",
      message: "Mission launch requires a goal, goalRef, or preset with a defaultGoal",
    });
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    const firstLine = trimmed.split(/\r?\n/, 1)[0]!.slice(0, 160);
    return {
      title: firstLine.length > 0 ? firstLine : "Swarm mission",
      line: trimmed.length <= 240 ? trimmed : `${trimmed.slice(0, 237)}...`,
      details: trimmed,
    };
  }
  return {
    title: input.title.trim(),
    ...(input.badge === undefined ? {} : { badge: input.badge.trim() }),
    ...(input.line === undefined ? {} : { line: input.line.trim() }),
    ...(input.details === undefined ? {} : { details: input.details }),
  };
}

function requireDb(api: PluginApi): PluginDb {
  if (!api.db.open) {
    throw new SwarmDomainError({
      status: "unavailable",
      code: "db-closed",
      message: "Swarm database is not open",
    });
  }
  return api.db;
}

export function swarm(options: SwarmOptions = {}): Plugin {
  return plugin(
    "swarm",
    (api) => {
      api.db.migrate(SWARM_MIGRATIONS);
      api.declare(...SWARM_TYPES);

      api.offer(SCRIPT_PACKAGE, {
        name: "@niwa-labs/niwa-swarm",
        root: fileURLToPath(new URL("..", import.meta.url)),
      });

      if (options.registerBuiltinWorkflow !== false) {
        api.offer(BUILTIN_WORKFLOW, {
          name: SWARM_BUILTIN_WORKFLOW_NAME,
          file: fileURLToPath(new URL("./workflows/swarm-supervisor.ts", import.meta.url)),
          description: "Deterministic supervisor for one independent Swarm mission",
        });
      }

      // Degrade gracefully when Swarm is mounted standalone in a host without `sessions`.
      const optionalEnvironmentContext = offerKey<EnvironmentContextProvider>(
        SESSION_ENVIRONMENT_CONTEXT.name,
        SESSION_ENVIRONMENT_CONTEXT.reader,
        { optional: true },
      );
      api.offer(optionalEnvironmentContext, createSwarmEnvironmentContextProvider(api.db));

      const presets = options.presets ?? DEFAULT_PRESETS;
      const presetsById = new Map(presets.map((p) => [p.id, p]));
      const buildProfiles = new BuildProfileRegistry(options.buildProfiles ?? []);
      const artifacts = new SwarmArtifactRegistry(api.artifacts);
      const sessionIndex = new SwarmSessionIndex();
      const journalTracker = new SwarmJournalSignalTracker();
      const waitBus = new SwarmWaitBus();
      const waitTracker = new ExternalWaitTracker();

      let clock: () => number = Date.now;
      const now = () => clock();

      const automaticSupervisor = options.autoStartSupervisor !== false && options.registerBuiltinWorkflow !== false;
      const launches = new SupervisorLaunches(api, artifacts, now, automaticSupervisor);
      const stallTriageConfig = resolveStallTriageConfig(options.stallTriage);
      const stallTriageLastSent = new Map<string, number>();

      const surface = createSwarmSurface({ db: api.db, now });
      for (const source of surface.sources) {
        api.offer(SURFACE_SOURCE, source);
      }
      for (const slice of surface.slices) {
        api.offer(GLANCE_SLICE, slice);
      }
      api.offer(UI_MODULE, surface.uiModule);

      const projector = new SwarmProjector({
        api,
        artifacts,
        now,
        sessionIndex,
        onTerminalLineage(missionId, reason, outcome, pausedRun) {
          void launches.close(missionId, { outcome, reason, pausedRun })
            .catch((error) => console.error(`[swarm] cleanup ${missionId}:`, error));
        },
      });

      const resolveRootPin = async (pin: RootPin, ctx: ActionContext): Promise<ResolvedRootInfo> => {
        if (options.resolveRoot !== undefined) {
          return options.resolveRoot(pin, ctx);
        }
        const resolved = await ctx.step(gitRootResolve, {
          id: pin.id as never,
          rev: pin.rev as never,
        });
        return {
          id: String(resolved.root.id),
          rev: Number(resolved.root.rev),
          label: resolved.root.name ?? String(resolved.root.id),
          local: resolved.local,
          base: resolved.root.base ?? "main",
          remote: resolved.root.remote
            ? `${resolved.root.remote.host}/${resolved.root.remote.path}`
            : null,
        };
      };

      const enrichCatalogModes = async (entries: CatalogModel[]): Promise<CatalogModel[]> => {
        if (!api.actionMeta(sessionOverview.name)) return entries;
        const overview = await api.call(sessionOverview, {});
        const modesByHarness = new Map(
          overview.harnesses.map((h) => [String(h.name), h.control?.modes ?? []] as const),
        );
        const harnessByProfile = new Map(
          overview.profiles.map((p) => [p.name, String(p.harness)] as const),
        );
        return entries.map((entry) => {
          if (entry.mode !== undefined) return entry;
          const targetHarness = entry.sessionProfile
            ? (harnessByProfile.get(entry.sessionProfile) ?? entry.harness)
            : entry.harness;
          return modesByHarness.get(targetHarness)?.includes("full")
            ? { ...entry, mode: "full" as const }
            : entry;
        });
      };

      const loadCatalog = async (ctx: ActionContext): Promise<CatalogModel[]> => {
        if (options.catalog !== undefined) return enrichCatalogModes([...options.catalog]);
        if (api.actionMeta(harnessList.name)) {
          const listed = await ctx.step(harnessList, { limit: 100 });
          if (listed.items.length > 0) {
            const fromHost: CatalogModel[] = listed.items.map((h) => ({
              harness: String(h.name),
              model: h.model ?? "default",
              displayName: `${String(h.name)}${h.model ? ` (${h.model})` : ""}`,
              efforts: h.effort ? [h.effort] : ["low", "medium", "high"],
              supportsMcp: true,
              supportsResume: true,
              supportsLiveSteer: false,
              recommendedRoles: ["coordinator", "worker", "verifier"] as const,
            }));
            // The host-default sentinel (built-in coordinator model) stays approved so inherited
            // models keep passing the same catalog gate.
            const hasDefault = fromHost.some((c) => c.harness === "default" && c.model === "default");
            return enrichCatalogModes(hasDefault ? fromHost : [...fromHost, ...DEFAULT_CATALOG]);
          }
        }
        return enrichCatalogModes([...DEFAULT_CATALOG]);
      };

      const launchActor = (
        ctx: ActionContext,
        verb: "preflight" | "launch",
        input: { rootPin: RootPin; profile?: string; autoStartCoordinator?: boolean; cleanup?: string; devStartRun?: string },
      ): { actor: SwarmActor; delegated?: DevStartPolicy } => {
        const delegated = devStartActor(api, options.devStart, ctx.caller, input.devStartRun);
        if (delegated && options.devStart) {
          if (!input.autoStartCoordinator || input.cleanup !== undefined) {
            throw new SwarmDeniedError("dev-start-policy", "Access denied");
          }
          checkDevStartRoot(options.devStart, input.rootPin, input.profile ?? "standard");
          return { actor: delegated, delegated: options.devStart };
        }
        const { actor } = resolveAndAuthorize(ctx, verb);
        return { actor };
      };

      const resolveAndAuthorize = (
        ctx: ActionContext,
        verb: Parameters<typeof authorizeVerb>[2],
        opts?: { mission?: string; channel?: string; allowSupervisorUnboundRun?: boolean; devStartRun?: string },
      ): { db: PluginDb; actor: SwarmActor; missionId: string } => {
        const db = requireDb(api);
        if (opts?.devStartRun !== undefined && (!options.devStart || !opts.mission || (verb !== "status" && verb !== "cancel"))) {
          throw new SwarmDeniedError("dev-start-policy", "Access denied");
        }
        if (options.devStart && opts?.mission && (verb === "status" || verb === "cancel")) {
          const delegated = devStartActor(api, options.devStart, ctx.caller, opts.devStartRun);
          if (delegated) {
            checkDevStartMission(api, options.devStart, delegated.principalId, opts.mission);
            return { db, actor: delegated, missionId: opts.mission };
          }
        }
        const actor = resolveSwarmActor(db, ctx.caller, {
          mission: opts?.mission,
          allowSupervisorUnboundRun: opts?.allowSupervisorUnboundRun,
        });
        const missionId = authorizeVerb(db, actor, verb, {
          mission: opts?.mission,
          channel: opts?.channel,
          now: now(),
        });
        return { db, actor, missionId };
      };

      const waitBusContext = {
        db: api.db,
        journal: () => api.journal?.(),
        sessionIndex,
      };

      // --- Service lifecycle: commit observer + boot replay + orphan cleanup ---
      api.service((ctx) => {
        clock = () => ctx.now();
        const unsub = api.onCommit((records: readonly StoredRecord[]) => {
          sessionIndex.observe(records);
          journalTracker.observe(records);
          projector.projectRecords(records);
          waitBus.handleCommittedRecords(records, waitBusContext);
        });
        journalTracker.sync(api.journal?.());
        let stopped = false;
        const replay = projector.replayMissed().then(() => launches.reconcile(() => stopped))
          .catch((error) => console.error("[swarm] startup reconciliation:", error));
        return async () => {
          stopped = true;
          await replay;
          unsub();
          await launches.drainCleanup();
          waitBus.shutdown();
        };
      });

      // --- Register Swarm actions ---
      // Shared host executor for both synchronous `swarm.land` and fenced supervisor `swarm.land-exec`.
      // Idempotent on retries/recovery and guarantees zero double writes to workspace or Git.
      const executeLandCommand = (opts: {
        db: PluginDb;
        missionId: string;
        commandId: string;
        actorId: string;
        expectedEpoch?: number;
        expectedFence?: number;
        markAcknowledged: boolean;
      }): {
        landed: true;
        workspace: string;
        base: string;
        mode: "ff-only" | "3-way";
        applied: boolean;
        recovered: boolean;
        fromSha: string;
        toSha: string;
        files: string[];
        baseDeltaFiles: string[];
        patchId: string | null;
        waivedRebase: boolean;
        landedRef: string;
        rev: number;
      } => {
        const { db, missionId, commandId, actorId, expectedEpoch, expectedFence, markAcknowledged } = opts;
        const isFenced = expectedEpoch !== undefined || expectedFence !== undefined;

        type LandReceiptOut = {
          landed: true;
          workspace: string;
          base: string;
          mode: "ff-only" | "3-way";
          applied: boolean;
          recovered: boolean;
          fromSha: string;
          toSha: string;
          files: string[];
          baseDeltaFiles: string[];
          patchId: string | null;
          waivedRebase: boolean;
          landedRef: string;
        };

        const loaded = db.transaction((tx): {
          cached?: LandReceiptOut;
          rev: number;
          missionEpoch: number;
          wsId: string;
          wsMode: WorkspaceMode;
          wsTreeId: string | null;
          wsBase: string;
          wsPathRef: string;
          repoPath: string;
          missionKind: MissionKind;
          ownedPaths: string[];
          nodePaths: string[];
          evidence: EvidenceEntry[];
          intentPayload: Record<string, unknown>;
          approval: string;
          expectedDigest: string;
          recoveryExpectedTargetSha?: string;
          pinnedTargetRef?: string;
        } => {
          const mission = tx
            .select()
            .from(swarmMissionsTable)
            .where(eq(swarmMissionsTable.id, missionId))
            .get();
          const cmd = tx
            .select()
            .from(swarmCommandsTable)
            .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, commandId)))
            .get();
          if (
            !mission ||
            !cmd ||
            cmd.kind !== "land" ||
            (isFenced &&
              (mission.epoch !== expectedEpoch ||
                cmd.state !== "claimed" ||
                cmd.epoch !== expectedEpoch ||
                cmd.fence !== expectedFence))
          ) {
            throw new SwarmDomainError({
              status: "conflict",
              code: "stale-land",
              message: "Inactive Swarm land command",
            });
          }

          const intentPayload = JSON.parse(cmd.payloadJson) as {
            workspace?: unknown;
            base?: unknown;
            digest?: unknown;
            approval?: unknown;
            targetRef?: unknown;
          };
          const wsId = typeof intentPayload.workspace === "string" ? intentPayload.workspace : "";
          const base = typeof intentPayload.base === "string" ? intentPayload.base : "";
          const digest = typeof intentPayload.digest === "string" ? intentPayload.digest : "";
          const approval = typeof intentPayload.approval === "string" ? intentPayload.approval : "";

          // Check cached completed receipt (idempotent; zero Git mutation or double writes).
          let recoveryExpectedTargetSha: string | undefined;
          let pinnedTargetRef: string | undefined =
            typeof intentPayload.targetRef === "string" && intentPayload.targetRef.length > 0
              ? intentPayload.targetRef
              : undefined;
          if (cmd.resultJson) {
            try {
              const parsed = JSON.parse(cmd.resultJson) as Record<string, unknown>;
              if (
                parsed.executedByHost === true &&
                typeof parsed.toSha === "string" &&
                (parsed.mode === "ff-only" || parsed.mode === "3-way")
              ) {
                return {
                  cached: {
                    landed: true,
                    workspace: wsId,
                    base,
                    mode: parsed.mode,
                    applied: parsed.applied === true,
                    recovered: parsed.recovered === true,
                    fromSha: String(parsed.fromSha ?? parsed.toSha),
                    toSha: parsed.toSha,
                    files: Array.isArray(parsed.files) ? (parsed.files as string[]) : [],
                    baseDeltaFiles: Array.isArray(parsed.baseDeltaFiles)
                      ? (parsed.baseDeltaFiles as string[])
                      : [],
                    patchId: typeof parsed.patchId === "string" ? parsed.patchId : null,
                    waivedRebase: parsed.waivedRebase === true,
                    landedRef:
                      typeof parsed.landedRef === "string" ? parsed.landedRef : parsed.toSha,
                  },
                  rev: mission.rev,
                  missionEpoch: mission.epoch,
                  wsId,
                  wsMode: "inherit",
                  wsTreeId: null,
                  wsBase: base,
                  wsPathRef: "",
                  repoPath: "",
                  missionKind: missionKindOf(mission),
                  ownedPaths: [],
                  nodePaths: [],
                  evidence: [],
                  intentPayload,
                  approval,
                  expectedDigest: digest,
                };
              }
              if (typeof parsed.intentTargetSha === "string" && parsed.intentTargetSha.length > 0) {
                recoveryExpectedTargetSha = parsed.intentTargetSha;
              }
              if (typeof parsed.pinnedTargetRef === "string" && parsed.pinnedTargetRef.length > 0) {
                pinnedTargetRef = parsed.pinnedTargetRef;
              }
            } catch {
              // Ignore malformed historical metadata
            }
          }

          const ws = tx
            .select()
            .from(swarmWorkspacesTable)
            .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, wsId)))
            .get();
          if (ws === undefined) {
            throw new SwarmDomainError({
              status: "invalid",
              code: "workspace-not-found",
              message: `Workspace "${wsId}" not found`,
            });
          }
          if (ws.base !== base) {
            throw new SwarmDomainError({
              status: "conflict",
              code: "base-mismatch",
              message: `Workspace base is "${ws.base}", expected "${base}"`,
            });
          }

          const rootWs = tx
            .select()
            .from(swarmWorkspacesTable)
            .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, "ws_root")))
            .get();
          const repoPath = rootWs?.pathRef ?? ws.pathRef;
          const wsMembers = tx
            .select()
            .from(swarmMembersTable)
            .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.workspace, wsId)))
            .all();
          const ownedPaths: string[] = [];
          const wsMemberNames = new Set(wsMembers.map((m) => m.name));
          for (const m of wsMembers) {
            try {
              const pol = JSON.parse(m.policy) as { ownedPaths?: unknown };
              if (Array.isArray(pol.ownedPaths)) {
                for (const p of pol.ownedPaths) {
                  if (typeof p === "string") ownedPaths.push(p);
                }
              }
            } catch {
              // Ignore malformed legacy policy
            }
          }
          const missionNodes = tx
            .select()
            .from(swarmNodesTable)
            .where(eq(swarmNodesTable.m, missionId))
            .all()
            .filter((n) => n.kind !== "coordination" && n.state !== "superseded" && n.state !== "dropped");
          const relevantNodes =
            wsMemberNames.size > 0
              ? missionNodes.filter((n) => n.owner !== null && wsMemberNames.has(n.owner))
              : missionNodes;
          const nodePaths = [...new Set(relevantNodes.flatMap((n) => JSON.parse(n.paths) as string[]))];
          const evidence = relevantNodes.flatMap((n) => JSON.parse(n.evidence) as EvidenceEntry[]);

          return {
            rev: mission.rev,
            missionEpoch: mission.epoch,
            wsId,
            wsMode: ws.mode as WorkspaceMode,
            wsTreeId: ws.treeId,
            wsBase: ws.base,
            wsPathRef: ws.pathRef,
            repoPath,
            missionKind: missionKindOf(mission),
            ownedPaths,
            nodePaths,
            evidence,
            intentPayload,
            approval,
            expectedDigest: digest,
            recoveryExpectedTargetSha,
            pinnedTargetRef,
          };
        });

        if (loaded.cached) {
          return { ...loaded.cached, rev: loaded.rev };
        }

        // Persist pre-mutation target HEAD and pinned target branch before touching Git.
        let targetRef = loaded.pinnedTargetRef;
        if (isGitWorktree(loaded.repoPath)) {
          if (targetRef === undefined) {
            const isBaseBranch =
              runGit(loaded.repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${loaded.wsBase}`], {
                allowFailure: true,
              }).exit === 0;
            if (isBaseBranch) {
              targetRef = loaded.wsBase;
            } else if (loaded.missionKind !== "survey") {
              // Refuse to invent a target branch from an unrelated checkout on a SHA-only base during recovery.
              // Initial `swarm.land` pins `pinnedTargetRef` inside Phase 1 when creating the intent.
              throw new SwarmDomainError({
                status: "conflict",
                code: "target-branch-required",
                message: `Landing against commit SHA base "${loaded.wsBase.slice(0, 12)}" requires an explicit pinned target branch`,
              });
            }
          }
          if (loaded.recoveryExpectedTargetSha === undefined) {
            const preHead = resolveGitCommit(loaded.repoPath, "HEAD");
            db.transaction((tx) => {
              const updated = tx
                .update(swarmCommandsTable)
                .set({
                  resultJson: JSON.stringify({
                    phase: "intent",
                    intentTargetSha: preHead,
                    ...(targetRef ? { pinnedTargetRef: targetRef } : {}),
                  }),
                })
                .where(
                  and(
                    eq(swarmCommandsTable.m, missionId),
                    eq(swarmCommandsTable.id, commandId),
                    eq(swarmCommandsTable.kind, "land"),
                    ...(isFenced
                      ? [
                          eq(swarmCommandsTable.state, "claimed"),
                          ...(expectedEpoch !== undefined
                            ? [eq(swarmCommandsTable.epoch, expectedEpoch)]
                            : []),
                          ...(expectedFence !== undefined
                            ? [eq(swarmCommandsTable.fence, expectedFence)]
                            : []),
                        ]
                      : []),
                  ),
                )
                .returning({ id: swarmCommandsTable.id })
                .get();
              if (!updated) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "stale-land",
                  message: "Failed to persist Swarm land intent: command no longer matches",
                });
              }
            });
          }
        }

        // Phase 2: Execute real Git landing / crash recovery outside SQLite write tx.
        let landResult;
        try {
          landResult = executeRealGitLand({
            repoPath: loaded.repoPath,
            worktreePath: loaded.wsPathRef,
            baseRef: loaded.wsBase,
            targetRef,
            expectedBase: loaded.wsBase,
            recoveryExpectedTargetSha: loaded.recoveryExpectedTargetSha,
            expectedDigest: loaded.expectedDigest,
            evidence: loaded.evidence,
            ownedPaths: loaded.ownedPaths,
            nodePaths: loaded.nodePaths,
            missionKind: loaded.missionKind,
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          db.transaction((tx) => {
            tx.update(swarmCommandsTable)
              .set({
                ...(markAcknowledged ? { state: "failed" } : {}),
                reason: reason.slice(0, 900),
              })
              .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, commandId)))
              .run();
          });
          throw err;
        }

        // Phase 3: Persist durable receipt & transition workspace to "landed" (zero double writes).
        return db.transaction((tx) => {
          const at = now();
          const mission = tx
            .select({ rev: swarmMissionsTable.rev, epoch: swarmMissionsTable.epoch })
            .from(swarmMissionsTable)
            .where(eq(swarmMissionsTable.id, missionId))
            .get()!;
          const receipt = {
            executedByHost: true as const,
            landedRef: landResult.toSha,
            approval: loaded.approval,
            mode: landResult.mode,
            applied: landResult.applied,
            recovered: landResult.recovered === true,
            fromSha: landResult.fromSha,
            toSha: landResult.toSha,
            sourceSha: landResult.sourceSha,
            files: landResult.files,
            baseDeltaFiles: landResult.baseDeltaFiles,
            patchId: landResult.patchId,
            waivedRebase: landResult.waivedRebase,
          };
          const fullPayload = { ...loaded.intentPayload, ...receipt };

          tx.update(swarmCommandsTable)
            .set({
              ...(markAcknowledged ? { state: "acknowledged" } : {}),
              payloadJson: JSON.stringify(fullPayload),
              resultJson: JSON.stringify(receipt),
              reason: null,
            })
            .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, commandId)))
            .run();

          const currentWs = tx
            .select({ state: swarmWorkspacesTable.state, landedRef: swarmWorkspacesTable.landedRef })
            .from(swarmWorkspacesTable)
            .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, loaded.wsId)))
            .get();

          let nextRev = mission.rev;
          if (currentWs?.state !== "landed" || currentWs.landedRef !== landResult.toSha) {
            nextRev = mission.rev + 1;
            tx.update(swarmWorkspacesTable)
              .set({ state: "landed", landedRef: landResult.toSha })
              .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, loaded.wsId)))
              .run();
            tx.update(swarmMissionsTable)
              .set({ rev: nextRev, updated: at, lastActivityAt: at })
              .where(eq(swarmMissionsTable.id, missionId))
              .run();
            emitSwarmRecord(
              tx,
              SwarmWorkspaceChanged,
              {
                v: 1,
                mission: missionId,
                rev: nextRev,
                at,
                actorId,
                epoch: mission.epoch,
                workspace: loaded.wsId,
                mode: loaded.wsMode,
                state: "landed",
                ...(loaded.wsTreeId ? { treeId: loaded.wsTreeId } : {}),
              },
              {
                mission: missionId,
                rev: nextRev,
                at,
                actorId,
                epoch: mission.epoch,
                sections: ["overview", "plan"],
                entityIds: [`workspace:${loaded.wsId}`],
                actionable: false,
              },
            );
          }

          return {
            landed: true as const,
            workspace: loaded.wsId,
            base: loaded.wsBase,
            mode: landResult.mode,
            applied: landResult.applied,
            recovered: landResult.recovered === true,
            fromSha: landResult.fromSha,
            toSha: landResult.toSha,
            files: landResult.files,
            baseDeltaFiles: landResult.baseDeltaFiles,
            patchId: landResult.patchId,
            waivedRebase: landResult.waivedRebase,
            landedRef: landResult.toSha,
            rev: nextRev,
          };
        });
      };

      const actions: Action<any, any>[] = [
        // 1. swarm.presets
        action(swarmPresets, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            resolveAndAuthorize(ctx, "presets");
            const filtered = input.profile
              ? presets.filter((p) => p.id === input.profile)
              : presets;
            return {
              items: filtered.map(({ policy: _p, ...view }) => view),
            };
          },
        }),

        // 2. swarm.preflight
        action(swarmPreflight, {
          effect: "read",
          recovery: "repeat",
          async run(input, ctx) {
            const { delegated } = launchActor(ctx, "preflight", input);
            const resolved = await resolveRootPin(input.rootPin, ctx);
            if (delegated) checkDevStartRoot(delegated, input.rootPin, input.profile ?? "standard", resolved);
            const models = await loadCatalog(ctx);
            const preset = presetsById.get(input.profile ?? "standard");
            const risks: string[] = [];
            const blocking: string[] = [];

            if (input.devStartRoot !== undefined) {
              const policy = options.devStart;
              if (!policy || input.devStartRoot !== realpathSync(resolved.local)) {
                blocking.push("DevStart is not enabled for this checkout");
              } else {
                try {
                  checkDevStartRoot(policy, input.rootPin, input.profile ?? "standard", resolved);
                } catch (error) {
                  if (!(error instanceof SwarmDeniedError)) throw error;
                  blocking.push("DevStart is not authorized for this root and profile");
                }
              }
            }
            if (preset === undefined) {
              blocking.push(`Unknown preset "${input.profile}"`);
            }
            const manifest = existsSync(resolved.local) ? captureDirectoryManifest(resolved.local) : {};
            const dirtyCount = Object.keys(manifest).length;

            let buildProfileSummary: { id: string; freeBytes?: number; ready: boolean } | null = null;
            if (preset?.buildProfileId) {
              const bp = buildProfiles.get(preset.buildProfileId);
              if (bp === undefined) {
                blocking.push(`Required 3A build profile "${preset.buildProfileId}" is not configured on host`);
              } else {
                try {
                  const v = buildProfiles.verifyProfile(bp);
                  buildProfileSummary = { id: bp.id, freeBytes: v.freeBytes, ready: true };
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  blocking.push(msg);
                  buildProfileSummary = { id: bp.id, ready: false };
                }
              }
            }

            if (models.length === 0) {
              blocking.push("No approved models available in catalog");
            }
            // Same approved-catalog gate as `swarm.launch`: the preset coordinator model must be approved.
            if (preset !== undefined) {
              try {
                const requested = preset.coordinatorModel ?? preset.policy.coordinatorModel ?? DEFAULT_MISSION_POLICY.coordinatorModel;
                if (input.autoStartCoordinator) await autonomousModel(api, models, requested, automaticSupervisor);
                else resolveApprovedModel(models, requested);
              } catch (err) {
                blocking.push(err instanceof Error ? err.message : String(err));
              }
            }
            const budget = input.budget ?? preset?.budget;

            return {
              resolved: {
                rootId: resolved.id,
                rev: resolved.rev,
                label: resolved.label,
                base: resolved.base,
                dirtyCount,
              },
              grants: delegated ? ["swarm.preflight", "swarm.launch", "swarm.status", "swarm.cancel"] : [
                "session.start",
                "session.turn-submit",
                "git.root.resolve",
                "git.worktree.create",
                "git.worktree.pin",
                "git.worktree.unpin",
                "git.worktree.cleanup",
                "swarm.*",
              ],
              models: filterCatalogByBudget(models, budget),
              buildProfile: buildProfileSummary,
              risks,
              blocking,
            };
          },
        }),

        // 3. swarm.launch
        action(swarmLaunch, {
          effect: "write",
          recovery: "repeat-with-key",
          async run(input, ctx) {
            const db = requireDb(api);
            const attached = input.coordinator === "current" ? currentSession(api.journal?.(), ctx.caller) : undefined;
            const member = attached && resolveSwarmActor(db, ctx.caller);
            if (attached && input.devStartRun !== undefined) {
              throw new SwarmDeniedError("dev-start-policy", "Access denied");
            }
            // Once attached, the same principal may replay only the exact launch that attached it.
            const { actor, delegated } = member?.kind === "member"
              ? { actor: member, delegated: undefined }
              : member && options.currentCoordinator
                ? { actor: member, delegated: options.currentCoordinator }
                : launchActor(ctx, "launch", input);
            if (input.autoStartCoordinator && !delegated && actor.kind !== "owner") {
              throw new SwarmDeniedError("coordinator-launch-denied", "Access denied");
            }
            if (input.cleanup === "always" && actor.kind !== "owner") {
              throw new SwarmDeniedError("owner-cleanup-only", "Force-removing worktrees requires owner authority");
            }
            if (attached && delegated) {
              checkDevStartRoot(delegated, input.rootPin, input.profile);
              if (input.cleanup || !attached.cwd) throw new SwarmDeniedError("session-scope", "Access denied");
            }
            const digest = canonicalDigest({
              rootPin: input.rootPin,
              profile: input.profile,
              ...(input.autoStartCoordinator ? { autoStartCoordinator: true } : {}),
              ...(attached ? { coordinator: "current" } : {}),
              goal: input.goal ?? null,
              goalRef: input.goalRef ?? null,
              policyRev: input.policyRev ?? null,
              budget: input.budget ?? null,
              ...(input.missionKind === undefined ? {} : { missionKind: input.missionKind }),
              cleanup: input.cleanup ?? null,
            });

            // Idempotency deduplication by (principal, key) BEFORE any side effects
            const getReservation = () => db.client.select().from(swarmLaunchKeysTable)
              .where(and(eq(swarmLaunchKeysTable.principal, actor.principalId), eq(swarmLaunchKeysTable.key, input.key))).get();
            const resume = (existingKey: typeof swarmLaunchKeysTable.$inferSelect) => {
              if (existingKey.digest !== digest) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "launch-key-conflict",
                  message: `Launch key "${input.key}" was already used with different parameters`,
                });
              }
              if (delegated && !attached) checkDevStartMission(api, delegated, actor.principalId, existingKey.m);
              return launches.result(existingKey);
            };
            const existingKey = getReservation();
            if (member?.kind === "member" && (member.role !== "coordinator" || member.mission !== existingKey?.m)) {
              throw new SwarmDeniedError("member-launch-denied", "Access denied");
            }
            if (existingKey) return resume(existingKey);

            const preset = presetsById.get(input.profile);
            if (preset === undefined) {
              throw new SwarmDomainError({
                status: "invalid",
                code: "unknown-preset",
                message: `Unknown Swarm preset "${input.profile}"`,
              });
            }

            // Mandatory 3A enforcement: if preset specifies a build profile, fail closed if invalid
            if (preset.buildProfileId) {
              const bp = buildProfiles.get(preset.buildProfileId);
              if (bp === undefined) {
                throw new SwarmDomainError({
                  status: "blocked",
                  code: "missing-3a-build-profile",
                  message: `Preset "${preset.id}" requires host build profile "${preset.buildProfileId}"`,
                });
              }
              buildProfiles.verifyProfile(bp);
            }

            const resolvedRoot = await resolveRootPin(input.rootPin, ctx);
            if (delegated) checkDevStartRoot(delegated, input.rootPin, input.profile, resolvedRoot);
            if (attached && (!attached.cwd || realpathSync(attached.cwd) !== realpathSync(resolvedRoot.local))) {
              throw new SwarmDeniedError("coordinator-cwd", "Coordinator session must be in the pinned checkout");
            }
            const at = now();

            // Resolve goal from inline goal, goalRef artifact, or preset defaultGoal
            let resolvedGoal: Goal;
            if (input.goalRef !== undefined) {
              const chunk = await artifacts.readTextChunk(db, {
                ref: input.goalRef,
                owner: actor.principalId,
                rootId: resolvedRoot.id,
                offset: 0,
                maxBytes: 8192,
              });
              resolvedGoal = { ...normalizeGoal(chunk.text), ref: input.goalRef };
            } else {
              resolvedGoal = normalizeGoal(input.goal, preset.defaultGoal);
            }

            const budget: MissionBudget | undefined = input.budget ?? preset.budget;
            const basePolicy: MissionPolicy = {
              ...DEFAULT_MISSION_POLICY,
              ...preset.policy,
              ...(preset.coordinatorModel ? { coordinatorModel: preset.coordinatorModel } : {}),
              ...(preset.allowedModels ? { allowedModels: preset.allowedModels } : {}),
              ...(preset.buildProfileId !== undefined ? { buildProfileId: preset.buildProfileId } : {}),
            };
            // Same approved-catalog gate as swarm.add / swarm.model; fails before any side effect.
            const launchCatalog = await loadCatalog(ctx);
            const coordinatorModel = input.autoStartCoordinator
              ? await autonomousModel(api, launchCatalog, basePolicy.coordinatorModel, automaticSupervisor)
              : resolveApprovedModel(launchCatalog, basePolicy.coordinatorModel);
            // The async root, artifact and catalog lookups can overlap another identical caller.
            // From this second lookup through the reservation transaction there is no await.
            if (attached && currentSession(api.journal?.(), ctx.caller).mark !== attached.mark) {
              throw new SwarmDeniedError("expired-session", "Access denied");
            }
            if (delegated && !attached &&
                devStartActor(api, options.devStart, ctx.caller, input.devStartRun)?.principalId !== actor.principalId) {
              throw new SwarmDeniedError("expired-dev-start", "Access denied");
            }
            const concurrent = getReservation();
            if (concurrent) return resume(concurrent);
            const launchTargetBranch = (() => {
              if (!isGitWorktree(resolvedRoot.local)) return undefined;
              const isBaseBranch =
                runGit(resolvedRoot.local, ["show-ref", "--verify", "--quiet", `refs/heads/${resolvedRoot.base}`], {
                  allowFailure: true,
                }).exit === 0;
              if (isBaseBranch) return resolvedRoot.base;
              return readGitCurrentBranch(resolvedRoot.local) ?? undefined;
            })();
            const policy: MissionPolicy = {
              ...basePolicy,
              coordinatorModel,
              cleanup: input.cleanup ?? basePolicy.cleanup ?? "on-land",
              ...(launchTargetBranch !== undefined ? { targetBranch: launchTargetBranch } : {}),
              ...(input.missionKind !== undefined
                ? { missionKind: input.missionKind }
                : basePolicy.missionKind !== undefined
                  ? { missionKind: basePolicy.missionKind }
                  : {}),
              ...(budget === undefined
                ? {}
                : {
                    budget,
                    // The budget sets the default concurrency cap; a preset may only lower it.
                    maxLiveMembers: Math.min(basePolicy.maxLiveMembers, BUDGET_MAX_LIVE_MEMBERS[budget]),
                  }),
            };
            const policyJson = JSON.stringify(policy);
            const policyHash = sha256Hex(policyJson);

            const missionId = makeSwarmId("m");
            const initialManifest = existsSync(resolvedRoot.local)
              ? captureDirectoryManifest(resolvedRoot.local)
              : {};

            db.transaction((tx) => {
              const goalArt =
                input.goalRef !== undefined
                  ? (artifacts.attachPrelaunchArtifactInTx(
                      tx,
                      input.goalRef,
                      missionId,
                      actor.principalId,
                      resolvedRoot.id,
                    ),
                    { ref: input.goalRef })
                  : artifacts.storeTextInTx(tx, {
                      mission: missionId,
                      owner: actor.principalId,
                      rootId: resolvedRoot.id,
                      purpose: "goal",
                      text: JSON.stringify(resolvedGoal, null, 2),
                      mime: "application/json",
                      now: at,
                    });

              const finalGoal: Goal = { ...resolvedGoal, ref: goalArt.ref };

              tx.insert(swarmMissionsTable)
                .values({
                  id: missionId,
                  rootId: resolvedRoot.id,
                  rootLabel: resolvedRoot.label,
                  rootPin: JSON.stringify(input.rootPin),
                  profile: preset.id,
                  goal: JSON.stringify(finalGoal),
                  policy: policyJson,
                  policyHash,
                  state: "running",
                  run: null,
                  epoch: 1,
                  rev: 1,
                  planRev: 0,
                  boardSeq: 0,
                  settledCommands: 0,
                  replayBytes: 0,
                  created: at,
                  updated: at,
                  nextTick: at + MONITOR_TICK_MS,
                  lastActivityAt: at,
                  summaryRef: null,
                  closingReason: null,
                })
                .run();

              tx.insert(swarmLaunchKeysTable)
                .values({
                  principal: actor.principalId,
                  key: input.key,
                  digest,
                  m: missionId,
                  authority: attached ? "attached" : delegated ? "dev/start" : actor.kind,
                  state: automaticSupervisor && api.actionMeta(workflowStart.name) ? "starting" : "manual",
                })
                .run();

              // Create root workspace (`inherit` mode, NEVER removed by Swarm!)
              createWorkspaceInTx({
                tx,
                missionId,
                id: "ws_root",
                physicalKey: `root:${resolvedRoot.id}`,
                mode: "inherit",
                rootPin: input.rootPin,
                base: resolvedRoot.base,
                treeId: null,
                pathRef: resolvedRoot.local,
                cacheId: policy.buildProfileId ?? null,
                holder: null,
                initialManifest,
                actorId: actor.principalId,
                epoch: 1,
                rev: 1,
                now: at,
              });

              // Default `main` channel
              tx.insert(swarmChannelsTable)
                .values({
                  m: missionId,
                  name: "main",
                  state: "active",
                  creator: actor.badge,
                  rev: 1,
                })
                .run();

              // Built-in coordinator member + generation 1 + reserved coordination node
              const coordId = makeSwarmId("mem");
              const coordStartKey = `${missionId}:${coordId}:g1`;
              tx.insert(swarmMembersTable)
                .values({
                  m: missionId,
                  id: coordId,
                  name: "coordinator",
                  role: "coordinator",
                  parent: null,
                  groupId: null,
                  model: JSON.stringify(policy.coordinatorModel),
                  gen: 1,
                  state: input.autoStartCoordinator ? "provisioning" : attached ? "working" : "waiting",
                  workspace: "ws_root",
                  policy: JSON.stringify({ ownedPaths: [], waitMode: "mentions", waitSince: 0, waitingOn: [] }),
                  wait: null,
                  reason: null,
                  lastPost: null,
                  lastActive: at,
                  rev: 1,
                })
                .run();

              tx.insert(swarmGenerationsTable)
                .values({
                  m: missionId,
                  member: coordId,
                  gen: 1,
                  isCurrent: 1,
                  startKey: coordStartKey,
                  ownsSession: attached ? 0 : 1,
                  session: attached?.session ?? null,
                  mark: attached?.mark ?? null,
                  model: JSON.stringify(policy.coordinatorModel),
                  status: attached ? "bound" : "reserved",
                  handoffMode: attached ? "native" : null,
                  bundleRef: null,
                  previous: null,
                  launched: attached ? at : null,
                  ended: null,
                })
                .run();

              tx.insert(swarmSubscriptionsTable)
                .values({
                  m: missionId,
                  channel: "main",
                  member: "coordinator",
                  fromSeq: 0,
                  toSeq: null,
                })
                .run();

              tx.insert(swarmNodesTable)
                .values({
                  m: missionId,
                  id: "__coord:coordinator",
                  thread: "__coordination",
                  title: "Coordination (coordinator)",
                  kind: "coordination",
                  estimate: null,
                  creditedRounds: 0,
                  state: "ready",
                  required: 0,
                  owner: "coordinator",
                  reviewer: null,
                  paths: "[]",
                  criteria: "[]",
                  waits: "[]",
                  evidence: "[]",
                  digest: null,
                  rev: 1,
                })
                .run();

              tx.insert(swarmPlansTable)
                .values({
                  m: missionId,
                  rev: 0,
                  baseRev: 0,
                  patch: "[]",
                  author: actor.badge,
                  reason: "Initial mission creation",
                  baseline: JSON.stringify({ baselineSpan: null, nodeCount: 0 }),
                  at,
                })
                .run();

              emitSwarmRecord(
                tx,
                SwarmCreated,
                {
                  v: 1,
                  mission: missionId,
                  rev: 1,
                  at,
                  actorId: actor.principalId,
                  epoch: 1,
                  rootId: resolvedRoot.id,
                  profile: preset.id,
                  goalRef: goalArt.ref,
                },
                {
                  mission: missionId,
                  rev: 1,
                  at,
                  actorId: actor.principalId,
                  epoch: 1,
                  sections: ["overview", "roster", "board", "plan"],
                  entityIds: [missionId],
                  actionable: true,
                },
              );

              if (attached) {
                tx.emit(SwarmGenerationBound, {
                  v: 1, mission: missionId, rev: 1, at, actorId: actor.principalId, epoch: 1,
                  member: "coordinator", gen: 1, session: attached.session, model: coordinatorModel,
                });
              }
              if (input.autoStartCoordinator) {
                enqueueCommandInTx({
                  tx, artifacts, missionId,
                  actor: { kind: "internal", principalId: "handler:swarm/startup", badge: "system" },
                  key: "coordinator:g1", kind: "provision", member: "coordinator", gen: 1,
                  payload: {
                    memberId: coordId, memberName: "coordinator", role: "coordinator", model: coordinatorModel,
                    workspaceId: "ws_root", workspaceMode: "inherit", missionWorkspaceMode: policy.defaultWorkspaceMode,
                    cwd: resolvedRoot.local,
                    visibleActions: visibleActionsForRole("coordinator"), startKey: coordStartKey,
                    briefText: [finalGoal.title, finalGoal.line, finalGoal.details]
                      .filter((part, index, parts) => part && parts.indexOf(part) === index).join("\n"),
                  },
                  now: at,
                });
              }
              emitMissionRollupInTx({
                tx,
                db,
                missionId,
                actorId: actor.principalId,
                now: at,
              });
            });

            return launches.result(getReservation()!, true);
          },
        }),

        // 4. swarm.list
        action(swarmList, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, actor } = resolveAndAuthorize(ctx, "list");
            return listMissions({
              db,
              actor,
              states: input.states,
              projectId: input.projectId,
              cursor: input.cursor,
              limit: input.limit,
              now: now(),
            });
          },
        }),

        // 5. swarm.snapshot
        action(swarmSnapshot, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "snapshot", { mission: input.mission });
            return buildMissionSnapshot(db, missionId, now(), input.detail ?? "compact");
          },
        }),

        // 6. swarm.changes
        action(swarmChanges, {
          effect: "read",
          recovery: "repeat",
          async run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "changes", { mission: input.mission });
            const mission = ensureMissionExists(db, missionId);
            const proj = db.client
              .select()
              .from(swarmProjectionTable)
              .where(eq(swarmProjectionTable.source, "journal"))
              .get();
            const journalSeq = proj?.journalSeq ?? 0;
            const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, input.limit ?? DEFAULT_PAGE_LIMIT));

            const items: Array<{
              rev: number;
              journalSeq: number;
              type: string;
              sections: string[];
              entityIds: string[];
              at: number;
            }> = [];
            const reader = api.journal?.();
            if (reader !== undefined) {
              const recs = reader.since(
                (input.afterJournalSeq ?? 0) as never,
                ["swarm.changed" as never, "swarm.telemetry" as never],
                limit * 4,
              );
              for (const r of recs) {
                const d = r.data as {
                  mission?: string;
                  rev?: number;
                  sections?: string[];
                  entityIds?: string[];
                  dirtyIds?: string[];
                };
                if (d.mission !== missionId) continue;
                if (input.afterRev !== undefined && (d.rev ?? 0) <= input.afterRev) continue;
                items.push({
                  rev: d.rev ?? mission.rev,
                  journalSeq: Number(r.seq),
                  type: String(r.type),
                  sections: d.sections ?? (r.type === "swarm.telemetry" ? ["metrics"] : ["overview"]),
                  entityIds: d.entityIds ?? d.dirtyIds ?? [],
                  at: Number(r.at),
                });
                if (items.length >= limit) break;
              }
            }

            return {
              mission: missionId,
              rev: mission.rev,
              journalSeq,
              refreshRequired: false,
              items,
            };
          },
        }),

        // 7. swarm.command.get
        action(swarmCommandGet, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "command.get", {
              mission: input.mission,
            });
            return getCommandView({ db, missionId, commandId: input.command, actor });
          },
        }),

        // 8. swarm.pause
        action(swarmPause, {
          effect: "write",
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "pause", { mission: input.mission });
            return db.transaction((tx) => {
              const m = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get()!;
              const prevState = m.state as MissionState;
              if (TERMINAL_MISSION_STATES.has(prevState) || prevState === "closing") {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "mission-not-pausable",
                  message: `Cannot pause mission in state "${prevState}"`,
                  currentRev: m.rev,
                });
              }
              const cmd = enqueueCommandInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                kind: "pause",
                payload: { reason: input.reason, interrupt: input.interrupt === true },
                now: now(),
                sections: ["overview"],
                entityIds: [missionId],
              });
              if (!cmd.duplicate && prevState !== "paused") {
                tx.update(swarmMissionsTable)
                  .set({ state: "paused", nextTick: null, updated: now() })
                  .where(eq(swarmMissionsTable.id, missionId))
                  .run();
                tx.emit(SwarmStateChanged, {
                  v: 1,
                  mission: missionId,
                  rev: cmd.rev,
                  at: now(),
                  actorId: actor.principalId,
                  commandId: cmd.command,
                  epoch: m.epoch,
                  from: prevState,
                  to: "paused",
                  reason: input.reason,
                });
                emitMissionRollupInTx({ tx, db, missionId, actorId: actor.principalId, now: now() });
                // Wake any sleeping bound members who accumulated pending mentions while paused.
                const waitingMembers = tx
                  .select()
                  .from(swarmMembersTable)
                  .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.state, "waiting")))
                  .all();
                let finalRev = cmd.rev;
                for (const wm of waitingMembers) {
                  const woke = enqueueWakeForMemberInTx({
                    tx,
                    artifacts,
                    missionId,
                    member: wm,
                    actorId: "handler:swarm/resume",
                    now: now(),
                  });
                  if (woke !== null) finalRev = woke.rev;
                }
                return { mission: cmd.mission, command: cmd.command, state: cmd.state, rev: finalRev };
              }
              return { mission: cmd.mission, command: cmd.command, state: cmd.state, rev: cmd.rev };
            });
          },
        }),

        // 9. swarm.resume
        action(swarmResume, {
          effect: "write",
          recovery: "repeat-with-key",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "resume", { mission: input.mission });

            if (input.member !== undefined) {
              if (actor.kind !== "owner") {
                throw new SwarmDeniedError("owner-only", "Only the owner may explicitly resume a member");
              }
              if (input.coordinatorModel !== undefined) {
                throw new SwarmDomainError({
                  status: "invalid",
                  code: "invalid-member-resume",
                  message: "coordinatorModel cannot be set when resuming a single member",
                });
              }
              const targetName = input.member;
              const memberResumePayload: Record<string, unknown> = {
                reason: input.reason,
                member: targetName,
              };
              const memberResumeDigest = canonicalDigest({
                kind: "resume",
                member: null,
                gen: null,
                payload: memberResumePayload,
              });
              const existingMemberCmd = db.client
                .select()
                .from(swarmCommandsTable)
                .where(
                  and(
                    eq(swarmCommandsTable.m, missionId),
                    eq(swarmCommandsTable.actor, actor.principalId),
                    eq(swarmCommandsTable.key, input.key),
                  ),
                )
                .get();
              if (existingMemberCmd !== undefined) {
                const cur = ensureMissionExists(db, missionId);
                if (existingMemberCmd.digest !== memberResumeDigest) {
                  throw new SwarmDomainError({
                    status: "conflict",
                    code: "idempotency-conflict",
                    message: `Command key "${input.key}" already used with a different payload`,
                    currentRev: cur.rev,
                  });
                }
                return {
                  mission: missionId,
                  command: existingMemberCmd.id,
                  state: existingMemberCmd.state as CommandState,
                  rev: cur.rev,
                  ...(cur.run ? { run: cur.run } : {}),
                  epoch: cur.epoch,
                };
              }

              return db.transaction((tx) => {
                const m = tx
                  .select()
                  .from(swarmMissionsTable)
                  .where(eq(swarmMissionsTable.id, missionId))
                  .get()!;
                if (m.state !== "running") {
                  throw new SwarmDomainError({
                    status: "conflict",
                    code: "mission-not-running",
                    message: `Resume the mission before resuming member "${targetName}" (current mission state: "${m.state}")`,
                    currentRev: m.rev,
                  });
                }
                const target = tx
                  .select()
                  .from(swarmMembersTable)
                  .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, targetName)))
                  .get();
                if (target === undefined) {
                  throw new SwarmDomainError({
                    status: "invalid",
                    code: "member-not-found",
                    message: `Member "${targetName}" not found`,
                  });
                }
                if (target.state === "killed" || target.state === "retiring") {
                  throw new SwarmDomainError({
                    status: "conflict",
                    code: "member-killed",
                    message: `Member "${targetName}" is ${target.state} and cannot be resumed`,
                    currentRev: m.rev,
                  });
                }
                const at = now();
                const cmd = enqueueCommandInTx({
                  tx,
                  artifacts,
                  missionId,
                  actor,
                  key: input.key,
                  expectedRev: input.expectedRev,
                  kind: "resume",
                  payload: memberResumePayload,
                  now: at,
                  sections: ["roster", "overview"],
                  entityIds: [`member:${target.name}`],
                });
                let finalRev = cmd.rev;
                const reactivatedWorkspaces: string[] = [];
                if (target.state === "stopped" || target.state === "blocked") {
                  const revived = reviveStoppedMemberInTx({
                    tx,
                    artifacts,
                    missionId,
                    member: target,
                    actor,
                    key: `resume-member:${cmd.command}:g${target.gen + 1}`,
                    now: at,
                    recoveryNote: input.reason,
                    allowStoppedByUser: true,
                  });
                  if (revived === null) {
                    throw new SwarmDomainError({
                      status: "conflict",
                      code: "member-not-resumable",
                      message: `Member "${targetName}" cannot be resumed right now`,
                      currentRev: m.rev,
                    });
                  }
                  finalRev = revived.rev;
                  if (revived.reactivatedWorkspace) {
                    reactivatedWorkspaces.push(revived.reactivatedWorkspace);
                  }
                } else if (isMemberStoppedByUser(target)) {
                  clearStoppedByUserInTx(tx, missionId, target.name);
                  const refreshed = tx
                    .select()
                    .from(swarmMembersTable)
                    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, target.id)))
                    .get()!;
                  const woke = enqueueWakeForMemberInTx({
                    tx,
                    artifacts,
                    missionId,
                    member: refreshed,
                    actorId: actor.principalId,
                    now: at,
                  });
                  if (woke !== null) finalRev = woke.rev;
                } else {
                  throw new SwarmDomainError({
                    status: "conflict",
                    code: "member-not-resumable",
                    message: `Member "${targetName}" is not stopped or blocked (current state: "${target.state}")`,
                    currentRev: m.rev,
                  });
                }
                return {
                  mission: cmd.mission,
                  command: cmd.command,
                  state: cmd.state,
                  rev: finalRev,
                  epoch: m.epoch,
                  ...(m.run ? { run: m.run } : {}),
                  ...(reactivatedWorkspaces.length > 0 ? { reactivatedWorkspaces } : {}),
                };
              });
            }

            const resumePayload: Record<string, unknown> = {
              reason: input.reason,
              ...(input.coordinatorModel === undefined ? {} : { coordinatorModel: input.coordinatorModel }),
            };
            const resumeDigest = canonicalDigest({
              kind: "resume",
              member: null,
              gen: null,
              payload: resumePayload,
            });

            // Check idempotent repeat BEFORE validating current mission state so retries after a
            // successful transition to "running" still return the original acknowledgement cleanly.
            const existingCmd = db.client
              .select()
              .from(swarmCommandsTable)
              .where(
                and(
                  eq(swarmCommandsTable.m, missionId),
                  eq(swarmCommandsTable.actor, actor.principalId),
                  eq(swarmCommandsTable.key, input.key),
                ),
              )
              .get();
            if (existingCmd !== undefined) {
              const cur = ensureMissionExists(db, missionId);
              if (existingCmd.digest !== resumeDigest) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "idempotency-conflict",
                  message: `Command key "${input.key}" already used with a different payload`,
                  currentRev: cur.rev,
                });
              }
              const lk = db.client
                .select()
                .from(swarmLaunchKeysTable)
                .where(eq(swarmLaunchKeysTable.m, missionId))
                .get();
              if (
                lk &&
                lk.state === "starting" &&
                cur.run === null &&
                automaticSupervisor &&
                api.actionMeta(workflowStart.name)
              ) {
                const started = await launches.result(lk, true);
                return {
                  mission: missionId,
                  command: existingCmd.id,
                  state: existingCmd.state as CommandState,
                  rev: started.rev,
                  ...("run" in started ? { run: started.run } : {}),
                  epoch: cur.epoch,
                };
              }
              return {
                mission: missionId,
                command: existingCmd.id,
                state: existingCmd.state as CommandState,
                rev: cur.rev,
                ...(cur.run ? { run: cur.run } : {}),
                epoch: cur.epoch,
              };
            }

            const initialMission = ensureMissionExists(db, missionId);
            const initialState = initialMission.state as MissionState;
            if (initialState !== "paused" && initialState !== "failed") {
              throw new SwarmDomainError({
                status: "conflict",
                code: "mission-not-resumable",
                message: `Only paused or failed missions can be resumed (current state: "${initialState}")`,
                currentRev: initialMission.rev,
              });
            }

            const policy = {
              ...DEFAULT_MISSION_POLICY,
              ...(JSON.parse(initialMission.policy) as Partial<MissionPolicy>),
            };
            const existingLaunchKey = db.client
              .select()
              .from(swarmLaunchKeysTable)
              .where(eq(swarmLaunchKeysTable.m, missionId))
              .get();
            const existingCoordinator = db.client
              .select()
              .from(swarmMembersTable)
              .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "coordinator")))
              .get();

            const supervisorEnabledForMission =
              automaticSupervisor &&
              api.actionMeta(workflowStart.name) !== undefined &&
              existingLaunchKey?.state !== "manual";
            const willLaunchSupervisor = initialState === "failed" && supervisorEnabledForMission;

            let approvedCoordinatorModel: ModelSpec | undefined;
            if (initialState === "failed") {
              const rootWs = db.client
                .select()
                .from(swarmWorkspacesTable)
                .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, "ws_root")))
                .get();
              if (!rootWs?.pathRef || !existsSync(rootWs.pathRef)) {
                throw new SwarmDomainError({
                  status: "unavailable",
                  code: "root-workspace-missing",
                  message: "Mission root workspace directory no longer exists on disk",
                });
              }
              const requestedModel: ModelSpec =
                input.coordinatorModel ??
                (existingCoordinator
                  ? (JSON.parse(existingCoordinator.model) as ModelSpec)
                  : policy.coordinatorModel);
              if (!modelAllowedByPolicy(policy.allowedModels, requestedModel)) {
                throw new SwarmDeniedError(
                  "model-not-allowed",
                  `Model "${requestedModel.model}" on "${requestedModel.harness}" is outside allowed mission policy`,
                );
              }
              const catalog = await loadCatalog(ctx);
              approvedCoordinatorModel = willLaunchSupervisor
                ? await autonomousModel(api, catalog, requestedModel, automaticSupervisor)
                : resolveApprovedModel(catalog, requestedModel);
            } else if (input.coordinatorModel !== undefined) {
              if (!modelAllowedByPolicy(policy.allowedModels, input.coordinatorModel)) {
                throw new SwarmDeniedError(
                  "model-not-allowed",
                  `Model "${input.coordinatorModel.model}" on "${input.coordinatorModel.harness}" is outside allowed mission policy`,
                );
              }
              const catalog = await loadCatalog(ctx);
              const coordNeedsReprovision =
                existingCoordinator !== undefined &&
                (existingCoordinator.state === "stopped" || existingCoordinator.state === "blocked");
              approvedCoordinatorModel =
                coordNeedsReprovision && supervisorEnabledForMission
                  ? await autonomousModel(api, catalog, input.coordinatorModel, automaticSupervisor)
                  : resolveApprovedModel(catalog, input.coordinatorModel);
            }

            const txResult = db.transaction((tx) => {
              const m = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get()!;
              const prevState = m.state as MissionState;
              if (prevState !== "paused" && prevState !== "failed") {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "mission-not-resumable",
                  message: `Only paused or failed missions can be resumed (current state: "${prevState}")`,
                  currentRev: m.rev,
                });
              }

              const at = now();

              if (prevState === "paused") {
                const cmd = enqueueCommandInTx({
                  tx,
                  artifacts,
                  missionId,
                  actor,
                  key: input.key,
                  expectedRev: input.expectedRev,
                  kind: "resume",
                  payload: resumePayload,
                  now: at,
                  sections: ["overview"],
                  entityIds: [missionId],
                });
                if (cmd.duplicate) {
                  return {
                    mission: cmd.mission,
                    command: cmd.command,
                    state: cmd.state,
                    rev: cmd.rev,
                    epoch: m.epoch,
                    run: m.run ?? undefined,
                    priorRunToCancel: null as string | null,
                    launchSupervisor: false,
                    reactivatedWorkspaces: [] as string[],
                  };
                }

                tx.update(swarmMissionsTable)
                  .set({ state: "running", nextTick: at + MONITOR_TICK_MS, updated: at, lastActivityAt: at })
                  .where(eq(swarmMissionsTable.id, missionId))
                  .run();
                tx.emit(SwarmStateChanged, {
                  v: 1,
                  mission: missionId,
                  rev: cmd.rev,
                  at,
                  actorId: actor.principalId,
                  commandId: cmd.command,
                  epoch: m.epoch,
                  from: prevState,
                  to: "running",
                  reason: input.reason,
                });

                let finalRev = cmd.rev;
                const reactivatedWorkspaces: string[] = [];

                const coord = tx
                  .select()
                  .from(swarmMembersTable)
                  .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "coordinator")))
                  .get();
                if (coord !== undefined && (coord.state === "stopped" || coord.state === "blocked")) {
                  const recoveryNote = buildCoordinatorRecoveryNoteInTx({
                    tx,
                    missionId,
                    previousState: prevState,
                    previousReason: coord.reason,
                    resumeReason: input.reason,
                  });
                  const revived = reviveStoppedMemberInTx({
                    tx,
                    artifacts,
                    missionId,
                    member: coord,
                    actor: { kind: "internal", principalId: "handler:swarm/resume", badge: "system" },
                    key: `resume-coord:${cmd.command}:g${coord.gen + 1}`,
                    now: at,
                    modelOverride: approvedCoordinatorModel,
                    recoveryNote,
                  });
                  if (revived !== null) {
                    finalRev = revived.rev;
                    if (revived.reactivatedWorkspace) {
                      reactivatedWorkspaces.push(revived.reactivatedWorkspace);
                    }
                  }
                } else if (coord !== undefined && approvedCoordinatorModel !== undefined) {
                  const switched = requestModelSwitchInTx({
                    tx,
                    artifacts,
                    missionId,
                    actor,
                    key: `resume-model:${cmd.command}:g${coord.gen}`,
                    memberName: coord.name,
                    expectedGen: coord.gen,
                    to: approvedCoordinatorModel,
                    catalog: [
                      {
                        harness: approvedCoordinatorModel.harness,
                        model: approvedCoordinatorModel.model,
                        displayName: approvedCoordinatorModel.model,
                        efforts: approvedCoordinatorModel.effort ? [approvedCoordinatorModel.effort] : ["medium"],
                        supportsMcp: true,
                        supportsResume: true,
                        supportsLiveSteer: false,
                        recommendedRoles: ["coordinator"],
                        ...(approvedCoordinatorModel.sessionProfile === undefined
                          ? {}
                          : { sessionProfile: approvedCoordinatorModel.sessionProfile }),
                        ...(approvedCoordinatorModel.mode === undefined
                          ? {}
                          : { mode: approvedCoordinatorModel.mode }),
                        ...(approvedCoordinatorModel.vendor === undefined
                          ? {}
                          : { vendor: approvedCoordinatorModel.vendor }),
                        ...(approvedCoordinatorModel.options === undefined
                          ? {}
                          : { options: approvedCoordinatorModel.options }),
                      },
                    ],
                    now: at,
                  });
                  finalRev = switched.rev;
                }

                // Wake any sleeping bound members who accumulated pending mentions while paused.
                const waitingMembers = tx
                  .select()
                  .from(swarmMembersTable)
                  .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.state, "waiting")))
                  .all();
                for (const wm of waitingMembers) {
                  const woke = enqueueWakeForMemberInTx({
                    tx,
                    artifacts,
                    missionId,
                    member: wm,
                    actorId: "handler:swarm/resume",
                    now: at,
                  });
                  if (woke !== null) finalRev = woke.rev;
                }

                emitMissionRollupInTx({ tx, db, missionId, actorId: actor.principalId, now: at });

                return {
                  mission: cmd.mission,
                  command: cmd.command,
                  state: cmd.state,
                  rev: finalRev,
                  epoch: m.epoch,
                  run: m.run ?? undefined,
                  priorRunToCancel: null as string | null,
                  launchSupervisor: false,
                  reactivatedWorkspaces,
                };
              }

              // Failed mission recovery path: preserve mission ID, board, DAG, roster, and retained worktrees.
              const allMembers = tx
                .select()
                .from(swarmMembersTable)
                .where(eq(swarmMembersTable.m, missionId))
                .all();
              const survivingMembers = allMembers.filter(
                (mem) => mem.state !== "killed" && mem.state !== "retiring",
              );
              const allWorkspaces = tx
                .select()
                .from(swarmWorkspacesTable)
                .where(eq(swarmWorkspacesTable.m, missionId))
                .all();
              const wsById = new Map(allWorkspaces.map((w) => [w.id, w]));

              // 1. Re-acquire area ownership claims for surviving members BEFORE mutating mission state.
              for (const mem of survivingMembers) {
                const memPolicy = JSON.parse(mem.policy) as { ownedPaths?: string[] };
                const ownedPaths = Array.isArray(memPolicy.ownedPaths) ? memPolicy.ownedPaths : [];
                const ws = wsById.get(mem.workspace);
                if (ownedPaths.length > 0 && ws !== undefined) {
                  reserveOwnershipClaimsInTx({
                    tx,
                    resource: ws.physicalKey,
                    missionId,
                    nodeId: `__member:${mem.name}`,
                    memberName: mem.name,
                    paths: ownedPaths,
                    mode: "write",
                    actorId: actor.principalId,
                    now: at,
                  });
                }
              }

              // Also re-acquire node-level write claims for unfinished claimed/running work nodes.
              const activeNodes = tx
                .select()
                .from(swarmNodesTable)
                .where(
                  and(
                    eq(swarmNodesTable.m, missionId),
                    inArray(swarmNodesTable.state, ["claimed", "running"]),
                  ),
                )
                .all();
              const memberByName = new Map(survivingMembers.map((mem) => [mem.name, mem]));
              for (const node of activeNodes) {
                if (!node.owner) continue;
                const ownerMem = memberByName.get(node.owner);
                const ws = ownerMem ? wsById.get(ownerMem.workspace) : undefined;
                const nodePaths = JSON.parse(node.paths) as string[];
                if (ownerMem && ws && Array.isArray(nodePaths) && nodePaths.length > 0) {
                  reserveOwnershipClaimsInTx({
                    tx,
                    resource: ws.physicalKey,
                    missionId,
                    nodeId: node.id,
                    memberName: ownerMem.name,
                    paths: nodePaths,
                    mode: "write",
                    actorId: actor.principalId,
                    now: at,
                  });
                }
              }

              // 2. Reactivate retained workspaces referenced by surviving members when still on disk.
              const survivingWsIds = new Set(survivingMembers.map((mem) => mem.workspace));
              const reactivatedWorkspaces: string[] = [];
              const nextEpoch = m.epoch + 1;
              for (const ws of allWorkspaces) {
                if (
                  ws.mode !== "inherit" &&
                  survivingWsIds.has(ws.id) &&
                  (ws.state === "retained" || ws.state === "dirty-retained") &&
                  ws.pathRef.length > 0 &&
                  existsSync(ws.pathRef)
                ) {
                  tx.update(swarmWorkspacesTable)
                    .set({ state: "active" })
                    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, ws.id)))
                    .run();
                  emitSwarmRecord(
                    tx,
                    SwarmWorkspaceChanged,
                    {
                      v: 1,
                      mission: missionId,
                      rev: m.rev,
                      at,
                      actorId: actor.principalId,
                      epoch: nextEpoch,
                      workspace: ws.id,
                      mode: ws.mode as WorkspaceMode,
                      state: "active",
                      ...(ws.treeId ? { treeId: ws.treeId } : {}),
                    },
                    {
                      mission: missionId,
                      rev: m.rev,
                      at,
                      actorId: actor.principalId,
                      epoch: nextEpoch,
                      sections: ["roster", "overview"],
                      entityIds: [`workspace:${ws.id}`],
                      actionable: false,
                    },
                  );
                  reactivatedWorkspaces.push(ws.treeId ?? ws.id);
                }
              }

              // 3. Advance mission epoch and clear terminal closing state (keeping rev intact for CAS).
              const priorRun = m.run;
              const priorClosingReason = m.closingReason;
              tx.update(swarmRunsTable)
                .set({ state: "superseded" })
                .where(and(eq(swarmRunsTable.m, missionId), eq(swarmRunsTable.state, "active")))
                .run();

              tx.update(swarmMissionsTable)
                .set({
                  state: "running",
                  epoch: nextEpoch,
                  run: null,
                  closingReason: null,
                  summaryRef: null,
                  settledCommands: 0,
                  replayBytes: 0,
                  nextTick: at + MONITOR_TICK_MS,
                  updated: at,
                  lastActivityAt: at,
                })
                .where(eq(swarmMissionsTable.id, missionId))
                .run();

              const lk = tx
                .select()
                .from(swarmLaunchKeysTable)
                .where(eq(swarmLaunchKeysTable.m, missionId))
                .get();
              if (lk !== undefined) {
                tx.update(swarmLaunchKeysTable)
                  .set({
                    state: willLaunchSupervisor ? "starting" : "manual",
                    shutdown: null,
                    ...(actor.kind === "owner" ? { authority: "owner" } : {}),
                  })
                  .where(eq(swarmLaunchKeysTable.m, missionId))
                  .run();
              } else {
                tx.insert(swarmLaunchKeysTable)
                  .values({
                    principal: actor.principalId,
                    key: `resume:${missionId}:${nextEpoch}`,
                    digest: resumeDigest,
                    m: missionId,
                    authority: actor.kind === "owner" ? "owner" : actor.kind,
                    state: willLaunchSupervisor ? "starting" : "manual",
                    shutdown: null,
                  })
                  .run();
              }

              // 4. Enqueue resume command (enforcing expectedRev CAS) & emit SwarmStateChanged.
              const cmd = enqueueCommandInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                kind: "resume",
                payload: resumePayload,
                now: at,
                sections: ["overview", "roster"],
                entityIds: [missionId],
              });

              emitSwarmRecord(
                tx,
                SwarmStateChanged,
                {
                  v: 1,
                  mission: missionId,
                  rev: cmd.rev,
                  at,
                  actorId: actor.principalId,
                  commandId: cmd.command,
                  epoch: nextEpoch,
                  from: prevState,
                  to: "running",
                  reason: input.reason,
                },
                {
                  mission: missionId,
                  rev: cmd.rev,
                  at,
                  actorId: actor.principalId,
                  commandId: cmd.command,
                  epoch: nextEpoch,
                  sections: ["overview", "roster"],
                  entityIds: [missionId],
                  actionable: true,
                },
              );

              // 5. Re-provision coordinator into generation g + 1 with a full recovery summary.
              let finalRev = cmd.rev;
              const coord = tx
                .select()
                .from(swarmMembersTable)
                .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "coordinator")))
                .get();
              if (coord !== undefined && (coord.state === "stopped" || coord.state === "blocked")) {
                const recoveryNote = buildCoordinatorRecoveryNoteInTx({
                  tx,
                  missionId,
                  previousState: prevState,
                  previousReason: priorClosingReason ?? coord.reason,
                  resumeReason: input.reason,
                });
                const revived = reviveStoppedMemberInTx({
                  tx,
                  artifacts,
                  missionId,
                  member: coord,
                  actor: { kind: "internal", principalId: "handler:swarm/resume", badge: "system" },
                  key: `resume-coord:${cmd.command}:g${coord.gen + 1}`,
                  now: at,
                  modelOverride: approvedCoordinatorModel,
                  recoveryNote,
                });
                if (revived !== null) {
                  finalRev = revived.rev;
                  if (revived.reactivatedWorkspace) {
                    reactivatedWorkspaces.push(revived.reactivatedWorkspace);
                  }
                }
              }

              emitMissionRollupInTx({ tx, db, missionId, actorId: actor.principalId, now: at });

              return {
                mission: cmd.mission,
                command: cmd.command,
                state: cmd.state,
                rev: finalRev,
                epoch: nextEpoch,
                run: undefined as string | undefined,
                priorRunToCancel: priorRun,
                launchSupervisor: willLaunchSupervisor,
                reactivatedWorkspaces,
              };
            });

            // Best-effort cancel any lingering supervisor run from the superseded failed epoch.
            if (txResult.priorRunToCancel && api.actionMeta(workflowCancel.name)) {
              try {
                await api.call(workflowCancel, { run: txResult.priorRunToCancel });
              } catch {
                // Old supervisor run may already have finished or been cancelled.
              }
            }

            if (txResult.launchSupervisor) {
              const lk = db.client
                .select()
                .from(swarmLaunchKeysTable)
                .where(eq(swarmLaunchKeysTable.m, missionId))
                .get()!;
              const launched = await launches.result(lk, true);
              return {
                mission: txResult.mission,
                command: txResult.command,
                state: txResult.state,
                rev: launched.rev,
                ...("run" in launched ? { run: launched.run } : {}),
                epoch: txResult.epoch,
                ...(txResult.reactivatedWorkspaces.length > 0
                  ? { reactivatedWorkspaces: txResult.reactivatedWorkspaces }
                  : {}),
              };
            }

            return {
              mission: txResult.mission,
              command: txResult.command,
              state: txResult.state,
              rev: txResult.rev,
              ...(txResult.run ? { run: txResult.run } : {}),
              epoch: txResult.epoch,
              ...(txResult.reactivatedWorkspaces.length > 0
                ? { reactivatedWorkspaces: txResult.reactivatedWorkspaces }
                : {}),
            };
          },
        }),

        // 10. swarm.cancel
        action(swarmCancel, {
          effect: "write",
          destructive: true,
          recovery: "repeat-with-key",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "cancel", { mission: input.mission });
            if (input.cleanup === "always" && actor.kind !== "owner") {
              throw new SwarmDeniedError("owner-cleanup-only", "Force-removing worktrees requires owner authority");
            }
            if (input.cleanup && devStartActor(api, options.devStart, ctx.caller)) {
              throw new SwarmDeniedError("dev-start-cleanup", "Access denied");
            }
            const ack = db.transaction((tx) =>
              enqueueCommandInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                kind: "cancel",
                payload: {
                  reason: input.reason,
                  ...(input.cleanup === undefined ? {} : { cleanup: input.cleanup }),
                },
                now: now(),
                sections: ["overview", "roster"],
                entityIds: [missionId],
              }),
            );
            let removedWorktrees: string[] | undefined;
            if (!ack.duplicate) {
              const cleanupRes = await runMissionCleanup({
                api,
                artifacts,
                missionId,
                targetOutcome: "cancelled",
                reason: input.reason,
                actorId: actor.principalId,
                cleanup: input.cleanup,
                now,
              });
              removedWorktrees = cleanupRes.removedWorktrees;
            }
            const refreshed = ensureMissionExists(db, missionId);
            return {
              mission: missionId,
              command: ack.command,
              state: refreshed.state === "cancelled" ? ("acknowledged" as const) : ack.state,
              rev: refreshed.rev,
              ...(removedWorktrees === undefined ? {} : { removedWorktrees }),
            };
          },
        }),

        // 11. swarm.cleanup
        action(swarmCleanup, {
          effect: "write",
          recovery: "repeat-with-key",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "cleanup", { mission: input.mission });
            const ack = db.transaction((tx) =>
              enqueueCommandInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                kind: "cleanup",
                payload: {
                  reason: input.reason,
                  ...(input.cleanup === undefined ? {} : { cleanup: input.cleanup }),
                },
                now: now(),
                sections: ["overview"],
                entityIds: [missionId],
              }),
            );
            let removedWorktrees: string[] | undefined;
            if (!ack.duplicate) {
              const cleanupRes = await runMissionCleanup({
                api,
                artifacts,
                missionId,
                targetOutcome: "cancelled",
                reason: input.reason,
                actorId: actor.principalId,
                cleanup: input.cleanup,
                now,
              });
              removedWorktrees = cleanupRes.removedWorktrees;
            }
            const refreshed = ensureMissionExists(db, missionId);
            return {
              mission: missionId,
              command: ack.command,
              state: ack.state,
              rev: refreshed.rev,
              ...(removedWorktrees === undefined ? {} : { removedWorktrees }),
            };
          },
        }),

        // 12. swarm.title
        action(swarmTitle, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "title", { mission: input.mission });
            return db.transaction((tx) => {
              const m = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get()!;
              const prev = JSON.parse(m.goal) as Goal;
              const nextGoal: Goal = {
                ...prev,
                title: input.title.trim(),
                ...(input.line === undefined ? {} : { line: input.line.trim() }),
              };
              const nextRev = m.rev + 1;
              const at = now();
              tx.update(swarmMissionsTable)
                .set({ goal: JSON.stringify(nextGoal), rev: nextRev, updated: at })
                .where(eq(swarmMissionsTable.id, missionId))
                .run();
              emitMissionRollupInTx({ tx, db, missionId, actorId: actor.principalId, now: at });
              return { mission: missionId, rev: nextRev, goal: nextGoal };
            });
          },
        }),

        // 13. swarm.models (approved catalog ONLY — ZERO pool/subscription/quota data!)
        action(swarmModels, {
          effect: "read",
          recovery: "repeat",
          async run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "models", { mission: input.mission });
            // Items are always drawn from the same approved catalog that add/model/launch enforce.
            const catalog = await loadCatalog(ctx);
            const m = missionId
              ? db.client.select().from(swarmMissionsTable).where(eq(swarmMissionsTable.id, missionId)).get()
              : undefined;
            if (m === undefined) return { items: catalog };
            const pol = JSON.parse(m.policy) as Partial<MissionPolicy>;
            const budget = missionBudget(m);
            const meta = {
              ...(budget === undefined ? {} : { budget }),
              ...(pol.maxLiveMembers === undefined ? {} : { maxLiveMembers: pol.maxLiveMembers }),
            };
            if (input.all === true) return { items: catalog, ...meta };
            const allowed = catalog.filter((c) => modelAllowedByPolicy(pol.allowedModels, c));
            // The budget only hints the recommended profiles; never hide every allowed model.
            const hinted = filterCatalogByBudget(allowed, budget);
            return { items: hinted.length > 0 ? hinted : allowed, ...meta };
          },
        }),

        // 14. swarm.status
        action(swarmStatus, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "status", { mission: input.mission, devStartRun: input.devStartRun });
            const mission = ensureMissionExists(db, missionId);
            const at = now();
            const row = buildMissionRow(db, mission, at);
            const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, input.limit ?? DEFAULT_PAGE_LIMIT));
            let members = db.client
              .select()
              .from(swarmMembersTable)
              .where(eq(swarmMembersTable.m, missionId))
              .orderBy(asc(swarmMembersTable.name))
              .all();
            if (input.member !== undefined) {
              members = members.filter((m) => m.name === input.member);
            }
            const offset =
              input.cursor !== undefined && Number.isInteger(Number(input.cursor))
                ? Math.max(0, Number(input.cursor))
                : 0;
            const slice = members.slice(offset, offset + limit);
            return {
              ...row,
              run: mission.run,
              ...(mission.summaryRef ? { summaryRef: mission.summaryRef } : {}),
              ...(mission.state === "completed" && mission.summary ? { summary: mission.summary } : {}),
              ...((mission.state === "failed" || mission.state === "cancelled") && mission.closingReason
                ? { summary: mission.closingReason.slice(0, 4000) } : {}),
              boardSeq: mission.boardSeq,
              roster: {
                items: slice.map((m) => buildMemberView(db, missionId, m)),
                ...(offset + limit < members.length ? { next: String(offset + limit) } : {}),
                asOf: at,
                rev: mission.rev,
              },
              // Status stays compact; fetch bodies and details through these explicit pointers.
              pointers: RETRIEVAL_POINTERS,
            };
          },
        }),

        // 15. swarm.add
        action(swarmAdd, {
          effect: "write",
          recovery: "repeat-with-key",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "add", { mission: input.mission });
            const catalog = await loadCatalog(ctx);
            return db.transaction((tx) =>
              addMembersInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                name: input.name,
                brief: input.brief,
                model: input.model,
                role: input.role,
                workspace: input.workspace,
                cohort: input.cohort,
                fork: input.fork,
                channels: input.channels,
                ownedPaths: input.ownedPaths,
                n: input.n,
                tasks: input.tasks,
                catalog,
                now: now(),
              }),
            );
          },
        }),

        // 16. swarm.model
        action(swarmModel, {
          effect: "write",
          recovery: "repeat-with-key",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "model", { mission: input.mission });
            const catalog = await loadCatalog(ctx);
            return db.transaction((tx) =>
              requestModelSwitchInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                memberName: input.member,
                expectedGen: input.expectedGen,
                to: input.to,
                allowLossy: input.allowLossy,
                catalog,
                now: now(),
              }),
            );
          },
        }),

        // 17. swarm.kill
        action(swarmKill, {
          effect: "write",
          destructive: true,
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "kill", { mission: input.mission });
            return db.transaction((tx) =>
              requestKillInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                memberName: input.member,
                expectedGen: input.expectedGen,
                reason: input.reason,
                cascade: input.cascade,
                now: now(),
              }),
            );
          },
        }),

        // 18. swarm.channel
        action(swarmChannel, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "channel", { mission: input.mission });
            const res = handleChannelOp({
              db,
              missionId,
              actor,
              op: input.op,
              name: input.name,
              member: input.member,
              now: now(),
            });
            return { mission: missionId, ...res };
          },
        }),

        // 19. swarm.post
        action(swarmPost, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat-with-key",
          run(input, ctx) {
            const channel = input.channel ?? "main";
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "post", {
              mission: input.mission,
              channel,
            });
            return db.transaction((tx) => {
              const res = makePostInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                channel,
                body: input.body,
                kind: input.kind,
                refs: input.refs,
                replyTo: input.replyTo,
                now: now(),
              });
              return { mission: missionId, ...res };
            });
          },
        }),

        // 20. swarm.read
        action(swarmRead, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "read", {
              mission: input.mission,
              channel: input.channel === undefined ? "main" : input.channel,
            });
            return readBoard({
              db,
              missionId,
              actor,
              // `next` pages are continuation cursors; an explicit `since` wins over `cursor`.
              since:
                input.since ??
                (input.cursor !== undefined && /^\d+$/.test(input.cursor)
                  ? Number(input.cursor)
                  : undefined),
              limit: input.limit,
              seqs: input.seqs,
              channel: input.channel,
              status: input.status,
              now: now(),
            });
          },
        }),

        // 21. swarm.wait (DUAL CONTRACT: branch by authenticated binding BEFORE validating input!)
        action(swarmWait, {
          effect: "read",
          recovery: "repeat",
          async run(input, ctx) {
            const db = requireDb(api);
            const actor = resolveSwarmActor(db, ctx.caller, { mission: input.mission });

            if (actor.kind === "member") {
              // Bound Swarm member: strict end-turn park protocol; CANNOT escape to outside mode!
              if (
                input.mission !== undefined ||
                input.timeoutMs !== undefined ||
                input.limit !== undefined ||
                input.channel !== undefined ||
                input.includeEvents !== undefined ||
                input.ignoreAttention !== undefined
              ) {
                throw new SwarmDomainError({
                  status: "invalid",
                  code: "member-wait-invalid-fields",
                  message:
                    "Bound Swarm members must use end-turn wait ({ since, mentions_only?, waitingOn? }) and cannot specify mission/timeoutMs/channel/limit/includeEvents/ignoreAttention",
                });
              }
              const parsed = MemberWaitInputSchema.parse({
                since: input.since,
                ...(input.mentions_only === undefined ? {} : { mentions_only: input.mentions_only }),
                ...(input.waitingOn === undefined ? {} : { waitingOn: input.waitingOn }),
              });
              return executeMemberWait({
                db,
                actor,
                since: parsed.since,
                mentionsOnly: parsed.mentions_only ?? true,
                waitingOn: parsed.waitingOn,
                now: now(),
              });
            }

            // Outside caller (Owner / External delegated principal): strict cancellable bounded wait
            if (input.mentions_only !== undefined || input.waitingOn !== undefined) {
              throw new SwarmDomainError({
                status: "invalid",
                code: "external-wait-invalid-fields",
                message: "Outside swarm.wait does not accept member-only fields (mentions_only, waitingOn)",
              });
            }
            if (input.mission === undefined) {
              throw new SwarmDomainError({
                status: "invalid",
                code: "mission-required",
                message: "Outside swarm.wait requires an explicit mission id",
              });
            }
            const parsed = ExternalWaitInputSchema.parse({
              mission: input.mission,
              since: input.since,
              ...(input.channel === undefined ? {} : { channel: input.channel }),
              ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
              ...(input.includeEvents === undefined ? {} : { includeEvents: input.includeEvents }),
              ...(input.ignoreAttention === undefined ? {} : { ignoreAttention: input.ignoreAttention }),
            });
            return executeExternalWait({
              api,
              db,
              waitBus,
              tracker: waitTracker,
              sessionIndex,
              journalTracker,
              actor,
              input: parsed,
              now,
              signal: ctx.signal,
            });
          },
        }),

        // 22. swarm.plan.get
        action(swarmPlanGet, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "plan.get", { mission: input.mission });
            return getPlanView({ db, missionId, threadFilter: input.thread, now: now() });
          },
        }),

        // 23. swarm.plan.patch
        action(swarmPlanPatch, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "plan.patch", {
              mission: input.mission,
            });
            return db.transaction((tx) => {
              const res = applyPlanPatchInTx({
                tx,
                artifacts,
                missionId,
                actor,
                baseRev: input.baseRev,
                ops: input.ops,
                reason: input.reason,
                journal: api.journal?.(),
                now: now(),
              });
              emitMissionRollupInTx({ tx, db, missionId, actorId: actor.principalId, now: now() });
              return { mission: missionId, ...res };
            });
          },
        }),

        // 24. swarm.work.report
        action(swarmWorkReport, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "work.report", {
              mission: input.mission,
            });
            return db.transaction((tx) => {
              const res = reportWorkInTx({
                tx,
                missionId,
                actor,
                nodeId: input.node,
                state: input.state,
                refs: input.refs,
                digest: input.digest,
                waitingOn: input.waitingOn,
                note: input.note,
                reviewer: input.reviewer,
                creditedRounds: input.creditedRounds,
                journal: api.journal?.(),
                now: now(),
              });
              return { mission: missionId, ...res };
            });
          },
        }),

        // 25. swarm.build (Mandatory 3A serialized build broker)
        action(swarmBuild, {
          effect: "write",
          recovery: "repeat-with-key",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "build", {
              mission: input.mission,
            });
            const mission = ensureMissionExists(db, missionId);
            const node = db.client
              .select()
              .from(swarmNodesTable)
              .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, input.node)))
              .get();
            if (node === undefined) {
              throw new SwarmDomainError({
                status: "invalid",
                code: "node-not-found",
                message: `Node "${input.node}" does not exist`,
              });
            }
            if (actor.kind === "member" && actor.role !== "coordinator" && node.owner !== actor.memberName) {
              throw new SwarmDeniedError("build-not-assigned", "Only the assigned worker may trigger builds for this node");
            }
            const pol = JSON.parse(mission.policy) as Partial<MissionPolicy>;
            const profileId = pol.buildProfileId;
            if (!profileId) {
              throw new SwarmDomainError({
                status: "unavailable",
                code: "no-build-profile",
                message: "Mission has no host-approved 3A build profile configured",
              });
            }
            const workspaceId = actor.kind === "member" ? actor.workspaceId : "ws_root";
            const memberName = actor.kind === "member" ? actor.memberName : actor.badge;

            const ack = db.transaction((tx) =>
              enqueueCommandInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                kind: "build",
                member: actor.kind === "member" ? actor.memberName : null,
                gen: actor.kind === "member" ? actor.generation : null,
                payload: {
                  node: input.node,
                  template: input.template,
                  sourceDigest: input.sourceDigest,
                  profileId,
                },
                now: now(),
                sections: ["plan", "overview"],
                entityIds: [`node:${input.node}`],
              }),
            );

            if (!ack.duplicate) {
              // Execute controlled build through trusted host broker (serialized on cache claim!)
              const res = await executeControlledBuild({
                db,
                artifacts,
                profiles: buildProfiles,
                missionId,
                commandId: ack.command,
                fence: 1,
                nodeId: input.node,
                memberName,
                workspaceId,
                profileId,
                templateId: input.template,
                sourceDigest: input.sourceDigest,
                actorId: actor.principalId,
                now,
                runner: options.buildRunner,
              });
              db.transaction((tx) => {
                tx.update(swarmCommandsTable)
                  .set({
                    state: res.exit === 0 ? "acknowledged" : "failed",
                    fence: 1,
                    resultRef: res.resultRef,
                    resultJson: JSON.stringify(res),
                  })
                  .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, ack.command)))
                  .run();
              });
              const updated = ensureMissionExists(db, missionId);
              return {
                mission: missionId,
                command: ack.command,
                state: res.exit === 0 ? ("acknowledged" as const) : ("failed" as const),
                rev: updated.rev,
              };
            }

            return { mission: ack.mission, command: ack.command, state: ack.state, rev: ack.rev };
          },
        }),

        // 26. swarm.decision
        action(swarmDecision, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "decision", {
              mission: input.mission,
            });
            return db.transaction((tx) => {
              const m = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get()!;
              const at = now();
              const decId = makeSwarmId("dec");
              const qArt = artifacts.storeTextInTx(tx, {
                mission: missionId,
                owner: actor.principalId,
                rootId: m.rootId,
                purpose: "evidence",
                text: JSON.stringify({ question: input.question, choices: input.choices, refs: input.refs ?? [] }),
                mime: "application/json",
                now: at,
              });

              const cmd = enqueueCommandInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                kind: "decision",
                payload: {
                  decisionId: decId,
                  node: input.node ?? null,
                  question: input.question,
                  choices: input.choices,
                  refs: input.refs ?? [],
                  ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
                },
                now: at,
                sections: ["decisions", "overview"],
                entityIds: [`decision:${decId}`],
              });

              if (!cmd.duplicate) {
                tx.insert(swarmDecisionsTable)
                  .values({
                    m: missionId,
                    id: decId,
                    request: null,
                    node: input.node ?? null,
                    question: input.question,
                    questionRef: qArt.ref,
                    options: JSON.stringify(input.choices),
                    state: "open",
                    answerRef: null,
                    answerJson: null,
                    deadline: input.deadline ?? null,
                    created: at,
                  })
                  .run();

                if (input.node !== undefined) {
                  tx.update(swarmNodesTable)
                    .set({ state: "blocked" })
                    .where(and(eq(swarmNodesTable.m, missionId), eq(swarmNodesTable.id, input.node)))
                    .run();
                }

                tx.emit(SwarmDecisionChanged, {
                  v: 1,
                  mission: missionId,
                  rev: cmd.rev,
                  at,
                  actorId: actor.principalId,
                  commandId: cmd.command,
                  epoch: m.epoch,
                  id: decId,
                  state: "open",
                });
                emitMissionRollupInTx({ tx, db, missionId, actorId: actor.principalId, now: at });
              }

              return {
                mission: missionId,
                rev: cmd.rev,
                id: decId,
                command: cmd.command,
                request: null,
              };
            });
          },
        }),

        // 26b. swarm.reverse.answer (least-privilege coordinator/owner worker reverse routing)
        action(swarmReverseAnswer, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "reverse.answer", {
              mission: input.mission,
            });
            return answerReverseRequest({
              api,
              db,
              actor,
              missionId,
              requestId: input.requestId,
              answer: input.answer,
              sessionIndex,
              now: now(),
            });
          },
        }),

        // 27. swarm.edit (Mandatory 3A restricted edit broker)
        action(swarmEdit, {
          effect: "write",
          recovery: "repeat-with-key",
          async run(input, ctx) {
            const { db, actor } = resolveAndAuthorize(ctx, "edit", { mission: input.mission });
            return executeRestrictedEdit({
              db,
              artifacts,
              actor,
              nodeId: input.node,
              path: input.path,
              fence: input.fence,
              expectedDigest: input.expectedDigest,
              patchRef: input.patchRef,
              content: input.content,
              now: now(),
            });
          },
        }),

        // 28. swarm.capture
        action(swarmCapture, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "capture", {
              mission: input.mission,
            });
            return db.transaction((tx) => {
              const m = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get()!;
              const art = artifacts.getScopedArtifact(tx, input.artifact, {
                mission: missionId,
                rootId: m.rootId,
              });
              if (art.mime !== "image/png" && art.mime !== "image/jpeg" && art.mime !== "image/webp") {
                throw new SwarmDomainError({
                  status: "invalid",
                  code: "unsupported-capture-mime",
                  message: `Capture artifact must be PNG, JPEG, or WebP (got "${art.mime}")`,
                });
              }

              const at = now();
              const capId = makeSwarmId("cap");
              let seq = m.boardSeq;
              let rev = m.rev + 1;

              if (input.post === true) {
                const post = makePostInTx({
                  tx,
                  artifacts,
                  missionId,
                  actor,
                  key: `${input.key}:capture-post`,
                  channel: "main",
                  body: `Capture [${capId}]: ${input.caption}`,
                  kind: "capture",
                  now: at,
                  bypassMemberCheck: true,
                });
                seq = post.seq;
                rev = post.rev;
              } else {
                tx.update(swarmMissionsTable)
                  .set({ rev, updated: at, lastActivityAt: at })
                  .where(eq(swarmMissionsTable.id, missionId))
                  .run();
              }

              const memberName = actor.kind === "member" ? actor.memberName : actor.badge;
              tx.insert(swarmCapturesTable)
                .values({
                  m: missionId,
                  id: capId,
                  seq,
                  node: input.node ?? null,
                  member: memberName,
                  artifact: art.ref,
                  thumb: art.ref,
                  digest: art.digest,
                  mime: art.mime,
                  bytes: art.bytes,
                  caption: input.caption,
                  at,
                })
                .run();

              emitSwarmRecord(
                tx,
                SwarmCaptured,
                {
                  v: 1,
                  mission: missionId,
                  rev,
                  at,
                  actorId: actor.principalId,
                  epoch: m.epoch,
                  id: capId,
                  seq,
                  ...(input.node === undefined ? {} : { node: input.node }),
                  digest: art.digest,
                },
                {
                  mission: missionId,
                  rev,
                  at,
                  actorId: actor.principalId,
                  epoch: m.epoch,
                  sections: ["reel", "overview"],
                  entityIds: [`capture:${capId}`],
                  actionable: false,
                },
              );

              return {
                mission: missionId,
                rev,
                id: capId,
                seq,
                capture: {
                  id: capId,
                  seq,
                  node: input.node ?? null,
                  member: memberName,
                  artifact: art.ref,
                  thumb: art.ref,
                  digest: art.digest,
                  mime: art.mime as "image/png" | "image/jpeg" | "image/webp",
                  bytes: art.bytes,
                  caption: input.caption,
                  at,
                },
              };
            });
          },
        }),

        // 29. swarm.finish
        action(swarmFinish, {
          effect: "write",
          recovery: "repeat-with-key",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "finish", {
              mission: input.mission,
            });
            const mission = ensureMissionExists(db, missionId);
            if (input.cleanup === "always" && actor.kind !== "owner") {
              throw new SwarmDeniedError("owner-cleanup-only", "Force-removing worktrees requires owner authority");
            }
            if (mission.planRev !== input.planRev) {
              throw new SwarmDomainError({
                status: "conflict",
                code: "plan-revision-mismatch",
                message: `Finish planRev ${input.planRev} does not match current planRev ${mission.planRev}`,
                currentRev: mission.planRev,
              });
            }
            const gates = checkFinishGates(db, missionId);
            if (!gates.ready) {
              return {
                mission: missionId,
                rev: mission.rev,
                status: "blocked" as const,
                missingGates: gates.missingGates,
              };
            }

            const ack = db.transaction((tx) => {
              const command = enqueueCommandInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                kind: "finish",
                payload: {
                  summaryRef: input.summaryRef,
                  ...(input.summary ? { summary: input.summary } : {}),
                  evidence: input.evidence,
                  planRev: input.planRev,
                  ...(input.cleanup === undefined ? {} : { cleanup: input.cleanup }),
                },
                now: now(),
                sections: ["overview"],
                entityIds: [missionId],
              });
              if (!command.duplicate) {
                if (mission.state !== "running" && mission.state !== "draining") {
                  throw new SwarmDomainError({ status: "conflict", code: "mission-inactive", message: "Mission cannot be finished" });
                }
                tx.update(swarmMissionsTable)
                  .set({ summaryRef: input.summaryRef, summary: input.summary ?? null })
                  .where(eq(swarmMissionsTable.id, missionId)).run();
              }
              return command;
            });

            let removedWorktrees: string[] | undefined;
            if (!ack.duplicate) {
              const cleanupRes = await runMissionCleanup({
                api,
                artifacts,
                missionId,
                targetOutcome: "completed",
                reason: "Mission completed with all gates verified",
                actorId: actor.principalId,
                cleanup: input.cleanup,
                now,
              });
              removedWorktrees = cleanupRes.removedWorktrees;
            }
            const finalMission = ensureMissionExists(db, missionId);
            return {
              mission: missionId,
              rev: finalMission.rev,
              status: finalMission.state === "completed" ? ("completed" as const) : ("draining" as const),
              command: ack.command,
              ...(removedWorktrees === undefined ? {} : { removedWorktrees }),
            };
          },
        }),

        // 30. swarm.steer
        action(swarmSteer, {
          effect: "write",
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "steer", { mission: input.mission });
            return db.transaction((tx) => {
              const member = tx
                .select()
                .from(swarmMembersTable)
                .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, input.member)))
                .get();
              if (member === undefined || member.state === "killed") {
                throw new SwarmDomainError({
                  status: "invalid",
                  code: "member-not-found",
                  message: `Active member "${input.member}" not found`,
                });
              }
              if (member.gen !== input.gen) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "generation-mismatch",
                  message: `Member "${input.member}" is at generation ${member.gen}, expected ${input.gen}`,
                });
              }
              const genRow = tx
                .select()
                .from(swarmGenerationsTable)
                .where(
                  and(
                    eq(swarmGenerationsTable.m, missionId),
                    eq(swarmGenerationsTable.member, member.id),
                    eq(swarmGenerationsTable.gen, member.gen),
                  ),
                )
                .get();

              const cmd = enqueueCommandInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                kind: "steer",
                member: member.name,
                gen: member.gen,
                payload: {
                  memberName: member.name,
                  session: genRow?.session ?? null,
                  body: input.body,
                  delivery: input.delivery ?? "queued",
                },
                now: now(),
                sections: ["roster", "board"],
                entityIds: [`member:${member.name}`],
              });
              return { mission: cmd.mission, command: cmd.command, state: cmd.state, rev: cmd.rev };
            });
          },
        }),

        // 31. swarm.interrupt
        action(swarmInterrupt, {
          effect: "write",
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "interrupt", {
              mission: input.mission,
            });
            return db.transaction((tx) => {
              const member = tx
                .select()
                .from(swarmMembersTable)
                .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, input.member)))
                .get();
              if (member === undefined || member.gen !== input.gen) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "generation-mismatch",
                  message: `Member "${input.member}" generation ${input.gen} is not active`,
                });
              }
              const genRow = tx
                .select()
                .from(swarmGenerationsTable)
                .where(
                  and(
                    eq(swarmGenerationsTable.m, missionId),
                    eq(swarmGenerationsTable.member, member.id),
                    eq(swarmGenerationsTable.gen, member.gen),
                  ),
                )
                .get();
              const cmd = enqueueCommandInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                kind: "interrupt",
                member: member.name,
                gen: member.gen,
                payload: { session: genRow?.session ?? null, reason: input.reason },
                now: now(),
                sections: ["roster"],
                entityIds: [`member:${member.name}`],
              });
              if (actor.kind === "owner" && !cmd.duplicate) {
                let nextPolicyJson = member.policy;
                try {
                  const parsed = JSON.parse(member.policy) as Record<string, unknown>;
                  parsed.stoppedByUser = true;
                  nextPolicyJson = JSON.stringify(parsed);
                } catch {
                  // Keep existing policy JSON
                }
                tx.update(swarmMembersTable)
                  .set({
                    stoppedByUser: 1,
                    policy: nextPolicyJson,
                    reason: input.reason.slice(0, 460),
                    lastActive: now(),
                    rev: member.rev + 1,
                  })
                  .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, member.id)))
                  .run();
              }
              return { mission: cmd.mission, command: cmd.command, state: cmd.state, rev: cmd.rev };
            });
          },
        }),

        // 32. swarm.land (write-ahead durable intent -> shared host Git executor -> durable receipt)
        action(swarmLand, {
          effect: "write",
          recovery: "repeat-with-key",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "land", { mission: input.mission });

            // Canonical parameter-bound digest: never compare a retry against its own stored payload.
            const intentPayload: Record<string, unknown> = {
              workspace: input.workspace,
              base: input.base,
              digest: input.digest,
              approval: input.approval,
              ...(input.targetRef !== undefined ? { targetRef: input.targetRef } : {}),
            };
            const requestDigest = canonicalDigest({
              kind: "land",
              member: null,
              gen: null,
              payload: intentPayload,
            });

            // Phase 1: Durable intent transaction BEFORE any Git mutation.
            const phase1 = db.transaction((tx): {
              alreadySettled?: { mission: string; command: string; state: CommandState; rev: number };
              commandId: string;
            } => {
              const mission = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get();
              if (mission === undefined) {
                throw new SwarmDeniedError("mission-not-found", "Access denied");
              }
              const kind = missionKindOf(mission);
              const ws = tx
                .select()
                .from(swarmWorkspacesTable)
                .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, input.workspace)))
                .get();
              if (ws === undefined) {
                throw new SwarmDomainError({
                  status: "invalid",
                  code: "workspace-not-found",
                  message: `Workspace "${input.workspace}" not found`,
                });
              }
              if (ws.base !== input.base) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "base-mismatch",
                  message: `Workspace base is "${ws.base}", expected "${input.base}"`,
                });
              }

              // Check idempotency strictly against the caller's parameter-bound digest BEFORE CAS.
              const existing = tx
                .select()
                .from(swarmCommandsTable)
                .where(
                  and(
                    eq(swarmCommandsTable.m, missionId),
                    eq(swarmCommandsTable.actor, actor.principalId),
                    eq(swarmCommandsTable.key, input.key),
                  ),
                )
                .get();
              if (existing !== undefined) {
                if (existing.digest !== requestDigest) {
                  throw new SwarmDomainError({
                    status: "conflict",
                    code: "idempotency-conflict",
                    message: `Command key "${input.key}" already used with different landing parameters`,
                    currentRev: mission.rev,
                  });
                }
                if (existing.state === "acknowledged") {
                  return {
                    alreadySettled: {
                      mission: missionId,
                      command: existing.id,
                      state: existing.state as CommandState,
                      rev: mission.rev,
                    },
                    commandId: existing.id,
                  };
                }
                if (existing.state === "failed" || existing.state === "cancelled") {
                  throw new SwarmDomainError({
                    status: "conflict",
                    code: "land-intent-failed",
                    message: `Previous land attempt for key "${input.key}" ended in state "${existing.state}": ${existing.reason ?? "failed"}`,
                    currentRev: mission.rev,
                  });
                }
                return { commandId: existing.id };
              }

              // Enforce expectedRev CAS before persisting durable intent.
              if (mission.rev !== input.expectedRev) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "revision-mismatch",
                  message: `Control revision mismatch: expected ${input.expectedRev}, current is ${mission.rev}`,
                  currentRev: mission.rev,
                });
              }

              // Block landing while any job for this workspace/mission is still running.
              const runningJobs = findRunningJobsInTx(tx, missionId);
              if (runningJobs.length > 0) {
                throw new SwarmDomainError({
                  status: "blocked",
                  code: "running-jobs-block-land",
                  message: `Cannot land workspace "${input.workspace}" while job(s) are running: ${runningJobs.join(", ")}`,
                  evidenceRefs: runningJobs,
                });
              }

              const rootWs = tx
                .select()
                .from(swarmWorkspacesTable)
                .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, "ws_root")))
                .get();
              const repoPath = rootWs?.pathRef ?? ws.pathRef;

              // Never infer target branch from an arbitrary checkout during `swarm.land`.
              // Resolution order for mutating landings:
              // 1. Local branch named by `ws.base` (if caller supplies targetRef it must match).
              // 2. Explicit `input.targetRef` (if launch pinned a targetBranch it must match).
              // 3. `targetBranch` pinned at mission launch.
              // 4. Otherwise fail closed with `target-branch-required`.
              let pinnedTargetRef: string | undefined;
              let preHead: string | undefined;
              if (isGitWorktree(repoPath)) {
                const launchTargetBranch = missionTargetBranchOf(mission);
                const isBaseBranch =
                  runGit(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${ws.base}`], {
                    allowFailure: true,
                  }).exit === 0;
                if (isBaseBranch) {
                  if (input.targetRef !== undefined && input.targetRef !== ws.base) {
                    throw new SwarmDomainError({
                      status: "conflict",
                      code: "target-branch-mismatch",
                      message: `Requested targetRef "${input.targetRef}" does not match base branch "${ws.base}"`,
                    });
                  }
                  pinnedTargetRef = ws.base;
                } else if (input.targetRef !== undefined) {
                  if (launchTargetBranch !== undefined && launchTargetBranch !== input.targetRef) {
                    throw new SwarmDomainError({
                      status: "conflict",
                      code: "target-branch-mismatch",
                      message: `Requested targetRef "${input.targetRef}" does not match launch-pinned target branch "${launchTargetBranch}"`,
                    });
                  }
                  pinnedTargetRef = input.targetRef;
                } else if (launchTargetBranch !== undefined) {
                  pinnedTargetRef = launchTargetBranch;
                } else if (kind !== "survey") {
                  throw new SwarmDomainError({
                    status: "conflict",
                    code: "target-branch-required",
                    message: `Landing against commit SHA base "${ws.base.slice(0, 12)}" requires an explicit pinned target branch`,
                  });
                }
                try {
                  preHead = resolveGitCommit(repoPath, "HEAD");
                } catch {
                  // Handled in executeLandCommand below.
                }
              }

              // Record durable pending intent BEFORE touching Git.
              const cmd = enqueueCommandInTx({
                tx,
                artifacts,
                missionId,
                actor,
                key: input.key,
                expectedRev: input.expectedRev,
                kind: "land",
                payload: intentPayload,
                now: now(),
                sections: ["overview"],
                entityIds: [`workspace:${input.workspace}`],
              });
              if (preHead !== undefined || pinnedTargetRef !== undefined) {
                tx.update(swarmCommandsTable)
                  .set({
                    resultJson: JSON.stringify({
                      phase: "intent",
                      ...(preHead ? { intentTargetSha: preHead } : {}),
                      ...(pinnedTargetRef ? { pinnedTargetRef } : {}),
                    }),
                  })
                  .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, cmd.command)))
                  .run();
              }

              return { commandId: cmd.command };
            });

            if (phase1.alreadySettled) {
              return phase1.alreadySettled;
            }

            const execRes = executeLandCommand({
              db,
              missionId,
              commandId: phase1.commandId,
              actorId: actor.principalId,
              markAcknowledged: true,
            });
            return {
              mission: missionId,
              command: phase1.commandId,
              state: "acknowledged" as const,
              rev: execRes.rev,
            };
          },
        }),

        // 33. swarm.thread
        action(swarmThread, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "thread", { mission: input.mission });
            return listThreadDetail({
              db,
              missionId,
              thread: input.thread,
              cursor: input.cursor,
              limit: input.limit,
              now: now(),
            });
          },
        }),

        // 34. swarm.activity
        action(swarmActivity, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "activity", { mission: input.mission });
            return listActivityView({
              db,
              missionId,
              member: input.member,
              node: input.node,
              after: input.after,
              cursor: input.cursor,
              limit: input.limit,
              now: now(),
            });
          },
        }),

        // 35. swarm.reel
        action(swarmReel, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "reel", { mission: input.mission });
            return listReelView({
              db,
              missionId,
              node: input.node,
              thread: input.thread,
              cursor: input.cursor,
              limit: input.limit,
              now: now(),
            });
          },
        }),

        // 36. swarm.evidence
        action(swarmEvidence, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "evidence", { mission: input.mission });
            return listEvidenceView({
              db,
              missionId,
              node: input.node,
              ref: input.ref,
              cursor: input.cursor,
              limit: input.limit,
              now: now(),
            });
          },
        }),

        // 37. swarm.metrics
        action(swarmMetrics, {
          effect: "read",
          recovery: "repeat",
          run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "metrics", { mission: input.mission });
            return computeMetricsSnapshot(db, missionId, now());
          },
        }),

        // 38. swarm.artifact.import
        action(swarmArtifactImport, {
          effect: "write",
          recovery: "repeat-with-key",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "artifact.import", {
              mission: input.mission,
            });
            const rawBytes = options.readAppFile
              ? await options.readAppFile(input.appFileId, actor.principalId)
              : undefined;
            if (rawBytes !== undefined && input.purpose === "capture") {
              verifyImageSignature(rawBytes, input.mime);
            }
            return db.transaction((tx) =>
              artifacts.registerExternalImportInTx(tx, {
                mission: missionId || null,
                owner: actor.principalId,
                rootId: input.rootPin.id,
                appFileId: input.appFileId,
                digest: input.digest,
                bytes: input.bytes,
                mime: input.mime,
                purpose: input.purpose,
                rawBytes,
                now: now(),
              }),
            );
          },
        }),

        // 39. swarm.artifact.read
        action(swarmArtifactRead, {
          effect: "read",
          recovery: "repeat",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "artifact.read", {
              mission: input.mission,
            });
            if (actor.kind === "supervisor") {
              const row = artifacts.getScopedArtifact(db, input.ref, { mission: missionId });
              if (row.purpose !== "handoff" || row.m !== missionId) {
                throw new SwarmDeniedError("supervisor-artifact-scope", "Access denied");
              }
            }
            const m = missionId
              ? db.client.select().from(swarmMissionsTable).where(eq(swarmMissionsTable.id, missionId)).get()
              : undefined;
            return artifacts.readTextChunk(db, {
              ref: input.ref,
              mission: missionId || null,
              owner: actor.kind === "owner" ? undefined : actor.principalId,
              rootId: m?.rootId,
              offset: input.offset,
              maxBytes: input.maxBytes,
            });
          },
        }),

        // --- Internal supervisor actions (Section 3.1 & 3.8) ---
        // 40. swarm.bind
        action(swarmBind, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat",
          run(input, ctx) {
            const caller = callerRun(ctx.caller);
            if (caller && (input.run !== undefined || !supervisorCanBind(api, caller, input.mission, input.epoch))) {
              throw new SwarmDeniedError("supervisor-run-denied", "Access denied");
            }
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "bind", {
              mission: input.mission,
              allowSupervisorUnboundRun: caller !== undefined,
            });
            return db.transaction((tx) => {
              const m = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get()!;
              if (input.epoch < m.epoch) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "stale-epoch",
                  message: `Cannot bind stale epoch ${input.epoch} (current: ${m.epoch})`,
                  currentRev: m.rev,
                });
              }
              if (input.policyHash !== undefined && input.policyHash !== m.policyHash) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "policy-hash-mismatch",
                  message: "Supervisor policyHash does not match mission policy",
                  currentRev: m.rev,
                });
              }
              const runId = actor.kind === "supervisor" ? actor.runId : input.run ?? m.run;
              if (!runId) throw new SwarmDeniedError("supervisor-required", "A supervisor run is required");
              const prior = m.run !== null && m.run !== runId ? m.run : undefined;
              const nextRev = m.rev + 1;
              const at = now();

              tx.update(swarmMissionsTable)
                .set({ run: runId, epoch: input.epoch, rev: nextRev, updated: at })
                .where(eq(swarmMissionsTable.id, missionId))
                .run();

              tx.insert(swarmRunsTable)
                .values({
                  m: missionId,
                  epoch: input.epoch,
                  run: runId,
                  prior: prior ?? null,
                  checkpoint: null,
                  state: "active",
                })
                .onConflictDoNothing()
                .run();

              tx.emit(SwarmBound, {
                v: 1,
                mission: missionId,
                rev: nextRev,
                at,
                actorId: actor.principalId,
                epoch: input.epoch,
                run: runId,
                ...(prior === undefined ? {} : { prior }),
              });

              return {
                mission: missionId,
                epoch: input.epoch,
                rev: nextRev,
                bound: true as const,
                state: m.state as MissionState,
              };
            });
          },
        }),

        action(swarmBindSession, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat",
          run(input, ctx) {
            const { db, actor } = resolveAndAuthorize(ctx, "bind-session", { mission: input.mission });
            db.transaction((tx) => bindProvisionInTx(
              tx, api.journal?.(), actor.principalId, callerRun(ctx.caller), input, now(),
            ));
            return { bound: true as const };
          },
        }),

        action(swarmProvisionSession, {
          effect: "write",
          recovery: "repeat",
          async run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "provision-session", {
              mission: input.mission,
            });
            type CachedForkOutcome = {
              mode: "native" | "replayed";
              session: string | null;
              mark?: string;
              ref?: string;
              bundleRef: string | null;
              fallbackReason?: string;
            };
            const prep = db.transaction((tx): {
              cached?: CachedForkOutcome;
              cmdId: string;
              fence: number;
              memberId: string;
              gen: number;
              forkSourceSession: string | null;
              bundleRef: string | null;
              cwd?: string;
              treeId?: string;
              workspaceMode: WorkspaceMode;
              workspaceHolder: string | null;
              rootPath: string | null;
              role: MemberRole;
            } => {
              const mission = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get();
              const cmd = tx
                .select()
                .from(swarmCommandsTable)
                .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, input.id)))
                .get();
              if (
                !mission ||
                mission.state !== "running" ||
                mission.epoch !== input.epoch ||
                !cmd ||
                cmd.kind !== "provision" ||
                cmd.state !== "claimed" ||
                cmd.epoch !== input.epoch ||
                cmd.fence !== input.fence ||
                !cmd.gen ||
                !cmd.member
              ) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "stale-provision",
                  message: "Inactive Swarm provision command",
                });
              }
              const payload = JSON.parse(cmd.payloadJson) as {
                memberId: string;
                startKey: string;
                workspaceId: string;
                cwd?: string;
                bundleRef?: string | null;
                forkSourceSession?: string | null;
              };
              const member = tx
                .select()
                .from(swarmMembersTable)
                .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, payload.memberId)))
                .get();
              const genRow = tx
                .select()
                .from(swarmGenerationsTable)
                .where(
                  and(
                    eq(swarmGenerationsTable.m, missionId),
                    eq(swarmGenerationsTable.member, payload.memberId),
                    eq(swarmGenerationsTable.gen, cmd.gen),
                    eq(swarmGenerationsTable.isCurrent, 1),
                  ),
                )
                .get();
              if (
                !member ||
                member.gen !== cmd.gen ||
                member.name !== cmd.member ||
                member.workspace !== payload.workspaceId ||
                !genRow ||
                genRow.ended !== null ||
                genRow.startKey !== payload.startKey ||
                member.state === "retiring" ||
                member.state === "killed" ||
                member.state === "stopped"
              ) {
                throw new SwarmDeniedError("session-binding-denied", "Inactive Swarm generation");
              }

              const wsRow = tx
                .select({
                  mode: swarmWorkspacesTable.mode,
                  treeId: swarmWorkspacesTable.treeId,
                  pathRef: swarmWorkspacesTable.pathRef,
                  holder: swarmWorkspacesTable.holder,
                })
                .from(swarmWorkspacesTable)
                .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, member.workspace)))
                .get();
              const rootWsRow = tx
                .select({ pathRef: swarmWorkspacesTable.pathRef })
                .from(swarmWorkspacesTable)
                .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, "ws_root")))
                .get();
              const workspaceMode = (wsRow?.mode ?? "inherit") as WorkspaceMode;
              const resolvedTreeId = input.treeId ?? wsRow?.treeId ?? undefined;
              const resolvedCwd =
                workspaceMode === "inherit"
                  ? (wsRow?.pathRef ?? payload.cwd)
                  : (input.cwd ?? (wsRow?.treeId ? wsRow.pathRef : undefined));

              // Per-command idempotency: return cached fork outcome or already-bound session without re-forking.
              if (cmd.resultJson) {
                try {
                  const parsedRes = JSON.parse(cmd.resultJson) as { forkAttempt?: CachedForkOutcome };
                  if (parsedRes.forkAttempt) {
                    return {
                      cached: parsedRes.forkAttempt,
                      cmdId: cmd.id,
                      fence: cmd.fence,
                      memberId: member.id,
                      gen: cmd.gen,
                      forkSourceSession: payload.forkSourceSession ?? null,
                      bundleRef: payload.bundleRef ?? genRow.bundleRef ?? null,
                      workspaceMode,
                      workspaceHolder: wsRow?.holder ?? null,
                      rootPath: rootWsRow?.pathRef ?? null,
                      role: member.role as MemberRole,
                    };
                  }
                } catch {
                  // Ignore malformed historical resultJson
                }
              }
              if (genRow.session !== null) {
                return {
                  cached: {
                    mode: genRow.handoffMode === "native" ? "native" : "replayed",
                    session: genRow.session,
                    ...(genRow.mark ? { mark: genRow.mark } : {}),
                    bundleRef: genRow.bundleRef ?? payload.bundleRef ?? null,
                  },
                  cmdId: cmd.id,
                  fence: cmd.fence,
                  memberId: member.id,
                  gen: cmd.gen,
                  forkSourceSession: payload.forkSourceSession ?? null,
                  bundleRef: payload.bundleRef ?? genRow.bundleRef ?? null,
                  workspaceMode,
                  workspaceHolder: wsRow?.holder ?? null,
                  rootPath: rootWsRow?.pathRef ?? null,
                  role: member.role as MemberRole,
                };
              }

              return {
                cmdId: cmd.id,
                fence: cmd.fence,
                memberId: member.id,
                gen: cmd.gen,
                forkSourceSession: payload.forkSourceSession ?? null,
                bundleRef: payload.bundleRef ?? genRow.bundleRef ?? null,
                cwd: resolvedCwd,
                treeId: resolvedTreeId,
                workspaceMode,
                workspaceHolder: wsRow?.holder ?? null,
                rootPath: rootWsRow?.pathRef ?? null,
                role: member.role as MemberRole,
              };
            });

            if (prep.cached) {
              return prep.cached;
            }

            // For fresh `branch` / `share` workspaces, verify the child worktree is established and
            // distinct from the root checkout (and matches holder/path when journal records exist)
            // before attempting native fork. Otherwise fail closed to sanitized warm-bundle fallback.
            let isolatedWorkspaceFallbackReason: string | undefined;
            if (prep.workspaceMode !== "inherit") {
              if (!prep.treeId || !prep.cwd) {
                isolatedWorkspaceFallbackReason = "worktree-not-established";
              } else if (!existsSync(prep.cwd)) {
                isolatedWorkspaceFallbackReason = "worktree-path-missing";
              } else {
                const realCwd = realpathSync(prep.cwd);
                const realRoot =
                  prep.rootPath && existsSync(prep.rootPath) ? realpathSync(prep.rootPath) : null;
                if (realRoot !== null && realCwd === realRoot) {
                  isolatedWorkspaceFallbackReason = "worktree-matches-root";
                } else {
                  const journal = api.journal?.();
                  if (journal) {
                    const created = journal
                      .find({ type: WorktreeCreated.name, field: "id", equals: prep.treeId })
                      .at(-1);
                    if (created !== undefined) {
                      const data = created.data as { path?: unknown; repo?: unknown } | undefined;
                      const createdPath =
                        typeof data?.path === "string" && existsSync(data.path)
                          ? realpathSync(data.path)
                          : null;
                      if (createdPath !== null && createdPath !== realCwd) {
                        isolatedWorkspaceFallbackReason = "worktree-path-mismatch";
                      }
                      const createdRepo =
                        typeof data?.repo === "string" && existsSync(data.repo)
                          ? realpathSync(data.repo)
                          : null;
                      if (
                        !isolatedWorkspaceFallbackReason &&
                        realRoot !== null &&
                        createdRepo !== null &&
                        createdRepo !== realRoot
                      ) {
                        isolatedWorkspaceFallbackReason = "worktree-repo-mismatch";
                      }
                    } else if (prep.workspaceHolder) {
                      // When journal is live, require a recorded worktree creation matching treeId.
                      isolatedWorkspaceFallbackReason = "worktree-unverified";
                    }
                    if (!isolatedWorkspaceFallbackReason && prep.workspaceHolder) {
                      const pins = journal.find({
                        type: WorktreePinned.name,
                        field: "id",
                        equals: prep.treeId,
                      });
                      const unpins = journal.find({
                        type: WorktreeUnpinned.name,
                        field: "id",
                        equals: prep.treeId,
                      });
                      let holderPinned = false;
                      for (const rec of [...pins, ...unpins].sort((a, b) => a.seq - b.seq)) {
                        const d = rec.data as { holder?: unknown } | undefined;
                        if (d?.holder !== prep.workspaceHolder) continue;
                        holderPinned = rec.type === WorktreePinned.name;
                      }
                      if (pins.length > 0 && !holderPinned) {
                        isolatedWorkspaceFallbackReason = "worktree-holder-mismatch";
                      }
                    }
                  }
                }
              }
            }

            const childActions = visibleActionsForRole(prep.role);
            const forkMeta = api.actionMeta("session.fork");
            const attempt =
              isolatedWorkspaceFallbackReason !== undefined
                ? {
                    mode: "replayed" as const,
                    session: null,
                    bundleRef: prep.bundleRef ?? "",
                    fallbackReason: isolatedWorkspaceFallbackReason,
                  }
                : await tryNativeSessionForkOrFallback({
                    sourceSession: prep.forkSourceSession,
                    sourceSettled: true,
                    hasNativeForkAction: forkMeta !== undefined,
                    callNativeFork:
                      forkMeta === undefined
                        ? undefined
                        : async (srcSession) => {
                            const opKey = `${missionId}:${prep.cmdId}:f${prep.fence}:fork`;
                            const res = (await api.call(
                              "session.fork" as never,
                              {
                                session: srcSession,
                                operation: opKey,
                                ...(prep.cwd ? { cwd: prep.cwd } : {}),
                                visible: { actions: childActions },
                              } as never,
                              { operationId: opKey as OperationId },
                            )) as { session?: string; mark?: string; ref?: string } | undefined;
                            // Enforce distinct child identity: never accept the parent session id back as a fork.
                            if (!res || typeof res.session !== "string" || res.session.trim() === srcSession) {
                              return null;
                            }
                            return res;
                          },
                    buildFallbackBundle: () => prep.bundleRef ?? "",
                  });

            const outcome: CachedForkOutcome =
              attempt.mode === "native"
                ? {
                    mode: "native",
                    session: attempt.session,
                    ...(attempt.mark ? { mark: attempt.mark } : {}),
                    ...(attempt.ref ? { ref: attempt.ref } : {}),
                    bundleRef: null,
                  }
                : {
                    mode: "replayed",
                    session: null,
                    bundleRef: prep.bundleRef,
                    fallbackReason: attempt.fallbackReason,
                  };

            db.transaction((tx) => {
              const cmd = tx
                .select({
                  state: swarmCommandsTable.state,
                  epoch: swarmCommandsTable.epoch,
                  fence: swarmCommandsTable.fence,
                  resultJson: swarmCommandsTable.resultJson,
                })
                .from(swarmCommandsTable)
                .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, prep.cmdId)))
                .get();
              if (!cmd || cmd.epoch !== input.epoch || cmd.fence !== prep.fence) {
                return;
              }
              let mergedResult: Record<string, unknown> = {};
              if (cmd.resultJson) {
                try {
                  mergedResult = JSON.parse(cmd.resultJson) as Record<string, unknown>;
                } catch {
                  mergedResult = {};
                }
              }
              mergedResult.forkAttempt = outcome;
              tx.update(swarmCommandsTable)
                .set({ resultJson: JSON.stringify(mergedResult) })
                .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, prep.cmdId)))
                .run();
              tx.update(swarmGenerationsTable)
                .set({ handoffMode: outcome.mode })
                .where(
                  and(
                    eq(swarmGenerationsTable.m, missionId),
                    eq(swarmGenerationsTable.member, prep.memberId),
                    eq(swarmGenerationsTable.gen, prep.gen),
                    eq(swarmGenerationsTable.isCurrent, 1),
                    isNull(swarmGenerationsTable.session),
                  ),
                )
                .run();
            });

            return outcome;
          },
        }),

        action(swarmLandExec, {
          effect: "write",
          recovery: "repeat",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "land-exec", {
              mission: input.mission,
            });
            const res = executeLandCommand({
              db,
              missionId,
              commandId: input.id,
              actorId: actor.principalId,
              expectedEpoch: input.epoch,
              expectedFence: input.fence,
              markAcknowledged: false,
            });
            return {
              landed: res.landed,
              workspace: res.workspace,
              base: res.base,
              mode: res.mode,
              applied: res.applied,
              recovered: res.recovered,
              fromSha: res.fromSha,
              toSha: res.toSha,
              files: res.files,
              baseDeltaFiles: res.baseDeltaFiles,
              patchId: res.patchId,
              waivedRebase: res.waivedRebase,
              landedRef: res.landedRef,
            };
          },
        }),

        // 41. swarm.drain
        action(swarmDrain, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat",
          run(input, ctx) {
            const { db, missionId } = resolveAndAuthorize(ctx, "drain", { mission: input.mission });
            return db.transaction((tx) => {
              const m = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get()!;
              if (m.epoch !== input.epoch) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "stale-epoch",
                  message: `Stale epoch ${input.epoch}; current epoch is ${m.epoch}`,
                  currentRev: m.rev,
                });
              }

              const at = now();
              // Fold due monitor tick if due <= now
              if (m.state === "running" && m.nextTick !== null && m.nextTick <= at) {
                runDeterministicMonitorTickInTx({ tx, artifacts, missionId, now: at });
              }

              const refreshed = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get()!;

              const terminal = TERMINAL_MISSION_STATES.has(refreshed.state as MissionState);
              const paused = refreshed.state === "paused";
              const { commands, more } =
                terminal || paused
                  ? { commands: [], more: false }
                  : claimCommandsInTx({
                      tx,
                      missionId,
                      epoch: input.epoch,
                      limit: input.limit ?? 8,
                      batch: input.batch,
                      now: at,
                    });

              const rotate =
                !terminal &&
                (refreshed.settledCommands >= SUPERVISOR_ROTATE_COMMANDS ||
                  refreshed.replayBytes >= SUPERVISOR_ROTATE_BYTES);

              const openReqs = tx
                .select({ request: swarmDecisionsTable.request })
                .from(swarmDecisionsTable)
                .where(and(eq(swarmDecisionsTable.m, missionId), eq(swarmDecisionsTable.state, "open")))
                .all()
                .map((r) => r.request)
                .filter((id): id is string => id !== null);

              const proj = tx
                .select()
                .from(swarmProjectionTable)
                .where(eq(swarmProjectionTable.source, "journal"))
                .get();

              return {
                mission: missionId,
                epoch: input.epoch,
                rev: refreshed.rev,
                journalSeq: proj?.journalSeq ?? 0,
                commands,
                terminal,
                summaryRef: refreshed.summaryRef,
                rotate,
                more,
                missionKind: missionKindOf(refreshed),
                asOf: at,
                nextDue: refreshed.nextTick,
                requests: openReqs,
              };
            });
          },
        }),

        // 42. swarm.ack
        action(swarmAck, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "ack", { mission: input.mission });
            let failure: string | undefined;
            const response = db.transaction((tx) => {
              const cmd = tx
                .select()
                .from(swarmCommandsTable)
                .where(and(eq(swarmCommandsTable.m, missionId), eq(swarmCommandsTable.id, input.id)))
                .get();

              const mission = ensureMissionExists(db, missionId);
              if (cmd?.state === "cancelled" && cmd.fence === input.fence && cmd.epoch === input.epoch &&
                  TERMINAL_MISSION_STATES.has(mission.state as MissionState)) {
                return { mission: missionId, rev: mission.rev, state: "cancelled" as const };
              }
              if (cmd && cmd.fence === input.fence && cmd.epoch === input.epoch &&
                  cmd.state === (input.status ?? "acknowledged")) {
                if (
                  cmd.kind === "provision" &&
                  cmd.member === "coordinator" &&
                  cmd.state === "failed" &&
                  mission.epoch === 1 &&
                  cmd.gen === 1
                ) {
                  failure = cmd.reason ?? "Coordinator launch failed";
                }
                return { mission: missionId, rev: mission.rev, state: input.status ?? "acknowledged" as const };
              }
              if (cmd && (cmd.state !== "claimed" || cmd.epoch !== input.epoch)) {
                throw new SwarmDomainError({ status: "conflict", code: "stale-claim", message: "Swarm command is not claimed" });
              }
              const ackRes = ackCommandInTx({
                tx,
                missionId,
                epoch: input.epoch,
                commandId: input.id,
                fence: input.fence,
                status: input.status ?? "acknowledged",
                outcomeRef: input.outcomeRef,
                result: input.result,
                error: input.error,
                actorId: actor.principalId,
                now: now(),
              });

              if (mission.state === "closing" || TERMINAL_MISSION_STATES.has(mission.state as MissionState)) {
                return { mission: missionId, rev: ackRes.rev, state: ackRes.state };
              }
              if (cmd?.kind === "provision" && ackRes.state !== "acknowledged" && cmd.member && cmd.gen) {
                const payload = JSON.parse(cmd.payloadJson) as { wakeOp?: string };
                if (typeof payload.wakeOp === "string") {
                  tx.update(swarmInboxTable)
                    .set({ state: "pending", op: null })
                    .where(
                      and(
                        eq(swarmInboxTable.m, missionId),
                        eq(swarmInboxTable.member, cmd.member),
                        eq(swarmInboxTable.state, "claimed"),
                        eq(swarmInboxTable.op, payload.wakeOp),
                      ),
                    )
                    .run();
                }
                const reason = (input.error ?? "Session provisioning failed").slice(0, 460);
                const at = now();
                tx.update(swarmMembersTable).set({ state: "blocked", reason, lastActive: at })
                  .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, cmd.member),
                    eq(swarmMembersTable.gen, cmd.gen), inArray(swarmMembersTable.state, ["provisioning", "queued", "working"]))).run();
                if (cmd.member === "coordinator") {
                  const currentCoord = tx
                    .select({ gen: swarmMembersTable.gen })
                    .from(swarmMembersTable)
                    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, "coordinator")))
                    .get();
                  if (currentCoord !== undefined && currentCoord.gen !== cmd.gen) {
                    // Stale generation provision failure — do not pause or fail the mission.
                  } else if (mission.epoch === 1 && cmd.gen === 1) {
                    failure = `Coordinator launch failed: ${reason}`;
                  } else if (mission.state !== "paused") {
                    const pauseReason = `Coordinator recovery failed: ${reason}`.slice(0, 490);
                    const nextRev = ackRes.rev + 1;
                    tx.update(swarmMissionsTable)
                      .set({ state: "paused", nextTick: null, rev: nextRev, updated: at })
                      .where(eq(swarmMissionsTable.id, missionId))
                      .run();
                    emitSwarmRecord(
                      tx,
                      SwarmStateChanged,
                      {
                        v: 1,
                        mission: missionId,
                        rev: nextRev,
                        at,
                        actorId: actor.principalId,
                        commandId: cmd.id,
                        epoch: mission.epoch,
                        from: mission.state as MissionState,
                        to: "paused",
                        reason: pauseReason,
                      },
                      {
                        mission: missionId,
                        rev: nextRev,
                        at,
                        actorId: actor.principalId,
                        commandId: cmd.id,
                        epoch: mission.epoch,
                        sections: ["overview", "roster"],
                        entityIds: [missionId],
                        actionable: true,
                      },
                    );
                    emitMissionRollupInTx({ tx, db, missionId, actorId: actor.principalId, now: at });
                  }
                }
              }
              if (cmd?.kind === "wake" && ackRes.state !== "acknowledged" && cmd.member && cmd.gen) {
                const payload = JSON.parse(cmd.payloadJson) as { wakeOp?: string };
                if (typeof payload.wakeOp === "string") {
                  tx.update(swarmInboxTable)
                    .set({ state: "pending", op: null })
                    .where(
                      and(
                        eq(swarmInboxTable.m, missionId),
                        eq(swarmInboxTable.member, cmd.member),
                        eq(swarmInboxTable.state, "claimed"),
                        eq(swarmInboxTable.op, payload.wakeOp),
                      ),
                    )
                    .run();
                }
                tx.update(swarmMembersTable)
                  .set({ state: "waiting", wait: null, lastActive: now() })
                  .where(
                    and(
                      eq(swarmMembersTable.m, missionId),
                      eq(swarmMembersTable.name, cmd.member),
                      eq(swarmMembersTable.gen, cmd.gen),
                      eq(swarmMembersTable.state, "queued"),
                    ),
                  )
                  .run();
              }

              // Apply command-specific post-ack state bindings
              if (cmd !== undefined && (input.status ?? "acknowledged") === "acknowledged") {
                const payload = JSON.parse(cmd.payloadJson) as Record<string, unknown>;
                const res = input.result ?? {};
                const at = now();

                if (cmd.kind === "provision" && typeof payload.memberId === "string") {
                  const session = typeof res.session === "string" ? res.session : null;
                  const whereGeneration = and(
                    eq(swarmGenerationsTable.m, missionId), eq(swarmGenerationsTable.member, payload.memberId),
                    eq(swarmGenerationsTable.gen, cmd.gen ?? 1), eq(swarmGenerationsTable.isCurrent, 1),
                  );
                  const gen = tx.select().from(swarmGenerationsTable).where(whereGeneration).get();
                  if (!gen || gen.ended !== null || !session) {
                    throw new SwarmDeniedError("stale-provision", "Inactive Swarm generation");
                  }
                  // Host-only compatibility for manual provisioners. A run can only acknowledge
                  // the exact session that the binding step already verified in the journal.
                  if (actor.kind === "owner" && gen.session === null) {
                    const mark = typeof res.mark === "string" ? res.mark : null;
                    tx.update(swarmGenerationsTable).set({ session, mark, status: "bound", launched: at })
                      .where(whereGeneration).run();
                    if (typeof res.treeId === "string" && typeof payload.workspaceId === "string" && payload.workspaceId !== "ws_root") {
                      tx.update(swarmWorkspacesTable).set({
                        treeId: res.treeId, ...(typeof res.cwd === "string" ? { pathRef: res.cwd } : {}),
                      }).where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, payload.workspaceId))).run();
                    }
                  } else if (gen.session !== session || gen.status !== "bound") {
                    throw new SwarmDeniedError("unbound-provision", "Session binding required before acknowledgement");
                  }
                  const wakeSeqs = Array.isArray(payload.wakeSeqs) ? (payload.wakeSeqs as number[]) : [];
                  if (wakeSeqs.length > 0 && typeof payload.memberName === "string") {
                    tx.update(swarmInboxTable)
                      .set({ state: "delivered" })
                      .where(
                        and(
                          eq(swarmInboxTable.m, missionId),
                          eq(swarmInboxTable.member, payload.memberName),
                          eq(swarmInboxTable.state, "claimed"),
                          inArray(swarmInboxTable.seq, wakeSeqs),
                        ),
                      )
                      .run();
                  }
                  const handle = res.handle as { operation?: string } | undefined;
                  const settled = handle?.operation && api.journal?.()?.find({
                    type: SessionTurnSettled.name, field: "operation", equals: handle.operation,
                  }).length;
                  if (handle?.operation && typeof payload.memberName === "string") {
                    const existingOp = tx
                      .select({ attempt: swarmAssignmentsTable.attempt })
                      .from(swarmAssignmentsTable)
                      .where(eq(swarmAssignmentsTable.op, handle.operation))
                      .get();
                    if (existingOp === undefined) {
                      const coordNode = `__coord:${payload.memberName}`;
                      const maxRow = tx
                        .select({ maxAttempt: sql<number>`coalesce(max(${swarmAssignmentsTable.attempt}), 0)` })
                        .from(swarmAssignmentsTable)
                        .where(and(eq(swarmAssignmentsTable.m, missionId), eq(swarmAssignmentsTable.node, coordNode)))
                        .get();
                      tx.insert(swarmAssignmentsTable)
                        .values({
                          m: missionId,
                          node: coordNode,
                          attempt: (maxRow?.maxAttempt ?? 0) + 1,
                          member: payload.memberName,
                          gen: cmd.gen ?? 1,
                          op: handle.operation,
                          state: settled ? "settled" : "running",
                          started: at,
                          ended: settled ? at : null,
                          resultRef: null,
                        })
                        .onConflictDoNothing()
                        .run();
                    }
                  }
                  tx.update(swarmMembersTable)
                    .set({ state: handle?.operation && !settled ? "working" : "waiting", lastActive: at })
                    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, payload.memberId),
                      eq(swarmMembersTable.gen, cmd.gen ?? 1), inArray(swarmMembersTable.state, ["provisioning", "queued"])))
                    .run();
                } else if (cmd.kind === "switch-model" && typeof payload.memberId === "string") {
                  const session = typeof res.session === "string" ? res.session : `sess_${makeSwarmId("gen")}`;
                  const ref = typeof res.ref === "string" ? res.ref : null;
                  let mark = typeof res.mark === "string" ? res.mark : null;
                  if (mark === null && ref !== null) {
                    mark = sessionIndex.getMarkByRef(ref) ?? null;
                  }
                  if (ref !== null) {
                    sessionIndex.recordStart(session, ref);
                    if (mark !== null) sessionIndex.recordMark(ref, mark);
                  }
                  commitGenerationSwitchInTx({
                    tx,
                    artifacts,
                    missionId,
                    memberId: payload.memberId,
                    fromGen: Number(payload.fromGen ?? 1),
                    toGen: Number(payload.toGen ?? 2),
                    newSession: session,
                    newMark: mark ?? makeSwarmId("mark"),
                    newModel: payload.to as ModelSpec,
                    handoffMode: "replayed",
                    actorId: actor.principalId,
                    commandId: cmd.id,
                    now: at,
                  });
                } else if (cmd.kind === "kill" && typeof payload.memberName === "string") {
                  finalizeKillInTx({
                    tx,
                    artifacts,
                    missionId,
                    memberName: payload.memberName,
                    reason: String(payload.reason ?? "killed"),
                    cascade: payload.cascade === true,
                    workspaceDirtyOrUnlanded: res.dirty === true,
                    actorId: actor.principalId,
                    now: at,
                  });
                } else if (cmd.kind === "wake" && typeof payload.memberName === "string") {
                  const seqs = Array.isArray(payload.seqs) ? (payload.seqs as number[]) : [];
                  if (seqs.length > 0) {
                    tx.update(swarmInboxTable)
                      .set({ state: "delivered" })
                      .where(
                        and(
                          eq(swarmInboxTable.m, missionId),
                          eq(swarmInboxTable.member, payload.memberName),
                          eq(swarmInboxTable.state, "claimed"),
                          inArray(swarmInboxTable.seq, seqs),
                        ),
                      )
                      .run();
                  }
                  const handle = res.handle as { operation?: string } | undefined;
                  const settled = handle?.operation && api.journal?.()?.find({
                    type: SessionTurnSettled.name, field: "operation", equals: handle.operation,
                  }).length;
                  tx.update(swarmMembersTable)
                    .set({ state: handle?.operation && !settled ? "working" : "waiting", lastActive: at })
                    .where(
                      and(
                        eq(swarmMembersTable.m, missionId),
                        eq(swarmMembersTable.name, payload.memberName),
                        eq(swarmMembersTable.gen, cmd.gen ?? 1),
                        inArray(swarmMembersTable.state, ["queued", "waiting"]),
                      ),
                    )
                    .run();
                } else if (
                  cmd.kind === "decision" &&
                  typeof payload.decisionId === "string" &&
                  typeof res.request === "string"
                ) {
                  tx.update(swarmDecisionsTable)
                    .set({ request: res.request })
                    .where(
                      and(
                        eq(swarmDecisionsTable.m, missionId),
                        eq(swarmDecisionsTable.id, payload.decisionId),
                      ),
                    )
                    .run();
                }
              }

              return { mission: missionId, rev: ackRes.rev, state: ackRes.state };
            });
            if (failure) {
              await runMissionCleanup({ api, artifacts, missionId, targetOutcome: "failed",
                reason: failure, actorId: actor.principalId, now });
            }
            return response;
          },
        }),

        // 43. swarm.checkpoint
        action(swarmCheckpoint, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat",
          run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "checkpoint", {
              mission: input.mission,
            });
            return db.transaction((tx) => {
              const m = tx
                .select()
                .from(swarmMissionsTable)
                .where(eq(swarmMissionsTable.id, missionId))
                .get()!;
              if (m.epoch !== input.epoch) {
                throw new SwarmDomainError({
                  status: "conflict",
                  code: "stale-epoch",
                  message: `Cannot checkpoint stale epoch ${input.epoch} (current: ${m.epoch})`,
                  currentRev: m.rev,
                });
              }

              const nextEpoch = m.epoch + 1;
              const nextRev = m.rev + 1;
              const at = now();
              const rootPin = JSON.parse(m.rootPin) as RootPin;
              const payload = {
                mission: missionId,
                epoch: nextEpoch,
                rootPin,
                profileId: m.profile,
                policyHash: m.policyHash,
                priorRun: m.run,
                settledCommands: m.settledCommands,
                replayBytes: m.replayBytes,
                at,
              };
              const art = artifacts.storeTextInTx(tx, {
                mission: missionId,
                owner: actor.principalId,
                rootId: m.rootId,
                purpose: "handoff",
                text: JSON.stringify(payload, null, 2),
                mime: "application/json",
                now: at,
              });

              tx.update(swarmRunsTable)
                .set({ checkpoint: JSON.stringify(payload), state: "checkpointed" })
                .where(and(eq(swarmRunsTable.m, missionId), eq(swarmRunsTable.epoch, m.epoch)))
                .run();

              tx.update(swarmMissionsTable)
                .set({
                  epoch: nextEpoch,
                  rev: nextRev,
                  settledCommands: 0,
                  replayBytes: 0,
                  updated: at,
                })
                .where(eq(swarmMissionsTable.id, missionId))
                .run();

              tx.emit(SwarmCheckpointed, {
                v: 1,
                mission: missionId,
                rev: nextRev,
                at,
                actorId: actor.principalId,
                epoch: m.epoch,
                nextEpoch,
                checkpointRef: art.ref,
              });

              return {
                mission: missionId,
                epoch: nextEpoch,
                rootPin,
                profileId: m.profile,
                policyHash: m.policyHash,
                checkpointRef: art.ref,
              };
            });
          },
        }),

        // 44. swarm.tick
        action(swarmTick, {
          effect: "record",
          world: "niwa",
          destructive: false,
          recovery: "repeat",
          async run(input, ctx) {
            const { db, actor, missionId } = resolveAndAuthorize(ctx, "tick", {
              mission: input.mission,
            });
            const tickAt = Math.max(now(), input.due);
            const res = db.transaction((tx) =>
              runDeterministicMonitorTickInTx({
                tx,
                artifacts,
                missionId,
                now: tickAt,
                actorId: actor.principalId,
              }),
            );
            let finalRev = res.rev;

            // Optional post-transaction triage enrichment (ZERO hard dependency on @niwa-labs/niwa-triage!)
            if (
              res.triageCandidates.length > 0 &&
              stallTriageConfig.enabled &&
              api.actionMeta(optionalTriageAnalyzeRef.name) !== undefined
            ) {
              for (const candidate of res.triageCandidates) {
                const lastAt = stallTriageLastSent.get(candidate.incidentKey);
                if (lastAt !== undefined && tickAt - lastAt < MONITOR_ALERT_SPACING_MS) continue;
                stallTriageLastSent.set(candidate.incidentKey, tickAt);

                const ac = new AbortController();
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                  const timeoutPromise = new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                      ac.abort();
                      reject(new Error("stall triage timeout"));
                    }, stallTriageConfig.timeoutMs);
                  });
                  const callPromise = api.call(
                    optionalTriageAnalyzeRef,
                    {
                      subject: candidate.subject,
                      mode: stallTriageConfig.mode,
                      trigger: "manual",
                      reason: candidate.reason,
                      includeReport: true,
                      ...(stallTriageConfig.maxToolCalls !== undefined
                        ? { maxToolCalls: stallTriageConfig.maxToolCalls }
                        : {}),
                      timeoutMs: stallTriageConfig.timeoutMs,
                    },
                    { signal: ac.signal },
                  );
                  callPromise.catch(() => {});
                  const triageResult = await Promise.race([callPromise, timeoutPromise]);
                  const body = formatStallTriageNote(candidate, triageResult);
                  finalRev = db.transaction((tx) => {
                    const post = makePostInTx({
                      tx,
                      artifacts,
                      missionId,
                      actor: { kind: "internal", principalId: actor.principalId, badge: "system" },
                      key: `monitor:triage:${candidate.incidentKey}:${candidate.alertCount}`,
                      channel: "main",
                      body,
                      kind: "alert",
                      now: now(),
                      bypassMemberCheck: true,
                    });
                    return post.rev;
                  });
                } catch {
                  // Optional triage must degrade silently and never fail or stall deterministic alerts.
                } finally {
                  if (timer !== undefined) clearTimeout(timer);
                }
              }
            }

            return {
              mission: missionId,
              rev: finalRev,
              incidentsOpened: res.incidentsOpened,
              incidentsEscalated: res.incidentsEscalated,
              dormant: res.dormant,
              nextDue: res.nextDue,
            };
          },
        }),
      ];

      for (const act of actions) {
        api.action(act);
      }

      api.summarize(() => {
        if (!api.db.open) return { active: 0, paused: 0, completed: 0 };
        const rows = api.db.client.select({ state: swarmMissionsTable.state }).from(swarmMissionsTable).all();
        let active = 0;
        let paused = 0;
        let completed = 0;
        for (const r of rows) {
          if (r.state === "running" || r.state === "creating" || r.state === "draining") active += 1;
          else if (r.state === "paused") paused += 1;
          else if (r.state === "completed") completed += 1;
        }
        return { active, paused, completed };
      });
    },
    {
      summary: "Multi-agent Swarms with isolated boards, graphs, and 3A controls",
      skill: "niwa-swarm",
    },
  );
}
