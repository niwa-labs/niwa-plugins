import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { WorktreeCleanupPolicy } from "@niwa-labs/niwa/git/records";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import { isMemberRoleAllowed } from "./acl.ts";
import type { SwarmActor, SwarmVerb } from "./acl.ts";
import { makeSwarmId, sha256Hex } from "./artifacts.ts";
import type { SwarmArtifactRegistry, SwarmTx } from "./artifacts.ts";
import { buildMemberView, makePostInTx } from "./board.ts";
import { cancelPendingCommandsInTx, enqueueCommandInTx } from "./commands.ts";
import {
  MEMBER_NAME_RE,
  RESERVED_MEMBER_NAMES,
  SwarmDeniedError,
  SwarmDomainError,
  TERMINAL_MISSION_STATES,
} from "./contracts.ts";
import type {
  CatalogModel,
  MemberRole,
  MemberState,
  MemberView,
  MissionBudget,
  MissionKind,
  MissionState,
  ModelSpec,
  RootPin,
  WorkspaceMode,
} from "./contracts.ts";
import {
  swarmChannelsTable,
  swarmCommandsTable,
  swarmCursorsTable,
  swarmDecisionsTable,
  swarmGenerationsTable,
  swarmGroupsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPostsTable,
  swarmSubscriptionsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { SwarmGenerationBound, SwarmMemberAdded, SwarmMemberChanged } from "./records.ts";
import { visibleActionsForRole as rawVisibleActionsForRole } from "./recovery.ts";

/** Role-visible `swarm.*` actions strictly intersected with `acl.ts` `isMemberRoleAllowed`. */
export function visibleActionsForRole(role: MemberRole): string[] {
  return rawVisibleActionsForRole(role).filter((actionName) => {
    if (!actionName.startsWith("swarm.")) return false;
    const verb = actionName.slice("swarm.".length) as SwarmVerb;
    return isMemberRoleAllowed(role, verb);
  });
}
import {
  createWorkspaceInTx,
  normalizeOwnedPath,
  pathCoveredByPrefix,
  releaseOwnershipClaimsInTx,
  reserveOwnershipClaimsInTx,
  workspaceRefCount,
} from "./workspace.ts";

export interface MissionPolicy {
  readonly maxLiveMembers: number;
  readonly maxDepth: number;
  readonly maxPerAdd: number;
  readonly defaultWorkspaceMode: WorkspaceMode;
  readonly strictHistory: boolean;
  readonly requireIndependentReview: boolean;
  readonly requireDistinctModelFamilyForReview?: boolean;
  readonly allowedModels?: readonly string[];
  readonly buildProfileId?: string | null;
  readonly budget?: MissionBudget;
  readonly missionKind?: MissionKind;
  readonly targetBranch?: string;
  readonly cleanup?: WorktreeCleanupPolicy;
  readonly coordinatorModel: ModelSpec;
}

/** Pinned target branch persisted at mission launch for SHA-only base landings, if present. */
export function missionTargetBranchOf(
  mission: Pick<typeof swarmMissionsTable.$inferSelect, "policy">,
): string | undefined {
  try {
    const b = (JSON.parse(mission.policy) as { targetBranch?: unknown }).targetBranch;
    if (typeof b === "string" && b.trim().length > 0) return b.trim();
  } catch {
    // Fallback to undefined on malformed/legacy JSON
  }
  return undefined;
}

/** Mission kind persisted on the mission policy (`"build" | "survey" | "artifact"`), defaulting to `"build"`. */
export function missionKindOf(
  mission: Pick<typeof swarmMissionsTable.$inferSelect, "policy">,
): MissionKind {
  try {
    const k = (JSON.parse(mission.policy) as { missionKind?: unknown }).missionKind;
    if (k === "build" || k === "survey" || k === "artifact") return k;
  } catch {
    // Fallback to default build mission on malformed/legacy JSON
  }
  return "build";
}

/** Cleanup policy persisted on the mission policy (`"on-land" | "always" | "keep"`), defaulting to `"on-land"`. */
export function missionCleanupPolicy(
  mission: Pick<typeof swarmMissionsTable.$inferSelect, "policy">,
): WorktreeCleanupPolicy {
  try {
    const c = (JSON.parse(mission.policy) as { cleanup?: unknown }).cleanup;
    if (c === "on-land" || c === "always" || c === "keep") return c;
  } catch {
    // Fallback to conservative default on malformed/legacy JSON
  }
  return "on-land";
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Single approved-catalog gate shared by `swarm.add`, `swarm.model`, `swarm.launch`,
 * `swarm.preflight` and worker-added helpers. It never skips validation: an absent or empty
 * catalog approves nothing. Returns the canonical spec: `vendor` and `sessionProfile` always come
 * from the catalog entry (a caller cannot spoof them), and `options` blocks are only accepted for
 * harness kinds the entry declares.
 */
export function resolveApprovedModel(
  catalog: readonly CatalogModel[] | undefined,
  requested: ModelSpec,
): ModelSpec {
  const matches = (catalog ?? []).filter(
    (c) => c.harness === requested.harness && c.model === requested.model,
  );
  const entry =
    requested.sessionProfile !== undefined
      ? (matches.find((c) => c.sessionProfile === requested.sessionProfile) ?? matches[0])
      : matches[0];
  if (entry === undefined) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "model-not-in-catalog",
      message: `Model "${requested.model}" on "${requested.harness}" is not in approved catalog`,
    });
  }
  for (const field of ["vendor", "sessionProfile", "mode"] as const) {
    const asked = requested[field];
    if (asked !== undefined && asked !== entry[field]) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "model-not-in-catalog",
        message: `Model "${requested.model}" on "${requested.harness}" has ${field} "${asked}" that does not match the approved catalog`,
      });
    }
  }
  let options: Record<string, unknown> | undefined =
    entry.options === undefined ? undefined : { ...entry.options };
  if (requested.options !== undefined) {
    for (const [kind, block] of Object.entries(requested.options)) {
      const base = entry.options?.[kind];
      if (entry.options === undefined || !(kind in entry.options)) {
        throw new SwarmDomainError({
          status: "invalid",
          code: "model-not-in-catalog",
          message: `Options block "${kind}" is not approved for model "${requested.model}" on "${requested.harness}"`,
        });
      }
      options = {
        ...options,
        [kind]: isPlainRecord(base) && isPlainRecord(block) ? { ...base, ...block } : block,
      };
    }
  }
  return {
    harness: requested.harness,
    model: requested.model,
    ...(requested.effort === undefined ? {} : { effort: requested.effort }),
    ...(entry.sessionProfile === undefined ? {} : { sessionProfile: entry.sessionProfile }),
    ...(entry.mode === undefined ? {} : { mode: entry.mode }),
    ...(entry.vendor === undefined ? {} : { vendor: entry.vendor }),
    ...(options === undefined ? {} : { options }),
  };
}

