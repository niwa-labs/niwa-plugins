import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { and, eq } from "drizzle-orm";
import { providerWrote, runIdOfPrincipal } from "@niwa-labs/niwa/core";
import type { Caller } from "@niwa-labs/niwa/core";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import {
  RunFinished,
  RunPauseRequested,
  RunRequested,
  RunSuperseded,
  storedEntry,
  workflowsOf,
} from "@niwa-labs/niwa/workflow/records";
import type { SwarmActor } from "./acl.ts";
import { SWARM_BUILTIN_WORKFLOW_NAME, SwarmDeniedError } from "./contracts.ts";
import type { RootPin } from "./contracts.ts";
import { swarmLaunchKeysTable, swarmMissionsTable, swarmWorkspacesTable } from "./db.ts";

/** Exact, host-owned allowlist for the installed dev/start builtin. No glob syntax. */
export interface DevStartPolicy {
  readonly roots: readonly {
    readonly id: string;
    readonly local: string;
    readonly profiles: readonly string[];
  }[];
}

export function callerRun(caller: Caller): string | undefined {
  return caller.kind === "client" && caller.principal?.kind === "run"
    ? runIdOfPrincipal(String(caller.principal.id))
    : undefined;
}

/** A matching filename, an input label and a script-provided workflow name are all insufficient. */
export function trustedBuiltinRun(api: PluginApi, run: string, plugin: string, name: string) {
  const journal = api.journal?.();
  if (journal === undefined) return;
  const rows = journal.find({ type: RunRequested.name, field: "run", equals: run });
  if (rows.length !== 1 || rows[0]!.actor.issuedBy !== "workflow") return;
  const request = RunRequested.schema.parse(rows[0]!.data);
  if (!request.workflow || !request.version || request.hash !== request.version) return;
  const registered = workflowsOf(journal).find((entry) => entry.id === request.workflow);
  if (registered?.builtin?.plugin !== plugin || registered.builtin.name !== name) return;
  const version = registered.versions.find((entry) => entry.version === request.version);
  if (!version || version.candidate || version.superseded || version.broken) return;
  if (storedEntry(api.home(), request.workflow, request.version) !== request.file) return;
  return request;
}

export function devStartActor(
  api: PluginApi,
  policy: DevStartPolicy | undefined,
  caller: Caller,
  devStartRun?: string,
): Extract<SwarmActor, { kind: "external" }> | undefined {
  if (devStartRun !== undefined && caller.kind !== "host") {
    throw new SwarmDeniedError("dev-start-policy", "Access denied");
  }
  const run = devStartRun ?? callerRun(caller);
  if (!policy || !run || !trustedBuiltinRun(api, run, "dev", "start")) {
    if (devStartRun !== undefined) throw new SwarmDeniedError("dev-start-policy", "Access denied");
    return;
  }
  const journal = api.journal!()!;
  for (const type of [RunFinished.name, RunSuperseded.name]) {
    if (journal.find({ type, field: "run", equals: run }).length > 0) {
      throw new SwarmDeniedError("dev-start-inactive", "Access denied");
    }
  }
  if (journal.find({ type: RunPauseRequested.name, field: "run", equals: run })
    .some((rec) => providerWrote(rec, "workflow") && RunPauseRequested.schema.parse(rec.data).kind === "deadline")) {
    throw new SwarmDeniedError("dev-start-expired", "Access denied");
  }
  return { kind: "external", principalId: `run:${run}`, badge: "dev/start" };
}

export function checkDevStartRoot(
  policy: DevStartPolicy,
  pin: RootPin,
  profile: string,
  resolved?: { id: string; rev: number; local: string },
): void {
  const allowed = policy.roots.some((root) =>
    root.id === pin.id && root.profiles.includes(profile) && isAbsolute(root.local) &&
    (resolved === undefined ||
      (resolved.id === pin.id && resolved.rev === pin.rev && isAbsolute(resolved.local) &&
        realpathSync(root.local) === realpathSync(resolved.local))),
  );
  if (!allowed) throw new SwarmDeniedError("dev-start-root-denied", "Access denied");
}

export function checkDevStartMission(
  api: PluginApi,
  policy: DevStartPolicy,
  principalId: string,
  mission: string,
): void {
  const owned = api.db.client.select({
    rootId: swarmMissionsTable.rootId,
    profile: swarmMissionsTable.profile,
    pin: swarmMissionsTable.rootPin,
    local: swarmWorkspacesTable.pathRef,
  }).from(swarmLaunchKeysTable)
    .innerJoin(swarmMissionsTable, eq(swarmMissionsTable.id, swarmLaunchKeysTable.m))
    .innerJoin(swarmWorkspacesTable, eq(swarmWorkspacesTable.m, swarmLaunchKeysTable.m))
    .where(and(
      eq(swarmLaunchKeysTable.m, mission),
      eq(swarmLaunchKeysTable.principal, principalId),
      eq(swarmLaunchKeysTable.authority, "dev/start"),
      eq(swarmWorkspacesTable.id, "ws_root"),
    )).get();
  if (!owned?.local) throw new SwarmDeniedError("dev-start-mission-denied", "Access denied");
  const pin = JSON.parse(owned.pin) as RootPin;
  checkDevStartRoot(policy, pin, owned.profile, { id: owned.rootId, rev: pin.rev, local: owned.local });
}

/** Only an actual, host-started supervisor for this reservation, or its own continuation, can bind. */
export function supervisorCanBind(api: PluginApi, run: string, mission: string, epoch: number): boolean {
  const request = trustedBuiltinRun(api, run, "swarm", SWARM_BUILTIN_WORKFLOW_NAME);
  if (!request) return false;
  const args = request.args as { mission?: unknown; epoch?: unknown; policyHash?: unknown } | null;
  const row = api.db.client.select().from(swarmMissionsTable).where(eq(swarmMissionsTable.id, mission)).get();
  if (!row || row.epoch !== epoch || args?.mission !== mission ||
      args.epoch !== epoch || args.policyHash !== row.policyHash) return false;
  if (row.run === run) return true;
  if (row.run !== null) return request.continuedFrom === row.run && epoch > 1;
  const source = api.journal!()!.find({ type: RunRequested.name, field: "run", equals: run })[0]!;
  return epoch >= 1 && source.actor.kind === "host" &&
    source.id.startsWith(`swarm-supervisor/${mission}/${epoch}/emit/`) && !request.resumedFrom && !request.continuedFrom;
}
