import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { principalOf } from "@niwa-labs/niwa/core";
import { BUILTIN_WORKFLOW, plugin } from "@niwa-labs/niwa/plugin";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { sessionEnd, sessionStart } from "@niwa-labs/niwa/sessions/records";
import { workflowCancel, workflowList, workflowStart, workflowWait } from "@niwa-labs/niwa/workflow/records";
import {
  baseStack, createNiwa, eventually, fakeHarness, git, openBoxes, sessions, tempHome, testClock, workflow,
} from "@niwa-labs/niwa/testing";
import {
  swarm, swarmAdd, swarmBind, swarmCancel, swarmCommandsTable, swarmDrain, swarmExternalGrantsTable, swarmFinish,
  swarmGenerationsTable, swarmLaunch, swarmLaunchKeysTable, swarmMembersTable, swarmMissionsTable,
  swarmPlanGet, swarmPreflight, swarmRunsTable, swarmStatus,
} from "../src/index.ts";

const homes: Awaited<ReturnType<typeof tempHome>>[] = [];
const hosts: ReturnType<typeof createNiwa>[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const home of homes.splice(0)) await home.cleanup();
}, 30_000);

const pin = { id: "project", rev: 1 };
const launch = { rootPin: pin, profile: "standard", goal: "Build the parser and verify the edge cases.", key: "attempt" };

async function fixture() {
  const home = await tempHome();
  homes.push(home);
  const local = join(home.path, "checkout");
  mkdirSync(local);
  const devFile = join(home.path, "start.ts");
  writeFileSync(devFile, `
export default workflow({
  name: "start",
  uses: ["niwa.records.read", "swarm.preflight", "swarm.launch", "swarm.status", "swarm.cancel", "swarm.bind"],
  input: z.object({ mode: z.string(), mission: z.string().optional(), profile: z.string().optional(), root: z.string().optional() }),
  output: z.json(),
}, async (input, niwa) => {
  const p = { rootPin: { id: input.root ?? "project", rev: 1 }, profile: input.profile ?? "standard", autoStartCoordinator: true };
  const action = async () => {
    if (input.mode === "inspect") return (await niwa.call("swarm.status", { mission: input.mission })).state;
    if (input.mode === "bind") return (await niwa.call("swarm.bind", { mission: input.mission!, epoch: 1 })).bound;
    const check = await niwa.call("swarm.preflight", p);
    if (check.blocking.length) throw new Error(check.blocking.join(", "));
    const launched = await niwa.call("swarm.launch", { ...p, goal: "Automatic mission", key: "dev" });
    const status = await niwa.call("swarm.status", { mission: launched.mission });
    if (input.mode === "wait") {
      const wake = await niwa.wait.any("terminal", [
        { kind: "event", type: "swarm.closed", filter: { mission: launched.mission }, after: 0, tag: "closed" },
        { kind: "timer", at: (await niwa.now()) + 120000, tag: "timeout" },
      ]);
      const terminal = await niwa.call("swarm.status", { mission: launched.mission });
      return { tag: wake.tag ?? "missing", state: terminal.state };
    }
    if (input.mode === "cancel") {
      await niwa.call("swarm.cancel", { mission: launched.mission, expectedRev: status.rev, key: "cancel", reason: "Stop" });
      return { state: (await niwa.call("swarm.status", { mission: launched.mission })).state };
    }
    return { launched, state: status.state };
  };
  try { return z.json().parse(await action()); } catch (error) { return { error: String(error) }; }
});`);
  const fake = fakeHarness();
  const roots = [{ id: pin.id, local, profiles: ["standard"] }];
  const open = async (options: { manual?: boolean; dev?: boolean; noMcp?: boolean; clock?: ReturnType<typeof testClock> } = {}) => {
    const host = createNiwa({ home: home.path, clock: options.clock });
    hosts.push(host);
    let api!: PluginApi;
    const stack = baseStack();
    host.use(...stack.plugins.filter((p) => p.name !== "sessions"),
      sessions({
        harnesses: [fake.binding], sandbox: openBoxes(),
        ...(options.noMcp ? {} : { niwaMcp: { command: "echo", args: [] } }),
      }),
      git({ cleanup: false }),
      swarm({
        devStart: { roots }, currentCoordinator: { roots },
        registerBuiltinWorkflow: !options.manual, autoStartSupervisor: !options.manual,
        resolveRoot: async (root) => ({ ...root, local, label: "fixture", base: "main" }),
      }),
      plugin("probe", (value) => { api = value; }),
    );
    if (options.dev) {
      host.use(plugin("dev", (pluginApi) => {
        pluginApi.offer(BUILTIN_WORKFLOW, { name: "start", file: devFile, description: "Test DevStart" });
      }));
    }
    if (!options.manual) host.use(workflow({ scheduledPrompts: false }));
    await host.serve();
    if (!options.manual) {
      await eventually(async () => {
        const { items } = await host.call(workflowList, {});
        return items.some((i) => i.builtin?.plugin === "swarm") &&
          (!options.dev || items.some((i) => i.builtin?.plugin === "dev"));
      }, 70_000, "Swarm supervisor was not registered");
    }
    return { host, api };
  };
  return { home, fake, open, local, devFile, roots };
}