/** Default live-member concurrency cap per mission budget (a preset may only lower it further). */
export const BUDGET_MAX_LIVE_MEMBERS: Readonly<Record<MissionBudget, number>> = {
  small: 4,
  medium: 8,
  large: 32,
};

/** Catalog models recommended for a budget; entries without `budgets` fit every budget. */
export function filterCatalogByBudget(
  catalog: readonly CatalogModel[],
  budget: MissionBudget | undefined,
): CatalogModel[] {
  if (budget === undefined) return [...catalog];
  return catalog.filter((c) => c.budgets === undefined || c.budgets.includes(budget));
}

export function modelAllowedByPolicy(
  allowed: readonly string[] | undefined,
  model: ModelSpec,
): boolean {
  if (!Array.isArray(allowed) || allowed.length === 0) return true;
  return allowed.includes(model.model) || allowed.includes(`${model.harness}:${model.model}`);
}

export const DEFAULT_MISSION_POLICY: MissionPolicy = {
  maxLiveMembers: 32,
  maxDepth: 2,
  maxPerAdd: 16,
  defaultWorkspaceMode: "inherit",
  strictHistory: false,
  requireIndependentReview: true,
  coordinatorModel: { harness: "default", model: "default" },
};

export function memberDepth(
  membersByName: ReadonlyMap<string, typeof swarmMembersTable.$inferSelect>,
  name: string | null,
): number {
  let depth = 0;
  let cur = name;
  const seen = new Set<string>();
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    const row = membersByName.get(cur);
    if (row === undefined || row.parent === null) break;
    depth += 1;
    cur = row.parent;
  }
  return depth;
}

/**
 * Add single worker, homogeneous group (`n`), or sharded workers (`tasks[]`) to a Swarm mission (Section 3.3).
 */

