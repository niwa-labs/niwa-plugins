import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { action, actionRef, DeniedError, grant, principalOf } from "@niwa-labs/niwa/core";
import { BUILTIN_WORKFLOW, plugin } from "@niwa-labs/niwa/plugin";
import { baseStack, connect, connectAsOwner, createNiwa, eventually, fakeHarness, FAKE_HARNESS, openBoxes, tempHome, workflow } from "@niwa-labs/niwa/testing";
import { workflowList, workflowWait } from "@niwa-labs/niwa/workflow/records";
import { z } from "zod";
import { dev, devStart } from "../src/index.ts";

const pstackPreflight = actionRef("pstack.preflight", {
  description: "Fixture P-Stack preflight",
  input: z.strictObject({
    playbook: z.enum(["investigation", "feature", "bug-fix", "refactoring"]),
    complexity: z.enum(["trivial", "standard", "hard"]).default("standard"),
    risk: z.enum(["low", "medium", "high"]).default("medium"),
    budget: z.enum(["small", "medium", "large"]).default("medium"),
    independent: z.boolean().default(false),
    forge: z.string().min(1).optional(),
  }),
  output: z.union([
    z.strictObject({ available: z.literal(true) }),
    z.strictObject({ available: z.literal(false), reason: z.string().min(1) }),
  ]),
  internal: true,
});

const pstackSeat = actionRef("pstack.seat", {
  description: "Fixture P-Stack seat marker",
  input: z.object({}),
  output: z.object({}),
});