describe("Swarm coordinator bootstrap", () => {
  test("autonomous launch reserves once, authenticates the first turn and reuses a durable supervisor receipt", async () => {
    const { open, fake } = await fixture();
    const { host, api } = await open();
    const auto = { ...launch, autoStartCoordinator: true };
    const seen: string[] = [];
    // The basic fake never settles a turn. Give this run a confirmed delivery before the restart.
    const delivered = Promise.withResolvers<void>();
    fake.control.life = async function* () {
      await delivered.promise;
      yield { kind: "turn-started", turn: 1 } as const;
      yield { kind: "turn-ended", turn: 1, answer: "Waiting for review" } as const;
    };
    const send = fake.control.send.bind(fake.control);
    fake.control.send = async (id, message) => {
      const current = host.db.client.select().from(swarmGenerationsTable).get()!;
      if (!current.mark || !current.session || current.isCurrent !== 1 || current.status !== "bound") {
        throw new Error("Unbound coordinator received a message");
      }
      const as = principalOf("session", current.mark);
      const status = await api.call(swarmStatus, {}, { as });
      await api.call(swarmPlanGet, {}, { as });
      seen.push(status.mission);
      const receipt = await send(id, message);
      delivered.resolve();
      return receipt;
    };
    const [a, b] = await Promise.all([host.call(swarmLaunch, auto), host.call(swarmLaunch, auto)]);
    expect(a.mission).toEqual(b.mission);
    if (!("run" in a && "run" in b)) throw new Error("Missing supervisor run");
    expect(a.run).toMatch(/^run-[a-f0-9]+$/);
    expect(b.run).toBe(a.run);
    await expect(host.call(swarmLaunch, launch)).rejects.toThrow(/different parameters/);
    await eventually(() => host.db.client.select().from(swarmCommandsTable).get()?.state === "acknowledged", 55_000);
    expect(seen).toEqual([a.mission]);
    expect(fake.control.starts).toBe(1);
    expect(fake.control.started).toEqual([""]);
    expect(fake.control.sent).toHaveLength(1);
    expect(fake.control.sent[0]).toContain(`[Niwa Swarm] mission=${a.mission} member=@coordinator role=coordinator`);
    expect(fake.control.sent[0]).toContain(launch.goal);
    expect(fake.control.sent[0]).not.toContain('body starting with "@coordinator"');
    expect(fake.control.sent[0]).not.toContain("You are the mission coordinator");
    expect(fake.control.sent[0]).not.toContain("Isolated-branch");
    await eventually(async () => (await host.records.read()).some((e) => e.type === "session.turn.settled"), 15_000);
    const events = await host.records.read();
    const bound = events.findIndex((e) => e.type === "swarm.generation-bound");
    const submit = events.findIndex((e) => e.type === "workflow.step.started" && (e.data as { action?: string }).action === "session.turn-submit");
    expect(bound).toBeGreaterThan(-1);
    expect(submit).toBeGreaterThan(bound);
    expect(events.filter((e) => e.type === "workflow.run.requested")).toHaveLength(1);
    // Reproduce a crash after the workflow request, before recording the launch receipt.
    host.db.transaction((tx) => {
      tx.update(swarmLaunchKeysTable).set({ state: "starting" }).where(eq(swarmLaunchKeysTable.m, a.mission)).run();
      tx.update(swarmMissionsTable).set({ run: null }).where(eq(swarmMissionsTable.id, a.mission)).run();
      tx.delete(swarmRunsTable).where(eq(swarmRunsTable.m, a.mission)).run();
    });
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
    const restarted = await open();
    await eventually(() => restarted.host.db.client.select().from(swarmLaunchKeysTable).get()?.state === "bound", 10_000);
    expect(await restarted.host.call(swarmLaunch, auto)).toMatchObject({ mission: a.mission, run: a.run });
    expect((await restarted.host.records.read()).filter((e) => e.type === "workflow.run.requested")).toHaveLength(1);
    expect(fake.control.starts).toBe(1);
    expect(fake.control.sent).toHaveLength(1);
    const status = await restarted.host.call(swarmStatus, { mission: a.mission });
    await restarted.host.call(swarmCancel, { mission: a.mission, expectedRev: status.rev, key: "stop", reason: "Done" });
    expect((await restarted.host.call(swarmStatus, { mission: a.mission })).state).toBe("cancelled");
  }, 155_000);

  test("manual default has no phantom run, current session must be real and remains owned by the caller", async () => {
    const { open, fake, local } = await fixture();
    const { host, api } = await open({ manual: true });
    const direct = await host.call(swarmLaunch, launch);
    expect(direct).toMatchObject({ state: "manual" });
    expect("run" in direct).toBe(false);
    expect(fake.control.starts).toBe(0);
    expect((await host.call(swarmStatus, { mission: direct.mission })).run).toBeNull();
    const check = await host.call(swarmPreflight, { rootPin: pin, profile: "standard", autoStartCoordinator: true });
    expect(check.blocking.join(" ")).toContain("disabled");
    await host.call(swarmAdd, { mission: direct.mission, key: "add", name: "scout", brief: "Inspect" });
    const batch = { mission: direct.mission, epoch: 1, batch: "retry" };
    const drained = await host.call(swarmDrain, batch);
    expect(drained.commands).toHaveLength(1);
    expect((await host.call(swarmDrain, batch)).commands).toEqual(drained.commands);
    expect((await host.call(swarmDrain, { ...batch, batch: "unrelated" })).commands).toEqual([]);
    const attached = { ...launch, coordinator: "current" as const };
    await expect(host.call(swarmLaunch, attached)).rejects.toThrow(/authenticated/);
    await expect(host.call(swarmLaunch, { ...attached, autoStartCoordinator: true })).rejects.toThrow();
    await expect(host.call(swarmLaunch, { ...launch, key: "other", autoStartCoordinator: true })).rejects.toThrow(/disabled/);
    const started = await host.call(sessionStart, {
      harness: String(fake.instance.id), prompt: "", cwd: local, persistent: true,
      visible: { actions: ["swarm.launch", "swarm.status", "swarm.plan.get", "swarm.bind"] },
    });
    const marked = (await host.records.read()).find((e) => e.type === "session.marked")!;
    const as = principalOf("session", (marked.data as { mark: string }).mark);
    const launched = await api.call(swarmLaunch, attached, { as });
    expect(await api.call(swarmLaunch, attached, { as })).toEqual(launched);
    expect((await api.call(swarmStatus, {}, { as })).mission).toBe(launched.mission);
    await expect(api.call(swarmLaunch, { ...attached, key: "second" }, { as })).rejects.toThrow(/Access denied/);
    await expect(api.call(swarmStatus, { mission: direct.mission }, { as })).rejects.toThrow(/Access denied/);
    await expect(api.call(swarmBind, { mission: direct.mission, epoch: 1 }, { as })).rejects.toThrow();
    expect(fake.control.starts).toBe(1);
    expect(fake.control.sent).toHaveLength(0);
    const status = await host.call(swarmStatus, { mission: launched.mission });
    await host.call(swarmCancel, { mission: launched.mission, expectedRev: status.rev, key: "cancel", reason: "Done" });
    expect((await host.records.read()).filter((e) => e.type === "session.ended")).toHaveLength(0);
    await host.call(sessionEnd, { session: started.session, reason: "Test completed" });
    await expect(api.call(swarmLaunch, { ...attached, key: "old" }, { as })).rejects.toThrow();
  }, 45_000);

  test("a failed startup closes the mission and never binds a fictional session", async () => {
    const { open } = await fixture();
    const { host } = await open({ noMcp: true });
    const result = await host.call(swarmLaunch, { ...launch, autoStartCoordinator: true });
    await eventually(() => host.db.client.select().from(swarmMissionsTable).get()?.state === "failed", 45_000);
    const row = host.db.client.select().from(swarmMissionsTable).get()!;
    expect(row.closingReason).toContain("Coordinator launch failed");
    expect(host.db.client.select().from(swarmGenerationsTable).get()).toMatchObject({ session: null, isCurrent: 0 });
    expect((await host.records.read()).filter((e) => e.type === "swarm.closed")).toHaveLength(1);
    if (!("run" in result)) throw new Error("Missing supervisor run");
    const done = await host.call(workflowWait, { run: result.run, timeoutMs: 15_000 });
    expect(done.outcome?.status).toBe("done");
  }, 145_000);
});