export function addMembersInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  actor: SwarmActor;
  key: string;
  expectedRev?: number;
  name: string;
  brief: string;
  model?: ModelSpec;
  role?: MemberRole;
  workspace?: WorkspaceMode;
  cohort?: string;
  fork?: string;
  channels?: readonly string[];
  ownedPaths?: readonly string[];
  n?: number;
  tasks?: readonly string[];
  catalog: readonly CatalogModel[];
  now: number;
}): {
  mission: string;
  rev: number;
  members: MemberView[];
  briefSeqs: number[];
  commands: string[];
} {
  const { tx, artifacts, missionId, actor, key, name, brief, now } = params;

  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");
  if (TERMINAL_MISSION_STATES.has(mission.state as MissionState) || mission.state === "closing") {
    throw new SwarmDomainError({
      status: "invalid",
      code: "mission-closed",
      message: "Cannot add members to a closed mission",
    });
  }

  // Idempotent replay BEFORE expectedRev CAS and name/group collision checks:
  // matches `${key}:provision:<member>` for the same authenticated actor in this mission.
  const keyPrefix = `${key}:provision:`;
  const existingProvisionCmds = tx
    .select()
    .from(swarmCommandsTable)
    .where(
      and(
        eq(swarmCommandsTable.m, missionId),
        eq(swarmCommandsTable.actor, actor.principalId),
        eq(swarmCommandsTable.kind, "provision"),
      ),
    )
    .all()
    .filter((row) => row.key.startsWith(keyPrefix))
    .sort((a, b) => a.key.localeCompare(b.key));
  if (existingProvisionCmds.length > 0) {
    const replayMembers: MemberView[] = [];
    const replayBriefSeqs: number[] = [];
    const replayCommands: string[] = [];
    for (const cmdRow of existingProvisionCmds) {
      replayCommands.push(cmdRow.id);
      const mName = cmdRow.member ?? cmdRow.key.slice(keyPrefix.length);
      const mRow = tx
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, mName)))
        .get();
      if (mRow !== undefined) {
        replayMembers.push(buildMemberView(tx, missionId, mRow));
      }
      const briefRow = tx
        .select({ seq: swarmPostsTable.seq })
        .from(swarmPostsTable)
        .where(and(eq(swarmPostsTable.m, missionId), eq(swarmPostsTable.op, `${key}:brief:${mName}`)))
        .get();
      if (briefRow !== undefined) {
        replayBriefSeqs.push(briefRow.seq);
      }
    }
    return {
      mission: missionId,
      rev: mission.rev,
      members: replayMembers,
      briefSeqs: replayBriefSeqs,
      commands: replayCommands,
    };
  }

  if (params.expectedRev !== undefined && mission.rev !== params.expectedRev) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "revision-mismatch",
      message: `Control revision mismatch: expected ${params.expectedRev}, current is ${mission.rev}`,
      currentRev: mission.rev,
    });
  }

  const policy = { ...DEFAULT_MISSION_POLICY, ...(JSON.parse(mission.policy) as Partial<MissionPolicy>) };
  const allMembers = tx
    .select()
    .from(swarmMembersTable)
    .where(eq(swarmMembersTable.m, missionId))
    .all();
  const membersByName = new Map(allMembers.map((m) => [m.name, m]));
  const existingGroups = new Set(
    tx
      .select()
      .from(swarmGroupsTable)
      .where(eq(swarmGroupsTable.m, missionId))
      .all()
      .map((g) => g.alias),
  );

  // Determine parent & helper containment bounds
  const parentName = actor.kind === "member" ? actor.memberName : "coordinator";
  const parentRow = membersByName.get(parentName);
  const parentPolicy = parentRow
    ? (JSON.parse(parentRow.policy) as { ownedPaths?: string[]; allowedModels?: string[] })
    : {};

  // Depth check (default max depth 2: coordinator(0) -> worker(1) -> helper(2))
  if (actor.kind === "member") {
    const adderDepth = memberDepth(membersByName, actor.memberName);
    const nextDepth = adderDepth + 1;
    if (nextDepth > policy.maxDepth) {
      throw new SwarmDomainError({
        status: "blocked",
        code: "helper-depth-exceeded",
        message: `Helper nesting depth ${nextDepth} exceeds mission limit (${policy.maxDepth})`,
      });
    }
  }

  // Count & target names
  const isGroup = params.n !== undefined || params.tasks !== undefined;
  const count = params.tasks !== undefined ? params.tasks.length : (params.n ?? 1);
  if (count < 1 || count > policy.maxPerAdd) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "per-add-limit-exceeded",
      message: `Cannot add ${count} members at once (max ${policy.maxPerAdd})`,
    });
  }

  const liveCount = allMembers.filter((m) => m.state !== "killed" && m.state !== "retiring").length;
  if (liveCount + count > policy.maxLiveMembers) {
    throw new SwarmDomainError({
      status: "blocked",
      code: "live-member-limit",
      message: `Adding ${count} member(s) exceeds mission live limit (${policy.maxLiveMembers})`,
    });
  }

  // Validate base name & target names (unique forever per mission!)
  if (!MEMBER_NAME_RE.test(name) || RESERVED_MEMBER_NAMES.has(name)) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "invalid-member-name",
      message: `Member name "${name}" is invalid or reserved`,
    });
  }

  const targets: { memberName: string; briefText: string }[] = [];
  if (isGroup) {
    if (membersByName.has(name) || existingGroups.has(name)) {
      throw new SwarmDomainError({
        status: "conflict",
        code: "group-alias-collision",
        message: `Group alias "${name}" collides with an existing member or group`,
        currentRev: mission.rev,
      });
    }
    for (let i = 1; i <= count; i += 1) {
      const mName = `${name}-${i}`;
      if (!MEMBER_NAME_RE.test(mName) || RESERVED_MEMBER_NAMES.has(mName)) {
        throw new SwarmDomainError({
          status: "invalid",
          code: "invalid-member-name",
          message: `Generated member name "${mName}" is invalid`,
        });
      }
      if (membersByName.has(mName) || existingGroups.has(mName)) {
        throw new SwarmDomainError({
          status: "conflict",
          code: "member-name-exists",
          message: `Member name "${mName}" is already reserved in this mission`,
          currentRev: mission.rev,
        });
      }
      const shardTask = params.tasks?.[i - 1];
      const fullBrief = shardTask !== undefined ? `${brief}\n\nAssigned slice: ${shardTask}` : brief;
      targets.push({ memberName: mName, briefText: fullBrief });
    }
  } else {
    if (membersByName.has(name) || existingGroups.has(name)) {
      throw new SwarmDomainError({
        status: "conflict",
        code: "member-name-exists",
        message: `Member name "${name}" is already reserved in this mission`,
        currentRev: mission.rev,
      });
    }
    targets.push({ memberName: name, briefText: brief });
  }

  // Validate model against policy & helper bounds (helpers may never broaden allowed models)
  // An inherited model is re-validated against the current catalog like an explicit one.
  const inherited = parentRow ? (JSON.parse(parentRow.model) as ModelSpec) : policy.coordinatorModel;
  const chosenModel: ModelSpec =
    params.model ??
    {
      harness: inherited.harness,
      model: inherited.model,
      ...(inherited.effort === undefined ? {} : { effort: inherited.effort }),
    };

  const allowedSet =
    actor.kind === "member" &&
    actor.role !== "coordinator" &&
    Array.isArray(parentPolicy.allowedModels)
      ? parentPolicy.allowedModels
      : policy.allowedModels;
  if (!modelAllowedByPolicy(allowedSet, chosenModel)) {
    throw new SwarmDeniedError(
      "model-not-allowed",
      `Model "${chosenModel.model}" on "${chosenModel.harness}" is outside allowed mission policy`,
    );
  }
  const approvedModel = resolveApprovedModel(params.catalog, chosenModel);

  // Validate helper write-path containment (Section 3.3: helpers may never broaden adder's write set)
  const requestedPaths = (params.ownedPaths ?? []).map((p) => normalizeOwnedPath(p).path);
  if (actor.kind === "member" && actor.role !== "coordinator" && requestedPaths.length > 0) {
    const parentPaths = parentPolicy.ownedPaths ?? [];
    if (parentPaths.length === 0) {
      throw new SwarmDeniedError(
        "helper-write-escalation",
        "Read-only worker cannot grant write paths to a helper",
      );
    }
    for (const p of requestedPaths) {
      const covered = parentPaths.some((pp) => pathCoveredByPrefix(p, pp));
      if (!covered) {
        throw new SwarmDeniedError(
          "helper-write-escalation",
          `Helper path "${p}" exceeds adder's owned write set`,
        );
      }
    }
  }

  // Validate fork source if requested (Section 3.5 step 4).
  // Native `session.fork` is deferred to fenced `swarm.provision-session` AFTER replay/CAS/validation
  // so duplicate keys or stale revisions can never orphan a forked session.
  let forkBundleRef: string | null = null;
  let forkSourceMeta: { session: string; member: string; gen: number } | null = null;
  if (params.fork !== undefined) {
    const source = membersByName.get(params.fork);
    if (source === undefined) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "fork-source-not-found",
        message: `Fork source "${params.fork}" does not exist in this mission`,
      });
    }
    const canFork =
      actor.kind === "owner" ||
      (actor.kind === "member" &&
        (actor.role === "coordinator" ||
          source.name === actor.memberName ||
          source.parent === actor.memberName));
    if (!canFork) {
      throw new SwarmDeniedError("fork-denied", "Access denied");
    }
    if (
      source.state === "working" ||
      source.state === "queued" ||
      source.state === "operation-wait" ||
      source.state === "switching"
    ) {
      throw new SwarmDomainError({
        status: "conflict",
        code: "fork-source-unsettled",
        message: `Fork source "${source.name}" must be at a settled boundary (current state: ${source.state})`,
        currentRev: mission.rev,
      });
    }
    // Always materialize the sanitized warm bundle as the guaranteed fallback.
    const bundle = buildSanitizedHandoffBundleInTx({
      tx,
      artifacts,
      missionId,
      member: source,
      ownerPrincipal: actor.principalId,
      rootId: mission.rootId,
      now,
      forFork: true,
    });
    forkBundleRef = bundle.ref;
    const sourceGen = tx
      .select({ session: swarmGenerationsTable.session })
      .from(swarmGenerationsTable)
      .where(
        and(
          eq(swarmGenerationsTable.m, missionId),
          eq(swarmGenerationsTable.member, source.id),
          eq(swarmGenerationsTable.gen, source.gen),
          eq(swarmGenerationsTable.isCurrent, 1),
        ),
      )
      .get();
    if (sourceGen?.session) {
      forkSourceMeta = { session: sourceGen.session, member: source.name, gen: source.gen };
    }
  }

  // Resolve workspace layout
  const workspaceMode: WorkspaceMode =
    params.workspace ??
    (actor.kind === "member" && actor.role !== "coordinator" ? "inherit" : policy.defaultWorkspaceMode);

  const rootWorkspace = tx
    .select()
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, parentRow?.workspace ?? "ws_root")))
    .get();
  if (rootWorkspace === undefined) {
    throw new SwarmDomainError({
      status: "unavailable",
      code: "root-workspace-missing",
      message: "Mission root workspace is missing",
    });
  }

  // For `share` mode, create one cohort workspace shared across this add group
  let sharedWorkspaceId = rootWorkspace.id;
  if (workspaceMode === "share") {
    const cohortWsId = params.cohort ? `ws_cohort_${params.cohort}` : makeSwarmId("ws_share");
    const existingWs = tx
      .select()
      .from(swarmWorkspacesTable)
      .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, cohortWsId)))
      .get();
    if (existingWs === undefined) {
      createWorkspaceInTx({
        tx,
        missionId,
        id: cohortWsId,
        physicalKey: `${rootWorkspace.physicalKey}:share:${cohortWsId}`,
        mode: "share",
        rootPin: JSON.parse(rootWorkspace.rootPin) as RootPin,
        base: rootWorkspace.base,
        treeId: null,
        pathRef: rootWorkspace.pathRef,
        cacheId: rootWorkspace.cacheId,
        holder: `swarm:${missionId}:${cohortWsId}`,
        initialManifest: {},
        actorId: actor.principalId,
        epoch: mission.epoch,
        rev: mission.rev,
        now,
      });
    }
    sharedWorkspaceId = cohortWsId;
  }

  // Reserve group alias if explicit group
  if (isGroup) {
    tx.insert(swarmGroupsTable)
      .values({ m: missionId, alias: name, creator: actor.badge })
      .run();
  }

  // Determine inherited + requested channel subscriptions
  const channelSet = new Set<string>(["main", ...(params.channels ?? [])]);
  if (parentRow !== undefined) {
    const parentSubs = tx
      .select()
      .from(swarmSubscriptionsTable)
      .where(
        and(
          eq(swarmSubscriptionsTable.m, missionId),
          eq(swarmSubscriptionsTable.member, parentRow.name),
          isNull(swarmSubscriptionsTable.toSeq),
        ),
      )
      .all();
    for (const ps of parentSubs) channelSet.add(ps.channel);
  }

  const createdViews: MemberView[] = [];
  const briefSeqs: number[] = [];
  const commands: string[] = [];
  let latestRev = mission.rev;

  for (let idx = 0; idx < targets.length; idx += 1) {
    const target = targets[idx]!;
    const memberId = makeSwarmId("mem");

    // Determine workspace per member (`branch` gets its own workspace row)
    let memberWorkspaceId = sharedWorkspaceId;
    let physicalResource = rootWorkspace.physicalKey;
    if (workspaceMode === "branch") {
      memberWorkspaceId = makeSwarmId("ws_branch");
      physicalResource = `${rootWorkspace.physicalKey}:branch:${memberWorkspaceId}`;
      createWorkspaceInTx({
        tx,
        missionId,
        id: memberWorkspaceId,
        physicalKey: physicalResource,
        mode: "branch",
        rootPin: JSON.parse(rootWorkspace.rootPin) as RootPin,
        base: rootWorkspace.base,
        treeId: null,
        pathRef: rootWorkspace.pathRef,
        cacheId: rootWorkspace.cacheId,
        holder: `swarm:${missionId}:${memberWorkspaceId}`,
        initialManifest: {},
        actorId: actor.principalId,
        epoch: mission.epoch,
        rev: latestRev,
        now,
      });
    } else if (workspaceMode === "share") {
      const ws = tx
        .select()
        .from(swarmWorkspacesTable)
        .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, memberWorkspaceId)))
        .get()!;
      physicalResource = ws.physicalKey;
    }

    // Reserve ownership claims atomically BEFORE inserting member (only when not a fork; fork NEVER inherits claims!)
    const memberOwnedPaths = params.fork !== undefined ? [] : requestedPaths;
    if (memberOwnedPaths.length > 0 && idx === 0) {
      // Reserve paths for single member (or validate conflicts cleanly)
      reserveOwnershipClaimsInTx({
        tx,
        resource: physicalResource,
        missionId,
        nodeId: `__member:${target.memberName}`,
        memberName: target.memberName,
        paths: memberOwnedPaths,
        mode: "write",
        actorId: actor.principalId,
        now,
      });
    }

    const role: MemberRole = params.role ?? "worker";
    const memberPolicy = {
      ownedPaths: idx === 0 ? memberOwnedPaths : [],
      allowedModels: allowedSet ?? null,
      waitMode: "mentions",
      waitSince: 0,
      waitingOn: [],
    };

    tx.insert(swarmMembersTable)
      .values({
        m: missionId,
        id: memberId,
        name: target.memberName,
        role,
        parent: parentName,
        groupId: isGroup ? name : null,
        model: JSON.stringify(approvedModel),
        gen: 1,
        state: "provisioning",
        workspace: memberWorkspaceId,
        policy: JSON.stringify(memberPolicy),
        wait: null,
        reason: null,
        lastPost: null,
        lastActive: now,
        rev: 1,
      })
      .run();

    const startKey = `${missionId}:${memberId}:g1`;
    tx.insert(swarmGenerationsTable)
      .values({
        m: missionId,
        member: memberId,
        gen: 1,
        isCurrent: 1,
        startKey,
        session: null,
        mark: null,
        model: JSON.stringify(approvedModel),
        status: "reserved",
        handoffMode: forkBundleRef !== null ? "replayed" : null,
        bundleRef: forkBundleRef,
        previous: null,
        launched: null,
        ended: null,
      })
      .run();

    // Reserved coordination node per member for non-work turns (Section 3.7)
    tx.insert(swarmNodesTable)
      .values({
        m: missionId,
        id: `__coord:${target.memberName}`,
        thread: "__coordination",
        title: `Coordination (${target.memberName})`,
        kind: "coordination",
        estimate: null,
        creditedRounds: 0,
        state: "ready",
        required: 0,
        owner: target.memberName,
        reviewer: null,
        paths: "[]",
        criteria: "[]",
        waits: "[]",
        evidence: "[]",
        digest: null,
        rev: 1,
      })
      .run();

    // Create one normal public `@name brief` post on `main` (suppressing duplicate inbox entry since brief is seeded as startup delivery)
    const briefPost = makePostInTx({
      tx,
      artifacts,
      missionId,
      actor,
      key: `${key}:brief:${target.memberName}`,
      channel: "main",
      body: `@${target.memberName} ${target.briefText}`,
      kind: "brief",
      now,
      suppressRecipient: target.memberName,
      bypassMemberCheck: true,
    });
    briefSeqs.push(briefPost.seq);
    latestRev = briefPost.rev;

    // Seed member baseline cursor at its own brief seq so duplicate mention delivery is suppressed (Section 3.3)
    const mainFilterHash = sha256Hex("channel:main").slice(0, 16);
    tx.insert(swarmCursorsTable)
      .values({
        m: missionId,
        member: target.memberName,
        filterHash: mainFilterHash,
        throughSeq: briefPost.seq,
        sparseRanges: "[]",
        lastDelivered: briefPost.seq,
        rev: 1,
      })
      .run();

    // Subscribe member to channels starting from briefSeq
    for (const ch of channelSet) {
      const chExists = tx
        .select()
        .from(swarmChannelsTable)
        .where(and(eq(swarmChannelsTable.m, missionId), eq(swarmChannelsTable.name, ch)))
        .get();
      if (chExists !== undefined && chExists.state === "active") {
        tx.insert(swarmSubscriptionsTable)
          .values({
            m: missionId,
            channel: ch,
            member: target.memberName,
            fromSeq: briefPost.seq,
            toSeq: null,
          })
          .onConflictDoNothing()
          .run();
      }
    }

    const memberWorkspaceRow =
      memberWorkspaceId === rootWorkspace.id
        ? rootWorkspace
        : tx
            .select()
            .from(swarmWorkspacesTable)
            .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, memberWorkspaceId)))
            .get();

    // Enqueue provision command for supervisor
    const cmd = enqueueCommandInTx({
      tx,
      artifacts,
      missionId,
      actor,
      key: `${key}:provision:${target.memberName}`,
      kind: "provision",
      member: target.memberName,
      gen: 1,
      payload: {
        memberId,
        memberName: target.memberName,
        role,
        model: approvedModel,
        workspaceId: memberWorkspaceId,
        workspaceMode,
        missionWorkspaceMode: policy.defaultWorkspaceMode,
        repo: rootWorkspace.pathRef,
        base: rootWorkspace.base,
        cwd: memberWorkspaceRow?.pathRef ?? rootWorkspace.pathRef,
        ...(memberWorkspaceRow?.holder ? { holder: memberWorkspaceRow.holder } : {}),
        visibleActions: visibleActionsForRole(role),
        briefSeq: briefPost.seq,
        briefText: target.briefText,
        startKey,
        bundleRef: forkBundleRef,
        ...(forkSourceMeta !== null
          ? {
              forkSourceSession: forkSourceMeta.session,
              forkSourceMember: forkSourceMeta.member,
              forkSourceGen: forkSourceMeta.gen,
            }
          : {}),
      },
      now,
      sections: ["roster", "overview"],
      entityIds: [`member:${target.memberName}`],
    });
    commands.push(cmd.command);
    latestRev = cmd.rev;

    tx.emit(SwarmMemberAdded, {
      v: 1,
      mission: missionId,
      rev: latestRev,
      at: now,
      actorId: actor.principalId,
      commandId: cmd.command,
      epoch: mission.epoch,
      member: target.memberName,
      parent: parentName,
      role,
      briefSeq: briefPost.seq,
    });

    const inserted = tx
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, memberId)))
      .get()!;
    createdViews.push(buildMemberView(tx, missionId, inserted));
  }

  return {
    mission: missionId,
    rev: latestRev,
    members: createdViews,
    briefSeqs,
    commands,
  };
}

