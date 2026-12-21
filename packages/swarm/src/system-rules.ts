import { and, eq } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import type {
  EnvironmentContextProvider,
  EnvironmentSection,
  EnvironmentSnapshot,
} from "@niwa-labs/niwa/sessions/records";

import { swarmCommandsTable, swarmMembersTable, swarmRunsTable } from "./db.ts";

export type SwarmSystemRole = "member" | "coordinator";

export const SWARM_SYSTEM_PROVIDER_ID = "rules";
export const SWARM_SYSTEM_SECTION_ID = "operating-rules";

export const SWARM_BASE_SYSTEM_RULES = [
  "[Niwa Swarm Rules]",
  "- `@name` is a wakeup doorbell, never a CC: `@mention` only who acts next (`@all` only for swarm-wide rules).",
  "- Peer handoffs mention only the peer; `@coordinator` only for final deliverables, blockers/decisions, or when no next peer exists.",
  "- Mark final completion with `[done]` after the `@mention`. Cite earlier posts by `#seq` instead of recapping. No greetings or empty ACKs.",
  "- Park via `swarm.wait` and end your turn when waiting; never poll.",
].join("\n");

export const SWARM_COORDINATOR_ADDENDUM = [
  "[Coordinator]",
  "- Keep turns short; don't sit in long technical work while workers wait.",
  "- Briefs are everything a fresh worker gets: state scope, boundaries, key facts, and what \"done\" looks like. Adapt detail to the model: fast/economical models (e.g. DeepSeek) get an explicit step-by-step plan, invariants, and concrete test cases; strong frontier models get boundaries and acceptance criteria.",
  "- Verifiers check contracts and cross-slice regressions, batch defects by `@name` to authors, never edit product files, and delete temp check scripts when done.",
  "- Use `fork` for warm context, `swarm.model` for quota/model switches (`kill` is permanent, never pause via kill), and `swarm.channel` + `@#channel` to split 8+ worker swarms by area.",
  "- `swarm.reverse.answer` for worker requests (deny unnecessary out-of-workspace reads); `swarm.decision` only for owner approval.",
].join("\n");

export const SWARM_COORDINATOR_SYSTEM_RULES = `${SWARM_BASE_SYSTEM_RULES}\n\n${SWARM_COORDINATOR_ADDENDUM}`;

const SUPERVISOR_START_REVISION_RE =
  /^([^/]+)\/(?:[^#]*\.)?(?:label:)?cmd-(cmd_[A-Za-z0-9_-]+)-f\d+-start(?:#\d+)?$/;

function isSwarmActionList(actions: readonly string[] | undefined): boolean {
  return actions !== undefined && actions.includes("swarm.post") && actions.includes("swarm.read");
}

function hasCoordinatorAction(actions: readonly string[] | undefined): boolean {
  return actions !== undefined && (
    actions.includes("swarm.add") ||
    actions.includes("swarm.finish") ||
    actions.includes("swarm.reverse.answer")
  );
}

/**
 * Detect whether a launch snapshot explicitly exposes Swarm actions (`swarm.post` + `swarm.read`)
 * via `tools.allow`, and whether it carries coordinator capabilities (`swarm.add` or `swarm.finish`).
 */
export function detectSwarmRoleFromSnapshot(snapshot: EnvironmentSnapshot): SwarmSystemRole | undefined {
  const allow = snapshot.tools.allow;
  if (!isSwarmActionList(allow)) return undefined;
  return hasCoordinatorAction(allow) ? "coordinator" : "member";
}

/**
 * Detect a `swarm-supervisor` session launch from `snapshot.revision` backed by the plugin database
 * (`swarm_runs` + `swarm_commands` + `swarm_members`). Returns `undefined` for non-Swarm launches.
 */
export function detectSwarmRoleFromDb(
  db: PluginDb | undefined,
  snapshot: EnvironmentSnapshot,
): SwarmSystemRole | undefined {
  if (!db?.open) return undefined;
  const match = SUPERVISOR_START_REVISION_RE.exec(snapshot.revision);
  if (match === null) return undefined;
  const runId = match[1];
  const cmdId = match[2];
  if (!runId || !cmdId) return undefined;

  const runRow = db.client
    .select({ m: swarmRunsTable.m })
    .from(swarmRunsTable)
    .where(eq(swarmRunsTable.run, runId))
    .get();
  if (runRow === undefined) return undefined;

  const cmdRow = db.client
    .select({
      kind: swarmCommandsTable.kind,
      member: swarmCommandsTable.member,
      payloadJson: swarmCommandsTable.payloadJson,
    })
    .from(swarmCommandsTable)
    .where(and(eq(swarmCommandsTable.m, runRow.m), eq(swarmCommandsTable.id, cmdId)))
    .get();
  if (cmdRow === undefined || (cmdRow.kind !== "provision" && cmdRow.kind !== "switch-model")) {
    return undefined;
  }

  if (cmdRow.member !== null) {
    const memberRow = db.client
      .select({ role: swarmMembersTable.role })
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, runRow.m), eq(swarmMembersTable.name, cmdRow.member)))
      .get();
    if (memberRow !== undefined) {
      return memberRow.role === "coordinator" ? "coordinator" : "member";
    }
  }

  try {
    const payload = JSON.parse(cmdRow.payloadJson) as {
      role?: unknown;
      visibleActions?: unknown;
    };
    if (payload.role === "coordinator") return "coordinator";
    if (Array.isArray(payload.visibleActions)) {
      const actions = payload.visibleActions.filter((v): v is string => typeof v === "string");
      return hasCoordinatorAction(actions) ? "coordinator" : "member";
    }
  } catch {
    // Fall back to base member rules if payload JSON cannot be parsed.
  }
  return "member";
}

/**
 * Build constant `systemAppend` sections for Swarm sessions (empty array for non-Swarm sessions).
 */
export function swarmSystemSections(
  snapshot: EnvironmentSnapshot,
  db?: PluginDb,
): readonly EnvironmentSection[] {
  const role = detectSwarmRoleFromSnapshot(snapshot) ?? detectSwarmRoleFromDb(db, snapshot);
  if (role === undefined) return [];
  return [
    {
      id: SWARM_SYSTEM_SECTION_ID,
      tier: "constant",
      channel: "systemAppend",
      fallbackToTurn: true,
      text: role === "coordinator" ? SWARM_COORDINATOR_SYSTEM_RULES : SWARM_BASE_SYSTEM_RULES,
    },
  ];
}

export function createSwarmEnvironmentContextProvider(db?: PluginDb): EnvironmentContextProvider {
  return {
    id: SWARM_SYSTEM_PROVIDER_ID,
    sections(snapshot) {
      return swarmSystemSections(snapshot, db);
    },
  };
}
