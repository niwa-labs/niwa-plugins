import { and, asc, desc, eq, gt, inArray, isNotNull, lt, or } from "drizzle-orm";
import { principalOf } from "@niwa-labs/niwa/core";
import type { OperationId } from "@niwa-labs/niwa/core";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { sessionOverview } from "@niwa-labs/niwa/sessions/records";
import { RunFinished, RunRequested, workflowStart, workflowsOf } from "@niwa-labs/niwa/workflow/records";
import { swarmPreflight } from "./actions.ts";
import { ensureMissionExists } from "./acl.ts";
import type { SwarmArtifactRegistry } from "./artifacts.ts";
import { runMissionCleanup } from "./cleanup.ts";
import { SWARM_BUILTIN_WORKFLOW_NAME, SwarmDomainError, TERMINAL_MISSION_STATES, openBoardPath } from "./contracts.ts";
import type { CatalogModel, MissionState, ModelSpec, RootPin } from "./contracts.ts";
import { swarmCommandsTable, swarmLaunchKeysTable, swarmMissionsTable, swarmRunsTable, swarmWorkspacesTable } from "./db.ts";
import { supervisorCanBind } from "./launch-policy.ts";
import { resolveApprovedModel } from "./roster.ts";

function unavailable(message: string) {
  return new SwarmDomainError({ status: "unavailable", code: "supervisor-unavailable", message });
}

function registeredSupervisor(api: PluginApi) {
  const journal = api.journal?.();
  const workflow = journal && workflowsOf(journal).find((entry) =>
    entry.builtin?.plugin === "swarm" && entry.builtin.name === SWARM_BUILTIN_WORKFLOW_NAME);
  if (!workflow || workflow.latest.candidate || workflow.latest.broken || !api.actionMeta(workflowStart.name)) {
    throw unavailable("The registered Swarm supervisor workflow is unavailable");
  }
  return workflow;
}

/** Never send the catalog's inherited-model sentinel to session.start as a literal harness. */
export async function autonomousModel(
  api: PluginApi,
  catalog: readonly CatalogModel[],
  requested: ModelSpec,
  enabled: boolean,
): Promise<ModelSpec> {
  if (!enabled) throw unavailable("Automatic Swarm supervisor startup is disabled");
  registeredSupervisor(api);
  for (const action of ["session.start", "session.turn-submit", "session.end", "session.overview"]) {
    if (!api.actionMeta(action)) throw unavailable(`Missing host action ${action}`);
  }
  const overview = await api.call(sessionOverview, {});
  const available = overview.harnesses.filter((h) => h.control?.start && h.control.send);
  let selected = requested;
  if (requested.harness === "default" && requested.model === "default") {
    const choices = available.filter((h) => catalog.some((m) =>
      m.harness === h.name && m.model === (h.model ?? "default") && m.supportsMcp));
    const harness = choices.find((h) => h.primary) ?? (choices.length === 1 ? choices[0] : undefined);
    if (!harness) throw unavailable("Configure an approved coordinator model or a primary controllable harness");
    selected = { ...requested, harness: harness.name, model: harness.model ?? "default" };
  }
  const model = resolveApprovedModel(catalog, selected);
  const harness = available.find((h) => h.name === model.harness);
  if (!harness || !catalog.some((m) => m.harness === model.harness && m.model === model.model && m.supportsMcp)) {
    throw unavailable(`Coordinator harness "${model.harness}" is unavailable or lacks Swarm tools`);
  }
  if (model.sessionProfile && !overview.profiles.some((p) => p.name === model.sessionProfile && p.harness === model.harness)) {
    throw unavailable(`Coordinator session profile "${model.sessionProfile}" is unavailable`);
  }
  return model;
}

type KeyRow = typeof swarmLaunchKeysTable.$inferSelect;

/**
 * One launch per durable reservation. A process-local promise joins concurrent callers. On restart
 * the workflow's journal receipt is authoritative, even if the host died before saving the run.
 */
export class SupervisorLaunches {
  private readonly starting = new Map<string, Promise<string>>();
  private readonly closing = new Map<string, Promise<void>>();
  constructor(
    private readonly api: PluginApi,
    private readonly artifacts: SwarmArtifactRegistry,
    private readonly now: () => number,
    private readonly enabled: boolean,
  ) {}

  async result(key: KeyRow, fresh = false) {
    const mission = ensureMissionExists(this.api.db, key.m);
    const base = { mission: mission.id, open_board: openBoardPath(mission.id) };
    if (key.state === "manual") return { ...base, rev: mission.rev, state: "manual" as const };
    if (key.state === "failed") throw unavailable(mission.closingReason ?? "Supervisor launch failed");
    if (key.state === "bound" && mission.run) return { ...base, run: mission.run, rev: mission.rev };
    let pending = this.starting.get(key.m);
    if (!pending) {
      pending = this.start(key, fresh).finally(() => this.starting.delete(key.m));
      this.starting.set(key.m, pending);
    }
    const run = await pending;
    return { ...base, run, rev: ensureMissionExists(this.api.db, key.m).rev };
  }