/**
 * Request an explicit settled-boundary model switch (`g -> g+1`) (Section 3.5).
 * NEVER triggered automatically by provider failures (NO 3B failover!).
 */
export function requestModelSwitchInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  actor: SwarmActor;
  key: string;
  expectedRev?: number;
  memberName: string;
  expectedGen: number;
  to: ModelSpec;
  allowLossy?: boolean;
  catalog: readonly CatalogModel[];
  now: number;
}): {
  mission: string;
  command: string;
  state: "pending" | "claimed" | "acknowledged" | "failed" | "uncertain" | "cancelled";
  rev: number;
  endTurn?: boolean;
} {
  const { tx, artifacts, missionId, actor, key, memberName, expectedGen, allowLossy, now } = params;
  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const member = tx
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, memberName)))
    .get();
  if (member === undefined) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "member-not-found",
      message: `Member "${memberName}" not found`,
    });
  }

  // Authority check: O or C can switch any; W can switch self or direct helper
  if (actor.kind === "member" && actor.role !== "coordinator") {
    const isSelf = actor.memberName === member.name;
    const isDirectHelper = member.parent === actor.memberName;
    if (!isSelf && !isDirectHelper) {
      throw new SwarmDeniedError("model-switch-denied", "Workers may only switch self or direct helpers");
    }
  }

  // Check expected generation
  if (member.gen !== expectedGen) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "generation-mismatch",
      message: `Member "${memberName}" is at generation ${member.gen}, expected ${expectedGen}`,
      currentRev: mission.rev,
    });
  }

  // Validate against approved catalog & mission policy (catalog check is never skipped)
  const to = resolveApprovedModel(params.catalog, params.to);
  const policy = { ...DEFAULT_MISSION_POLICY, ...(JSON.parse(mission.policy) as Partial<MissionPolicy>) };
  if (!modelAllowedByPolicy(policy.allowedModels, to)) {
    throw new SwarmDeniedError(
      "model-not-allowed",
      `Model "${to.model}" on "${to.harness}" is outside allowed mission policy`,
    );
  }
  if (policy.strictHistory && allowLossy !== true) {
    const currentModel = JSON.parse(member.model) as ModelSpec;
    if (currentModel.harness !== to.harness) {
      throw new SwarmDomainError({
        status: "blocked",
        code: "lossy-handoff-requires-approval",
        message: "Cross-harness replacement requires allowLossy=true on strict-history missions",
      });
    }
  }
  // Check idempotent retry BEFORE rejecting member.state === "switching".
  const existingCmd = tx
    .select({
      kind: swarmCommandsTable.kind,
      payloadJson: swarmCommandsTable.payloadJson,
    })
    .from(swarmCommandsTable)
    .where(
      and(
        eq(swarmCommandsTable.m, missionId),
        eq(swarmCommandsTable.actor, actor.principalId),
        eq(swarmCommandsTable.key, key),
      ),
    )
    .get();

  // Reject switches while unresolved operations exist (including operation-wait / queued)
  const state = member.state as MemberState;
  const isRetry = existingCmd?.kind === "switch-model";
  if (!isRetry && (state === "killed" || state === "retiring" || state === "switching")) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "member-not-switchable",
      message: `Cannot switch model while member is in state "${state}"`,
      currentRev: mission.rev,
    });
  }
  if (!isRetry && (state === "operation-wait" || state === "queued")) {
    throw new SwarmDomainError({
      status: "blocked",
      code: "operation-unresolved",
      message: `Cannot switch model while member "${memberName}" has an unresolved host operation (${state})`,
      retryable: true,
      retryCondition: "Wait until active host operation settles",
      currentRev: mission.rev,
    });
  }

  const isSelfWorking =
    actor.kind === "member" && actor.memberName === member.name && state === "working";
  if (!isRetry && state === "working" && !isSelfWorking) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "member-busy",
      message: `Cannot switch busy peer "${memberName}" while working; wait for settled boundary`,
      currentRev: mission.rev,
    });
  }

  const currentGen = tx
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
  if (currentGen?.ownsSession === 0) {
    throw new SwarmDeniedError("attached-session", "An attached coordinator cannot be replaced by Swarm");
  }
  const memberWorkspace = tx
    .select()
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, member.workspace)))
    .get();
  const nextGen = member.gen + 1;
  const nextStartKey = `${missionId}:${member.id}:g${nextGen}`;

  // Reuse existing bundleRef on idempotent retry so canonicalDigest matches cleanly.
  let bundleRef: string | null = null;
  let deferredUntilIdle = isSelfWorking;
  if (existingCmd !== undefined) {
    try {
      const prevPayload = JSON.parse(existingCmd.payloadJson) as {
        bundleRef?: unknown;
        deferredUntilIdle?: unknown;
      };
      if (typeof prevPayload.bundleRef === "string") bundleRef = prevPayload.bundleRef;
      if (typeof prevPayload.deferredUntilIdle === "boolean") {
        deferredUntilIdle = prevPayload.deferredUntilIdle;
      }
    } catch {
      // Fall through to build a bundle if historical payload is unreadable.
    }
  } else {
    bundleRef = buildSanitizedHandoffBundleInTx({
      tx,
      artifacts,
      missionId,
      member,
      ownerPrincipal: actor.principalId,
      rootId: mission.rootId,
      now,
      forFork: false,
    }).ref;
  }

  const cmd = enqueueCommandInTx({
    tx,
    artifacts,
    missionId,
    actor,
    key,
    expectedRev: params.expectedRev,
    kind: "switch-model",
    member: member.name,
    gen: member.gen,
    payload: {
      memberId: member.id,
      memberName: member.name,
      role: member.role,
      fromGen: member.gen,
      toGen: nextGen,
      startKey: nextStartKey,
      ...(currentGen?.ownsSession && currentGen.session && currentGen.ended === null
        ? { oldSession: currentGen.session }
        : {}),
      ...(memberWorkspace?.pathRef ? { cwd: memberWorkspace.pathRef } : {}),
      visibleActions: visibleActionsForRole(member.role as MemberRole),
      to,
      allowLossy: allowLossy === true,
      deferredUntilIdle,
      bundleRef,
    },
    now,
    sections: ["roster"],
    entityIds: [`member:${member.name}`],
  });

  if (!cmd.duplicate) {
    if (isSelfWorking) {
      const mPol = JSON.parse(member.policy) as Record<string, unknown>;
      tx.update(swarmMembersTable)
        .set({
          policy: JSON.stringify({ ...mPol, pendingSwitchCommand: cmd.command, pendingSwitchTo: to }),
          rev: member.rev + 1,
        })
        .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, member.id)))
        .run();
    } else {
      tx.update(swarmMembersTable)
        .set({ state: "switching", reason: `Switching to ${to.harness}/${to.model}`, rev: member.rev + 1 })
        .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, member.id)))
        .run();
      tx.emit(SwarmMemberChanged, {
        v: 1,
        mission: missionId,
        rev: cmd.rev,
        at: now,
        actorId: actor.principalId,
        commandId: cmd.command,
        epoch: mission.epoch,
        member: member.name,
        gen: member.gen,
        from: state,
        to: "switching",
        reason: `Switching to ${to.harness}/${to.model}`,
      });
    }
  }

  return {
    mission: cmd.mission,
    command: cmd.command,
    state: cmd.state,
    rev: cmd.rev,
    ...(isSelfWorking ? { endTurn: true } : {}),
  };
}