test("only journal-verified dev/start gets autonomous launch, pinned preflight and its own terminal state", async () => {
  const { open, devFile, roots, home, fake } = await fixture();
  const { host, api } = await open({ dev: true });
  const dev = (await host.call(workflowList, {})).items.find((i) => i.builtin?.plugin === "dev")!;
  const run = async (args: Record<string, unknown>, file?: string) => {
    const started = await host.call(workflowStart, {
      ...(file ? { file } : { id: dev.id }), args, wait: true, timeoutMs: 55_000, includeResult: true,
    });
    if (started.outcome?.status !== "done") throw new Error(JSON.stringify(started));
    return started.outcome.result as { error?: string; launched?: { mission: string; run: string }; state?: string };
  };
  // Same bytes and script name, launched as a file, cannot inherit a builtin's authority.
  expect((await run({ mode: "launch" }, devFile)).error).toMatch(/Access denied/);
  expect((await run({ mode: "launch", root: "foreign" })).error).toMatch(/Access denied/);
  expect((await run({ mode: "launch", profile: "isolated-branches" })).error).toMatch(/Access denied/);
  roots[0]!.local = home.path;
  expect((await run({ mode: "launch" })).error).toMatch(/Access denied/);
  roots[0]!.local = join(home.path, "checkout");
  expect(host.db.client.select().from(swarmMissionsTable).all()).toHaveLength(0);

  const first = await run({ mode: "launch" });
  expect(first).toMatchObject({ state: "running" });
  expect(first.launched?.run).toMatch(/^run-/);
  const mission = first.launched!.mission;
  await eventually(() => fake.control.sent.length === 1, 55_000);
  expect(fake.control.sent[0]).toContain("Automatic mission");
  expect((await run({ mode: "inspect", mission })).error).toMatch(/Access denied/);
  expect((await run({ mode: "bind", mission })).error).toMatch(/Access denied/);
  expect(await run({ mode: "cancel" })).toEqual({ state: "cancelled" });
  expect(host.db.client.select().from(swarmExternalGrantsTable).all()).toEqual([]);
  const status = await host.call(swarmStatus, { mission });
  expect(status.state).toBe("running");
  await host.call(swarmCancel, { mission, expectedRev: status.rev, key: "cancel", reason: "Done" });
  const watching = await host.call(workflowStart, { id: dev.id, args: { mode: "wait" } });
  await eventually(async () => (await host.records.read()).some((e) => {
    const data = e.data as { run?: string; wait?: unknown };
    return data.run === watching.run && e.type === "workflow.step.started" && !!data.wait;
  }), 45_000, "DevStart did not subscribe to the terminal event");
  await eventually(() => host.db.client.select().from(swarmGenerationsTable).all()
    .some((g) => g.isCurrent === 1 && g.status === "bound" && g.mark !== null), 45_000);
  const current = host.db.client.select().from(swarmGenerationsTable).all().find((g) => g.isCurrent === 1)!;
  const as = principalOf("session", current.mark!);
  const finish = { key: "finish", summary: "Parser verified.", summaryRef: "summary", evidence: ["evidence"], planRev: 0 };
  await expect(api.call(swarmFinish, { ...finish, cleanup: "always" }, { as })).rejects.toThrow(/owner authority/);
  const result = await api.call(swarmFinish, finish, { as });
  expect(result.status).toBe("completed");
  expect((await host.call(swarmStatus, { mission: current.m })).summary).toBe(finish.summary);
  const terminal = await host.call(workflowWait, { run: watching.run, timeoutMs: 45_000, includeResult: true });
  expect(terminal.outcome).toEqual({ status: "done", result: { tag: "closed", state: "completed" } });
}, 245_000);