  private async start(key: KeyRow, fresh: boolean): Promise<string> {
    const { api } = this;
    const mission = ensureMissionExists(api.db, key.m);
    const epoch = mission.epoch;
    const journal = api.journal?.();
    try {
      if (!journal || epoch < 1) {
        throw unavailable("Swarm launch reservation is no longer active");
      }
      const root = api.db.client.select().from(swarmWorkspacesTable).where(and(
        eq(swarmWorkspacesTable.m, key.m), eq(swarmWorkspacesTable.id, "ws_root"),
      )).get();
      if (!root?.pathRef) throw unavailable("Missing pinned Swarm workspace");
      const prior = journal.find({ type: RunRequested.name, field: "args.mission", equals: key.m })
        .map((row) => RunRequested.schema.parse(row.data))
        .find((request) => supervisorCanBind(api, request.run, key.m, epoch));
      let run = prior?.run;
      if (!run) {
        if (mission.state !== "running" || mission.run !== null) throw unavailable("Inactive Swarm launch reservation");
        // Never start from a changed checkout, revoked grant or legacy reservation without proof.
        if (!this.enabled) throw unavailable("Automatic Swarm supervisor startup is disabled");
        if (!fresh) {
          if (key.authority !== "owner" && key.authority !== "dev/start") {
            throw unavailable("No active owner or DevStart authority to resume this reservation");
          }
          const provision = api.db.client.select().from(swarmCommandsTable).where(and(
            eq(swarmCommandsTable.m, key.m), eq(swarmCommandsTable.kind, "provision"),
            eq(swarmCommandsTable.member, "coordinator"),
          )).orderBy(desc(swarmCommandsTable.gen)).get();
          const as = key.authority === "dev/start" ? principalOf("run", key.principal.slice("run:".length)) : undefined;
          const preflight = await api.call(swarmPreflight, {
            rootPin: JSON.parse(mission.rootPin) as RootPin, profile: mission.profile, autoStartCoordinator: !!provision,
          }, { as });
          if (preflight.blocking.length) throw unavailable(preflight.blocking.join(", "));
        }
        const supervisor = registeredSupervisor(api);
        const started = await api.call(workflowStart, {
          id: supervisor.id,
          version: supervisor.latest.version,
          args: {
            mission: key.m,
            epoch,
            rootPin: JSON.parse(mission.rootPin) as RootPin,
            profileId: mission.profile,
            policyHash: mission.policyHash,
          },
          label: epoch === 1 ? `swarm ${key.m}` : `swarm ${key.m} epoch ${epoch}`,
          directory: root.pathRef,
        }, { operationId: `swarm-supervisor/${key.m}/${epoch}` as OperationId });
        run = started.run;
      }
      if (!supervisorCanBind(api, run, key.m, epoch)) throw unavailable("Invalid Swarm supervisor launch receipt");
      if (journal.find({ type: RunFinished.name, field: "run", equals: run }).length &&
          mission.state !== "closing" && !TERMINAL_MISSION_STATES.has(ensureMissionExists(api.db, key.m).state as MissionState)) {
        throw unavailable("Swarm supervisor terminated during launch");
      }
      api.db.transaction((tx) => {
        const priorRunRow = tx
          .select({ run: swarmRunsTable.run })
          .from(swarmRunsTable)
          .where(and(eq(swarmRunsTable.m, key.m), lt(swarmRunsTable.epoch, epoch)))
          .orderBy(desc(swarmRunsTable.epoch))
          .get();
        tx.update(swarmMissionsTable).set({ run }).where(eq(swarmMissionsTable.id, key.m)).run();
        tx.insert(swarmRunsTable).values({
          m: key.m,
          epoch,
          run,
          prior: priorRunRow?.run ?? null,
          checkpoint: null,
          state: "active",
        }).onConflictDoNothing().run();
        tx.update(swarmLaunchKeysTable).set({ state: "bound" }).where(eq(swarmLaunchKeysTable.m, key.m)).run();
      });
      return run;
    } catch (error) {
      const reason = `Supervisor startup failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 490);
      await this.fail(key.m, reason);
      throw unavailable(reason);
    }
  }

  private async fail(missionId: string, reason: string): Promise<void> {
    await runMissionCleanup({
      api: this.api, artifacts: this.artifacts, missionId, targetOutcome: "failed",
      reason, actorId: "handler:swarm/startup", now: this.now,
    });
    this.api.db.transaction((tx) => {
      tx.update(swarmLaunchKeysTable).set({ state: "failed" }).where(eq(swarmLaunchKeysTable.m, missionId)).run();
    });
  }

  close(missionId: string, intent: NonNullable<KeyRow["shutdown"]>): Promise<void> {
    const pending = this.closing.get(missionId);
    if (pending) return pending;
    const cleanup = runMissionCleanup({
      api: this.api, artifacts: this.artifacts, missionId, targetOutcome: intent.outcome,
      reason: intent.reason, pausedRun: intent.pausedRun, actorId: "handler:swarm/cleanup", now: this.now,
    }).then((result) => {
      if (result.finalState === "closing") return;
      this.api.db.transaction((tx) => {
        tx.update(swarmLaunchKeysTable).set({ shutdown: null }).where(eq(swarmLaunchKeysTable.m, missionId)).run();
      });
    }).finally(() => this.closing.delete(missionId));
    this.closing.set(missionId, cleanup);
    return cleanup;
  }

  async drainCleanup(): Promise<void> {
    await Promise.allSettled(this.closing.values());
  }

  /** Replay only unfinished reservations and durable cleanup intents. */
  async reconcile(stopped: () => boolean): Promise<void> {
    let cursor = "";
    while (!stopped()) {
      const page = this.api.db.client.select().from(swarmLaunchKeysTable).where(and(
        or(inArray(swarmLaunchKeysTable.state, ["reserved", "starting"]), isNotNull(swarmLaunchKeysTable.shutdown)),
        gt(swarmLaunchKeysTable.m, cursor),
      )).orderBy(asc(swarmLaunchKeysTable.m)).limit(16).all();
      if (!page.length) return;
      for (const key of page) {
        if (stopped()) return;
        cursor = key.m;
        try {
          if (key.shutdown) await this.close(key.m, key.shutdown);
          else await this.result(key);
        } catch (error) {
          console.error(`[swarm] reconcile ${key.m}:`, error instanceof Error ? error.message : String(error));
        }
      }
    }
  }
}