/**
 * Commit settled generation handoff `g -> g+1` after g+1 session is idle-opened and verified (Section 3.5).
 */
export function commitGenerationSwitchInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  memberId: string;
  fromGen: number;
  toGen: number;
  newSession: string;
  newMark: string;
  newModel: ModelSpec;
  handoffMode: "native" | "replayed" | "summarized";
  actorId: string;
  commandId?: string;
  now: number;
}): { bundleRef: string; rev: number } {
  const { tx, artifacts, missionId, memberId, fromGen, toGen, newSession, newMark, newModel, handoffMode, actorId, commandId, now } = params;
  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get()!;
  const member = tx
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, memberId)))
    .get()!;

  if (member.gen !== fromGen) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "generation-cas-failed",
      message: `Expected current generation ${fromGen}, found ${member.gen}`,
      currentRev: mission.rev,
    });
  }

  const bundle = buildSanitizedHandoffBundleInTx({
    tx,
    artifacts,
    missionId,
    member,
    ownerPrincipal: actorId,
    rootId: mission.rootId,
    now,
    forFork: false,
  });

  // Retire generation g
  tx.update(swarmGenerationsTable)
    .set({ isCurrent: 0, status: "ended", ended: now })
    .where(
      and(
        eq(swarmGenerationsTable.m, missionId),
        eq(swarmGenerationsTable.member, memberId),
        eq(swarmGenerationsTable.gen, fromGen),
      ),
    )
    .run();

  // Bind generation g+1 as current
  const startKey = `${missionId}:${memberId}:g${toGen}`;
  tx.insert(swarmGenerationsTable)
    .values({
      m: missionId,
      member: memberId,
      gen: toGen,
      isCurrent: 1,
      startKey,
      session: newSession,
      mark: newMark,
      model: JSON.stringify(newModel),
      status: "bound",
      handoffMode,
      bundleRef: bundle.ref,
      previous: fromGen,
      launched: now,
      ended: null,
    })
    .run();

  const nextRev = mission.rev + 1;
  tx.update(swarmMembersTable)
    .set({
      gen: toGen,
      model: JSON.stringify(newModel),
      state: "waiting",
      reason: null,
      lastActive: now,
      rev: member.rev + 1,
    })
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, memberId)))
    .run();

  tx.update(swarmMissionsTable)
    .set({ rev: nextRev, updated: now })
    .where(eq(swarmMissionsTable.id, missionId))
    .run();

  emitSwarmRecord(
    tx,
    SwarmGenerationBound,
    {
      v: 1,
      mission: missionId,
      rev: nextRev,
      at: now,
      actorId,
      ...(commandId === undefined ? {} : { commandId }),
      epoch: mission.epoch,
      member: member.name,
      gen: toGen,
      session: newSession,
      model: newModel,
      previous: fromGen,
      bundleRef: bundle.ref,
    },
    {
      mission: missionId,
      rev: nextRev,
      at: now,
      actorId,
      ...(commandId === undefined ? {} : { commandId }),
      epoch: mission.epoch,
      sections: ["roster"],
      entityIds: [`member:${member.name}`],
      actionable: true,
    },
  );

  return { bundleRef: bundle.ref, rev: nextRev };
}