test("cancelling or expiring DevStart closes its own active mission and leaves unrelated missions running", async () => {
  const { open } = await fixture();
  const clock = testClock();
  const { host } = await open({ dev: true, clock });
  const dev = (await host.call(workflowList, {})).items.find((i) => i.builtin?.plugin === "dev")!;
  const start = async (deadline?: number) => {
    const { run } = await host.call(workflowStart, {
      id: dev.id, args: { mode: "wait" }, ...(deadline ? { limits: { deadline } } : {}),
    });
    const key = () => host.db.client.select().from(swarmLaunchKeysTable)
      .where(eq(swarmLaunchKeysTable.principal, `run:${run}`)).get();
    await eventually(() => {
      const row = key();
      if (!row?.m) return false;
      return host.db.client.select().from(swarmCommandsTable)
        .where(eq(swarmCommandsTable.m, row.m)).get()?.state === "acknowledged";
    }, 30_000, "The coordinator did not receive its goal");
    expect(key()!.authority).toBe("dev/start");
    return { run, mission: key()!.m };
  };
  const first = await start();
  const second = await start(10_000);
  const state = (mission: string) => host.db.client.select().from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, mission)).get()!;
  await host.call(workflowCancel, { run: first.run });
  await eventually(() => state(first.mission).state === "cancelled", 10_000);
  expect(state(first.mission).closingReason).toBe("DevStart cancelled");
  expect(state(second.mission).state).toBe("running");
  await clock.advance(10_001);
  expect(clock.failures()).toEqual([]);
  const expired = (await host.records.read()).filter((e) => e.type === "workflow.run.pause-requested");
  expect(expired.map(({ actor, data }) => ({ actor, data }))).toMatchObject([
    { actor: { kind: "host" }, data: { run: second.run, kind: "deadline" } },
  ]);
  await eventually(() => state(second.mission).state === "cancelled", 10_000);
  expect(state(second.mission).closingReason).toBe("DevStart deadline");
  await host.call(workflowCancel, { run: second.run });
  await eventually(() => host.db.client.select().from(swarmLaunchKeysTable).all()
    .every((row) => row.shutdown === null), 5_000);
  expect((await host.records.read()).filter((e) => e.type === "swarm.closed")).toHaveLength(2);
  expect(host.db.client.select().from(swarmGenerationsTable).all().every((g) => g.ended !== null)).toBe(true);
}, 175_000);