test("dev.start falls back to session when pstack.preflight reports unavailable or throws, without blocking non-owners on internal preflight", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const { instance, control } = fakeHarness({
    answer: { status: "done", summary: "Session fallback answered", evidence: ["src/index.ts:1"] },
  });
  let mode: "available" | "unavailable" | "throw-denied" | "throw-host" = "unavailable";

  const investigationFile = join(home.path, "investigation.ts");
  const featureFile = join(home.path, "feature.ts");
  const pstackInput = 'z.object({task:z.string(),repo:z.object({host:z.string(),path:z.string(),local:z.string()}),base:z.string(),worktrees:z.string(),complexity:z.string().optional(),risk:z.string().optional(),budget:z.string().optional()})';
  writeFileSync(investigationFile, [
    'export default workflow({description:"Fixture P-Stack investigation",uses:[],',
    `input:${pstackInput},`,
    'output:z.object({status:z.literal("answered"),answer:z.object({summary:z.string(),sources:z.array(z.string())})})',
    '},async () => ({status:"answered" as const,answer:{summary:"P-Stack answered",sources:["src/pstack.ts:10"]}}));',
  ].join("\n"));
  writeFileSync(featureFile, [
    'export default workflow({description:"Fixture P-Stack feature",uses:[],',
    `input:${pstackInput},`,
    'output:z.object({status:z.literal("verified"),pr:z.number(),head:z.string(),ci:z.literal("green"),summary:z.string(),verdicts:z.array(z.object({covered:z.literal(true)}))})',
    '},async () => ({status:"verified" as const,pr:1,head:"a".repeat(40),ci:"green" as const,summary:"PR verified",verdicts:[{covered:true as const}]}));',
  ].join("\n"));

  host.use(
    ...baseStack({ harnesses: [{ instance, control }], sandbox: openBoxes() }).plugins,
    plugin("pstack", (api) => {
      api.offer(BUILTIN_WORKFLOW, { name: "investigation", description: "Fixture investigation", file: investigationFile });
      api.offer(BUILTIN_WORKFLOW, { name: "feature", description: "Fixture feature", file: featureFile });
      api.action(action(pstackSeat, { effect: "read", recovery: "repeat", run: () => ({}) }));
      api.action(action(pstackPreflight, {
        effect: "read",
        recovery: "repeat",
        run() {
          if (mode === "available") return { available: true as const };
          if (mode === "unavailable") return { available: false as const, reason: "P-Stack role harness unavailable: lead" };
          if (mode === "throw-denied") throw new DeniedError("pstack.preflight denied");
          const err = new Error("P-Stack host preflight failed");
          err.name = "HostError";
          throw err;
        },
      }));
    }),
    dev({
      projects: [{
        root: home.path,
        deliveries: ["research", "pr"],
        session: { harness: FAKE_HARNESS },
        pstack: { host: "forge.test", path: "org/repo", base: "main", worktrees: join(home.path, "wt") },
      }],
      authorize: (caller) =>
        caller.kind === "host" ||
        (caller.kind === "client" && (caller.principal?.kind === "owner" || caller.principal?.id === "alice")),
    }),
    workflow({ scheduledPrompts: false }),
  );

  try {
    await host.serve();
    await eventually(async () => {
      const { items } = await host.call(workflowList, {});
      return items.some(i => i.builtin?.plugin === "dev" && i.builtin.name === "start") &&
        items.some(i => i.builtin?.plugin === "pstack" && i.builtin.name === "investigation") &&
        items.some(i => i.builtin?.plugin === "pstack" && i.builtin.name === "feature");
    }, 30_000);

    const owner = await connectAsOwner(home.path);
    const aliceToken = host.issueToken(principalOf("client", "alice"), {
      // Non-owner has NO dev.internal.*, NO session.*, and NO pstack.preflight
      grant: grant(["dev.start", "workflow.start", "workflow.wait", "niwa.records.read"]),
    });
    const alice = await connect({ home: home.path, id: "alice", token: aliceToken });

    try {
      // 1. Hard research prefers pstack; when pstack.preflight returns { available: false, reason }, fall back to session.
      mode = "unavailable";
      const fallback1 = await owner.call(devStart, {
        cwd: home.path, key: "fallback-unavailable", kind: "research", complexity: "hard",
        request: "Investigate deeply",
      });
      expect(fallback1.executor).toBe("session");
      const done1 = await owner.call(workflowWait, { run: fallback1.run, timeoutMs: 25_000, includeResult: true });
      expect(done1.outcome ?? done1).toMatchObject({
        status: "done",
        result: { status: "done", executor: "session", summary: "Session fallback answered" },
      });

      // 2. When pstack.preflight throws DeniedError, fall back cleanly to session.
      mode = "throw-denied";
      const fallback2 = await owner.call(devStart, {
        cwd: home.path, key: "fallback-denied", kind: "research", complexity: "hard",
        request: "Investigate deeply after denied preflight",
      });
      expect(fallback2.executor).toBe("session");

      // 3. When pstack.preflight throws HostError, fall back cleanly to session.
      mode = "throw-host";
      const fallback3 = await owner.call(devStart, {
        cwd: home.path, key: "fallback-host-error", kind: "research", complexity: "hard",
        request: "Investigate deeply after host error",
      });
      expect(fallback3.executor).toBe("session");

      // 4. When no fallback executor is eligible (PR delivery), block cleanly with the preflight reason.
      mode = "unavailable";
      await expect(owner.call(devStart, {
        cwd: home.path, key: "pr-blocked", kind: "feature", delivery: "pr",
        request: "Open PR while harness is missing",
      })).rejects.toThrow("P-Stack role harness unavailable: lead");

      // 5. Authorized non-owner without pstack.preflight, dev.internal.*, or session.* runs pstack cleanly when available.
      mode = "available";
      const pstackRun = await alice.call(devStart, {
        cwd: home.path, key: "alice-pstack", kind: "research", complexity: "hard",
        request: "Run pstack investigation as non-owner",
      });
      expect(pstackRun.executor).toBe("pstack");
      const donePstack = await alice.call(workflowWait, { run: pstackRun.run, timeoutMs: 25_000, includeResult: true });
      expect(donePstack.outcome ?? donePstack).toMatchObject({
        status: "done",
        result: { status: "done", executor: "pstack", summary: "P-Stack answered" },
      });
    } finally {
      await alice.close();
      await owner.close();
    }
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 120_000);

const fixtureSwarmPreflight = actionRef("swarm.preflight", {
  description: "Fixture Swarm preflight",
  input: z.object({
    rootPin: z.object({ id: z.string().min(1), rev: z.number().int().positive() }),
    profile: z.string().min(1).optional(),
    autoStartCoordinator: z.boolean().optional(),
    devStartRoot: z.string().min(1).optional(),
  }),
  output: z.object({ blocking: z.array(z.string()) }),
});

const fixtureProcRun = actionRef("proc.run", {
  description: "Fixture proc.run",
  input: z.object({}).passthrough(),
  output: z.object({ exit: z.number(), stdout: z.string(), stderr: z.string() }),
});

const fixtureSwarmStub = (name: "swarm.launch" | "swarm.status") =>
  actionRef(name, {
    description: `Fixture ${name}`,
    input: z.object({}).passthrough(),
    output: z.object({}).passthrough(),
  });

test("dev.start catches swarm.preflight errors cleanly, falls back when eligible, and surfaces diagnostics when no fallback exists", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const { instance, control } = fakeHarness({
    answer: { status: "done", summary: "Session fallback after swarm preflight error", evidence: ["src/index.ts:1"] },
  });
  let swarmMode: "throw-root" | "throw-denied" | "blocking" = "throw-root";
  const onlySwarmRoot = join(home.path, "swarm-only");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(onlySwarmRoot, { recursive: true });

  host.use(
    ...baseStack({ harnesses: [{ instance, control }], sandbox: openBoxes() }).plugins,
    plugin("swarm-stub", (api) => {
      api.action(action(fixtureProcRun, { effect: "write", recovery: "repeat", run: () => ({ exit: 0, stdout: "", stderr: "" }) }));
      api.action(action(fixtureSwarmStub("swarm.launch"), { effect: "write", recovery: "repeat-with-key", run: () => ({}) }));
      api.action(action(fixtureSwarmStub("swarm.status"), { effect: "read", recovery: "repeat", run: () => ({}) }));
      api.action(action(fixtureSwarmPreflight, {
        effect: "read",
        recovery: "repeat",
        run() {
          if (swarmMode === "throw-root") throw new Error("root not found");
          if (swarmMode === "throw-denied") throw new DeniedError("Swarm root denied");
          return { blocking: ["Coordinator harness unavailable"] };
        },
      }));
    }),
    dev({
      projects: [
        {
          root: home.path,
          deliveries: ["local"],
          checks: [{ name: "ok", cmd: ["true"] }],
          session: { harness: FAKE_HARNESS },
          swarm: { rootPin: { id: "root-stale", rev: 1 }, profile: "isolated-branches" },
        },
        {
          root: onlySwarmRoot,
          deliveries: ["local"],
          swarm: { rootPin: { id: "root-missing", rev: 1 }, profile: "isolated-branches" },
        },
      ],
    }),
    workflow({ scheduledPrompts: false }),
  );

  try {
    await host.serve();
    await eventually(async () => {
      const { items } = await host.call(workflowList, {});
      return items.some((i) => i.builtin?.plugin === "dev" && i.builtin.name === "start");
    }, 30_000);

    const owner = await connectAsOwner(home.path);
    try {
      // 1. Multi-stream task prefers swarm; when swarm.preflight throws (stale/missing root), fall back to session.
      swarmMode = "throw-root";
      const fbRoot = await owner.call(devStart, {
        cwd: home.path,
        key: "swarm-fallback-root",
        kind: "feature",
        delivery: "local",
        complexity: "hard",
        parallelism: "coordinated",
        request: "Implement three independent modules",
      });
      expect(fbRoot.executor).toBe("session");

      // 2. DeniedError from swarm.preflight falls back cleanly to session.
      swarmMode = "throw-denied";
      const fbDenied = await owner.call(devStart, {
        cwd: home.path,
        key: "swarm-fallback-denied",
        kind: "feature",
        delivery: "local",
        complexity: "hard",
        parallelism: "coordinated",
        request: "Implement three independent modules after denied preflight",
      });
      expect(fbDenied.executor).toBe("session");

      // 3. When swarm is the only configured executor, surface the diagnostic preflight reason cleanly.
      swarmMode = "throw-root";
      await expect(owner.call(devStart, {
        cwd: onlySwarmRoot,
        key: "swarm-only-blocked",
        kind: "feature",
        delivery: "local",
        complexity: "hard",
        parallelism: "coordinated",
        request: "Run swarm-only project with broken root pin",
      })).rejects.toThrow("root not found");

      swarmMode = "blocking";
      await expect(owner.call(devStart, {
        cwd: onlySwarmRoot,
        key: "swarm-only-blocking",
        kind: "feature",
        delivery: "local",
        complexity: "hard",
        parallelism: "coordinated",
        request: "Run swarm-only project with blocking preflight",
      })).rejects.toThrow("Coordinator harness unavailable");
    } finally {
      await owner.close();
    }
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 120_000);