/** Build sanitized replay/handoff bundle excluding hidden reasoning, secrets, or tokens (Section 3.5). */
export function buildSanitizedHandoffBundleInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  member: typeof swarmMembersTable.$inferSelect;
  ownerPrincipal: string;
  rootId: string;
  now: number;
  forFork: boolean;
}): { ref: string; digest: string } {
  const { tx, artifacts, missionId, member, ownerPrincipal, rootId, now, forFork } = params;
  const maxBundleBytes = 18 * 1024;
  const recentPosts = tx
    .select()
    .from(swarmPostsTable)
    .where(eq(swarmPostsTable.m, missionId))
    .orderBy(desc(swarmPostsTable.seq))
    .limit(24)
    .all()
    .reverse()
    .map((p) => ({
      seq: p.seq,
      channel: p.channel,
      author: p.author,
      kind: p.kind,
      preview: p.preview.slice(0, 160),
      bodyRef: p.bodyRef,
    }));

  const allNodes = tx
    .select()
    .from(swarmNodesTable)
    .where(eq(swarmNodesTable.m, missionId))
    .all()
    .filter((n) => n.kind !== "coordination");

  const assignedNodes = allNodes
    .filter((n) => n.owner === member.name)
    .slice(0, 16)
    .map((n) => ({ id: n.id, title: n.title.slice(0, 120), state: n.state, digest: n.digest }));

  const workSummary = allNodes
    .slice(0, 16)
    .map((n) => ({
      id: n.id,
      title: n.title.slice(0, 100),
      state: n.state,
      owner: n.owner,
      required: n.required === 1,
    }));

  const decisions = tx
    .select({
      id: swarmDecisionsTable.id,
      state: swarmDecisionsTable.state,
      question: swarmDecisionsTable.question,
      answerJson: swarmDecisionsTable.answerJson,
    })
    .from(swarmDecisionsTable)
    .where(eq(swarmDecisionsTable.m, missionId))
    .orderBy(desc(swarmDecisionsTable.created))
    .limit(12)
    .all()
    .reverse()
    .map((d) => ({
      id: d.id,
      state: d.state,
      question: d.question.slice(0, 180),
      ...(d.answerJson ? { answer: d.answerJson.slice(0, 120) } : {}),
    }));

  let sourceModel: { harness: string; model: string; effort?: string } | undefined;
  try {
    const parsedModel = JSON.parse(member.model) as Partial<ModelSpec>;
    if (typeof parsedModel.harness === "string" && typeof parsedModel.model === "string") {
      sourceModel = {
        harness: parsedModel.harness,
        model: parsedModel.model,
        ...(typeof parsedModel.effort === "string" ? { effort: parsedModel.effort } : {}),
      };
    }
  } catch {
    // Omit malformed historical model spec
  }

  const policy = JSON.parse(member.policy) as { ownedPaths?: string[] };
  const payload = {
    v: 1,
    mission: missionId,
    sourceMember: member.name,
    sourceRole: member.role,
    sourceState: member.state,
    ...(sourceModel ? { sourceModel } : {}),
    sourceGeneration: member.gen,
    forFork,
    // Fork NEVER transfers ownership claims or write rights (Section 3.5 step 4)
    ownedPaths: forFork ? [] : (policy.ownedPaths ?? []).slice(0, 32),
    assignedNodes: forFork ? [] : assignedNodes,
    workSummary,
    decisions,
    visibleHistory: recentPosts,
    createdAt: now,
  };

  // Guarantee bundle fits inside a single 24 KiB artifact chunk read.
  const encoder = new TextEncoder();
  let text = JSON.stringify(payload, null, 2);
  while (encoder.encode(text).byteLength > maxBundleBytes && payload.visibleHistory.length > 0) {
    payload.visibleHistory.shift();
    text = JSON.stringify(payload, null, 2);
  }
  while (encoder.encode(text).byteLength > maxBundleBytes && payload.decisions.length > 0) {
    payload.decisions.shift();
    text = JSON.stringify(payload, null, 2);
  }
  while (encoder.encode(text).byteLength > maxBundleBytes && payload.workSummary.length > 0) {
    payload.workSummary.pop();
    text = JSON.stringify(payload, null, 2);
  }

  return artifacts.storeTextInTx(tx, {
    mission: missionId,
    owner: ownerPrincipal,
    rootId,
    purpose: "handoff",
    text,
    mime: "application/json",
    now,
  });
}