async function interruptLaunch(home: string, local: string, stage: "reserved" | "session.start") {
  // Only the isolated fixture process exits abruptly, leaving real host records and no synthetic receipts.
  const worker = Bun.spawn([process.execPath, "-e", `
    import { baseStack, createNiwa, eventually, fakeHarness, git, openBoxes, sessions, workflow }
      from "@niwa-labs/niwa/testing";
    import { plugin } from "@niwa-labs/niwa/plugin";
    import { workflowList } from "@niwa-labs/niwa/workflow/records";
    import { swarm, swarmLaunch } from "./src/index.ts";
    const host = createNiwa({ home: ${JSON.stringify(home)} });
    const fake = fakeHarness();
    fake.control.start = async () => process.exit(42);
    host.use(...baseStack().plugins.filter((p) => p.name !== "sessions"),
      sessions({ harnesses: [fake.binding], sandbox: openBoxes(), niwaMcp: { command: "echo", args: [] } }),
      git({ cleanup: false }),
      swarm({ resolveRoot: async (pin) => ({ ...pin, local: ${JSON.stringify(local)}, label: "fixture", base: "main" }) }),
      workflow({ scheduledPrompts: false }),
      plugin("interrupt", (api) => {
        if (${JSON.stringify(stage)} === "reserved") api.service(() => api.onCommit((rows) => {
          if (rows.some((row) => row.type === "swarm.created")) process.exit(41);
        }));
      }));
    await host.serve();
    await eventually(async () => (await host.call(workflowList, {})).items.some((i) => i.builtin?.plugin === "swarm"), 45_000);
    await host.call(swarmLaunch, ${JSON.stringify({ ...launch, autoStartCoordinator: true })});
    await Bun.sleep(45000);
    throw new Error("The start step was never reached");
  `], { cwd: join(import.meta.dir, ".."), stdout: "ignore", stderr: "pipe", timeout: 100_000 });
  const errors = new Response(worker.stderr).text();
  const exit = await worker.exited;
  if (exit !== (stage === "reserved" ? 41 : 42)) throw new Error(`Fixture exited with ${exit}: ${await errors}`);
}

