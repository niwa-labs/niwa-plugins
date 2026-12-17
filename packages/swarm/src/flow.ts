/**
 * Replay-safe workflow script helpers exported from `@niwa-labs/niwa-swarm/flow`:
 * `startMission`, `inspectMission`, `awaitMission` (Section 3.1).
 *
 * Uses workflow script globals (`call`, `wait`, `now`) read dynamically at call time so this
 * module pulls in no host runtime. Leaves `@niwa-labs/flow.swarm` completely untouched.
 */

import type { WorktreeCleanupPolicy } from "@niwa-labs/niwa/git/records";
import type { GoalInput, MissionRow, MissionState, RootPin } from "./contracts.ts";
import { SwarmClosed } from "./records.ts";
import { swarmLaunch, swarmStatus } from "./actions.ts";

export type Duration = number | string;

interface ScriptGlobals {
  call(name: string, input: unknown, opts?: { key?: string; label?: string }): Promise<any>;
  wait(
    query: { types: readonly [typeof SwarmClosed]; filter?: Record<string, unknown>; from?: number },
    opts?: { from?: number; timeout?: Duration; label?: string },
  ): Promise<{ data: { outcome: "completed" | "cancelled" | "failed"; receiptRef: string; retainedAssets: string[] }; at: number } | { timedOut: true }>;
  now(opts?: { label?: string }): Promise<number>;
}

function scriptGlobals(): ScriptGlobals {
  const g = globalThis as unknown as Partial<ScriptGlobals>;
  for (const name of ["call", "wait", "now"] as const) {
    if (typeof g[name] !== "function") {
      throw new Error(`@niwa-labs/swarm/flow runs inside a workflow script: "${name}" is not a global here`);
    }
  }
  return g as ScriptGlobals;
}

export interface StartMissionOptions {
  readonly rootPin: RootPin;
  readonly profile: string;
  readonly autoStartCoordinator?: boolean;
  readonly goal?: GoalInput;
  readonly goalRef?: string;
  readonly policyRev?: number;
  readonly cleanup?: WorktreeCleanupPolicy;
}

export interface StartMissionResult {
  readonly mission: string;
  readonly run?: string;
  readonly state?: "creating" | "manual";
  readonly rev: number;
  readonly open_board: string;
}

/** Idempotently launch a new independent Swarm mission from a workflow script. */
export async function startMission(
  key: string,
  opts: StartMissionOptions,
): Promise<StartMissionResult> {
  const api = scriptGlobals();
  return (await api.call(
    swarmLaunch.name,
    {
      rootPin: opts.rootPin,
      profile: opts.profile,
      ...(opts.autoStartCoordinator === undefined ? {} : { autoStartCoordinator: opts.autoStartCoordinator }),
      ...(opts.goal === undefined ? {} : { goal: opts.goal }),
      ...(opts.goalRef === undefined ? {} : { goalRef: opts.goalRef }),
      ...(opts.policyRev === undefined ? {} : { policyRev: opts.policyRev }),
      ...(opts.cleanup === undefined ? {} : { cleanup: opts.cleanup }),
      key,
    },
    { key: `${key}-launch` },
  )) as StartMissionResult;
}

/** Read the current status and roster of a Swarm mission by explicit mission id. */
export async function inspectMission(
  key: string,
  mission: string,
): Promise<MissionRow & { run?: string | null; boardSeq: number }> {
  const api = scriptGlobals();
  return (await api.call(swarmStatus.name, { mission }, { key: `${key}-status` })) as MissionRow & {
    run?: string | null;
    boardSeq: number;
  };
}

export type AwaitMissionOutcome =
  | { readonly outcome: "completed" | "cancelled" | "failed"; readonly receiptRef?: string; readonly retainedAssets: string[] }
  | { readonly outcome: "timed-out"; readonly state: MissionState };

/** Wait durably until an explicit Swarm mission reaches a terminal state or `timeout` elapses. */
export async function awaitMission(
  key: string,
  opts: { readonly mission: string; readonly timeout?: Duration },
): Promise<AwaitMissionOutcome> {
  const api = scriptGlobals();
  const initial = await inspectMission(`${key}-pre`, opts.mission);
  if (initial.state === "completed" || initial.state === "cancelled" || initial.state === "failed") {
    return { outcome: initial.state, retainedAssets: [] };
  }
  const waited = await api.wait(
    { types: [SwarmClosed], filter: { mission: opts.mission }, from: 0 },
    {
      ...(opts.timeout === undefined ? {} : { timeout: opts.timeout }),
      label: `${key}-wait`,
    },
  );
  if ("timedOut" in waited) {
    const after = await inspectMission(`${key}-post`, opts.mission);
    if (after.state === "completed" || after.state === "cancelled" || after.state === "failed") {
      return { outcome: after.state, retainedAssets: [] };
    }
    return { outcome: "timed-out", state: after.state };
  }
  return {
    outcome: waited.data.outcome,
    receiptRef: waited.data.receiptRef,
    retainedAssets: waited.data.retainedAssets,
  };
}