/**
 * Request permanent retirement (`swarm.kill`) with strict ACL and helper reparenting (Section 3.3 & 3.9).
 */
export function requestKillInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  actor: SwarmActor;
  key: string;
  expectedRev?: number;
  memberName: string;
  expectedGen: number;
  reason: string;
  cascade?: boolean;
  now: number;
}) {
  const { tx, artifacts, missionId, actor, key, memberName, expectedGen, reason, cascade, now } = params;
  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  const target = tx
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, memberName)))
    .get();
  if (target === undefined) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "member-not-found",
      message: `Member "${memberName}" not found`,
    });
  }

  // ACL checks (Section 3.8 & 3.9):
  // - Coordinator cannot be deleted by external delegate or worker/coordinator
  if (target.role === "coordinator" && actor.kind !== "owner" && actor.kind !== "internal") {
    throw new SwarmDeniedError("cannot-kill-coordinator", "Only owner may retire coordinator");
  }
  if (cascade === true && actor.kind !== "owner") {
    throw new SwarmDeniedError("cascade-owner-only", "Cascade retirement requires explicit owner authority");
  }
  if (actor.kind === "member" && actor.role !== "coordinator") {
    if (target.parent !== actor.memberName) {
      throw new SwarmDeniedError("kill-direct-helper-only", "Workers may only kill their own direct helpers");
    }
  }

  if (target.gen !== expectedGen) {
    throw new SwarmDomainError({
      status: "conflict",
      code: "generation-mismatch",
      message: `Member "${memberName}" is at generation ${target.gen}, expected ${expectedGen}`,
      currentRev: mission.rev,
    });
  }
  if (target.state === "killed") {
    throw new SwarmDomainError({
      status: "conflict",
      code: "already-killed",
      message: `Member "${memberName}" is already permanently killed`,
      currentRev: mission.rev,
    });
  }

  // Cancel any older pending commands for this member BEFORE enqueuing the kill command!
  cancelPendingCommandsInTx(tx, missionId, target.name);

  const cmd = enqueueCommandInTx({
    tx,
    artifacts,
    missionId,
    actor,
    key,
    expectedRev: params.expectedRev,
    kind: "kill",
    member: target.name,
    gen: target.gen,
    payload: {
      memberId: target.id,
      memberName: target.name,
      expectedGen,
      reason,
      cascade: cascade === true,
    },
    now,
    sections: ["roster", "overview"],
    entityIds: [`member:${target.name}`],
  });

  if (!cmd.duplicate) {
    const prevState = target.state as MemberState;
    tx.update(swarmMembersTable)
      .set({ state: "retiring", reason, rev: target.rev + 1 })
      .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, target.id)))
      .run();

    tx.emit(SwarmMemberChanged, {
      v: 1,
      mission: missionId,
      rev: cmd.rev,
      at: now,
      actorId: actor.principalId,
      commandId: cmd.command,
      epoch: mission.epoch,
      member: target.name,
      gen: target.gen,
      from: prevState,
      to: "retiring",
      reason,
    });
  }

  return {
    mission: cmd.mission,
    command: cmd.command,
    state: cmd.state,
    rev: cmd.rev,
  };
}