test("restart dispatches a reserved autonomous mission exactly once before any workflow request", async () => {
  const { open, home, local, fake } = await fixture();
  await interruptLaunch(home.path, local, "reserved");
  const { host } = await open();
  await eventually(() => host.db.client.select().from(swarmCommandsTable).get()?.state === "acknowledged", 45_000);
  const launchKey = host.db.client.select().from(swarmLaunchKeysTable).get()!;
  expect(launchKey.state).toBe("bound");
  const resumed = await host.call(swarmLaunch, { ...launch, autoStartCoordinator: true });
  expect(resumed.mission).toBe(launchKey.m);
  expect(fake.control.starts).toBe(1);
  expect(fake.control.sent).toHaveLength(1);
  expect((await host.records.read()).filter((e) => e.type === "workflow.run.requested")).toHaveLength(1);
  const status = await host.call(swarmStatus, { mission: launchKey.m });
  await host.call(swarmCancel, { mission: launchKey.m, expectedRev: status.rev, key: "cancel", reason: "Done" });
}, 175_000);

test("host loss during session.start fails safely without repeating an unconfirmed start", async () => {
  const { open, home, local, fake } = await fixture();
  await interruptLaunch(home.path, local, "session.start");
  const { host } = await open();
  const mission = () => host.db.client.select().from(swarmMissionsTable).get()!;
  await eventually(() => mission().state === "failed", 45_000, "Interrupted coordinator did not close");
  expect(mission().closingReason).toContain("before confirmation");
  expect(host.db.client.select().from(swarmCommandsTable).get()?.state).toBe("cancelled");
  expect(fake.control.starts).toBe(0);
  expect(host.db.client.select().from(swarmGenerationsTable).get()).toMatchObject({ isCurrent: 0, session: null });
  const records = await host.records.read();
  expect(records.filter((e) => e.type === "swarm.closed")).toHaveLength(1);
  expect(records.filter((e) => e.type === "workflow.run.requested")).toHaveLength(1);
  expect(records.filter((e) => e.type === "workflow.step.started" &&
    (e.data as { action?: string }).action === "session.start")).toHaveLength(1);
  const completed = await host.call(workflowWait, { run: mission().run!, timeoutMs: 5_000 });
  expect(completed.outcome?.status).toBe("cancelled");
}, 175_000);

test("a revoked supervisor cannot turn an interrupted reservation into a synthetic run ID", async () => {
  const { open, home, local, fake } = await fixture();
  await interruptLaunch(home.path, local, "reserved");
  const { host } = await open({ manual: true });
  await eventually(() => host.db.client.select().from(swarmLaunchKeysTable).get()?.state === "failed", 10_000);
  expect(host.db.client.select().from(swarmMissionsTable).get()).toMatchObject({ state: "failed", run: null });
  await expect(host.call(swarmLaunch, { ...launch, autoStartCoordinator: true })).rejects.toThrow(/disabled/);
  expect((await host.records.read()).filter((e) => e.type === "workflow.run.requested")).toHaveLength(0);
  expect((await host.records.read()).filter((e) => e.type === "swarm.closed")).toHaveLength(1);
  expect(fake.control.starts).toBe(0);
}, 155_000);