/**
 * Finalize permanent retirement: mark tombstone `killed`, end generation, release member's claims,
 * reparent surviving helpers to nearest live ancestor (or coordinator), and protect dirty/unlanded workspaces!
 */
export function finalizeKillInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  memberName: string;
  reason: string;
  cascade: boolean;
  workspaceDirtyOrUnlanded?: boolean;
  actorId: string;
  now: number;
}): { reparented: string[]; workspaceState: string } {
  const { tx, artifacts, missionId, memberName, reason, cascade, actorId, now } = params;
  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get()!;

  const allMembers = tx
    .select()
    .from(swarmMembersTable)
    .where(eq(swarmMembersTable.m, missionId))
    .all();
  const byName = new Map(allMembers.map((m) => [m.name, m]));
  const target = byName.get(memberName);
  if (target === undefined) return { reparented: [], workspaceState: "active" };

  // Collect targets to retire (target alone, or subtree if cascade)
  const toKill = [target];
  if (cascade) {
    const queue = [target.name];
    while (queue.length > 0) {
      const parent = queue.shift()!;
      for (const m of allMembers) {
        if (m.parent === parent && m.state !== "killed") {
          toKill.push(m);
          queue.push(m.name);
        }
      }
    }
  }
  const killSet = new Set(toKill.map((m) => m.name));

  // Find nearest live ancestor for reparenting surviving direct helpers
  let newParent = target.parent ?? "coordinator";
  const visited = new Set<string>();
  while (killSet.has(newParent) || (byName.get(newParent)?.state === "killed")) {
    if (visited.has(newParent)) {
      newParent = "coordinator";
      break;
    }
    visited.add(newParent);
    newParent = byName.get(newParent)?.parent ?? "coordinator";
  }

  for (const m of toKill) {
    const prevState = m.state as MemberState;
    tx.update(swarmMembersTable)
      .set({ state: "killed", reason, wait: null, rev: m.rev + 1 })
      .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, m.id)))
      .run();

    tx.update(swarmGenerationsTable)
      .set({ isCurrent: 0, status: "ended", ended: now })
      .where(and(eq(swarmGenerationsTable.m, missionId), eq(swarmGenerationsTable.member, m.id)))
      .run();

    // Release ONLY this member's claims in THIS mission
    releaseOwnershipClaimsInTx({
      tx,
      missionId,
      memberName: m.name,
      actorId,
      now,
    });

    // Return unfinished work nodes assigned to killed executor back to `ready` (never mark complete!)
    tx.update(swarmNodesTable)
      .set({ state: "ready", owner: null })
      .where(
        and(
          eq(swarmNodesTable.m, missionId),
          eq(swarmNodesTable.owner, m.name),
          inArray(swarmNodesTable.state, ["claimed", "running"]),
        ),
      )
      .run();

    tx.emit(SwarmMemberChanged, {
      v: 1,
      mission: missionId,
      rev: mission.rev,
      at: now,
      actorId,
      epoch: mission.epoch,
      member: m.name,
      gen: m.gen,
      from: prevState,
      to: "killed",
      reason,
    });
  }

  // Reparent surviving helpers & notify them on board
  const reparented: string[] = [];
  if (!cascade) {
    for (const m of allMembers) {
      if (m.parent === target.name && m.state !== "killed" && !killSet.has(m.name)) {
        tx.update(swarmMembersTable)
          .set({ parent: newParent, rev: m.rev + 1 })
          .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, m.id)))
          .run();
        reparented.push(m.name);
      }
    }
    if (reparented.length > 0) {
      makePostInTx({
        tx,
        artifacts,
        missionId,
        actor: { kind: "internal", principalId: actorId, badge: "system" },
        key: `reparent:${target.name}:${now}`,
        channel: "main",
        body: `${reparented.map((r) => `@${r}`).join(" ")} Your parent ${target.name} was retired (${reason}). Report to @${newParent}.`,
        kind: "system",
        now,
        bypassMemberCheck: true,
      });
    }
  }

  // Workspace protection: NEVER remove inherit checkout or dirty/unlanded managed worktree!
  const ws = tx
    .select()
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, target.workspace)))
    .get();
  let workspaceState = ws?.state ?? "active";
  if (ws !== undefined && ws.mode !== "inherit") {
    const remainingRefs = workspaceRefCount(tx, missionId, ws.id);
    if (remainingRefs === 0) {
      workspaceState =
        params.workspaceDirtyOrUnlanded === true || ws.landedRef === null
          ? "dirty-retained"
          : "retained";
      tx.update(swarmWorkspacesTable)
        .set({ state: workspaceState })
        .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, ws.id)))
        .run();
    }
  }

  return { reparented, workspaceState };
}

/** Convenience lookup for listing mission roster members cleanly. */
export function listRosterViews(db: PluginDb, missionId: string): MemberView[] {
  const rows = db.client
    .select()
    .from(swarmMembersTable)
    .where(eq(swarmMembersTable.m, missionId))
    .orderBy(asc(swarmMembersTable.name))
    .all();
  return rows.map((r) => buildMemberView(db, missionId, r));
}
