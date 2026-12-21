import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import {
  SessionEnvironmentPrepared,
  sessionStart,
} from "@niwa-labs/niwa/sessions/records";
import type { EnvironmentSnapshot } from "@niwa-labs/niwa/sessions/records";
import { workflowList } from "@niwa-labs/niwa/workflow/records";
import {
  baseStack,
  createNiwa,
  eventually,
  fakeHarness,
  git,
  openBoxes,
  sessions,
  tempHome,
  workflow,
} from "@niwa-labs/niwa/testing";

import {
  SWARM_BASE_SYSTEM_RULES,
  SWARM_COORDINATOR_ADDENDUM,
  SWARM_COORDINATOR_SYSTEM_RULES,
  SWARM_SYSTEM_PROVIDER_ID,
  SWARM_SYSTEM_SECTION_ID,
  createSwarmEnvironmentContextProvider,
  swarm,
  swarmAdd,
  swarmCommandsTable,
  swarmLaunch,
  swarmSystemSections,
} from "../src/index.ts";
import { visibleActionsForRole } from "../src/roster.ts";

function makeSnapshot(overrides: Partial<EnvironmentSnapshot> = {}): EnvironmentSnapshot {
  return {
    harness: "fake",
    revision: "op-1",
    launch: "start",
    cwd: "/tmp/project",
    isolation: { source: "unboxed" },
    environmentNames: ["HOME", "PATH", "TMPDIR"],
    tools: {
      source: "launch-configuration",
      mode: "adapter-default",
      disabled: [],
    },
    ...overrides,
  };
}

interface CapturedLaunch {
  readonly session: string;
  readonly systemAppend: string | undefined;
  readonly startPrompt: string;
  readonly messages: string[];
}

function createContextAwareHarness(id: string, supportsSystemAppend: boolean) {
  const fake = fakeHarness({ id });
  const launches: CapturedLaunch[] = [];
  const bySession = new Map<string, CapturedLaunch>();
  const origStart = fake.control.start.bind(fake.control);
  const origSend = fake.control.send.bind(fake.control);

  const control = Object.assign(fake.control, {
    contextChannels: supportsSystemAppend
      ? { turnContext: true, emptyStart: true, systemAppend: { start: true, coldResume: true } }
      : { turnContext: true, emptyStart: true },
    async start(options: { prompt: { sections: { text: string }[] }; systemAppend?: string }) {
      const res = await origStart(options);
      const entry: CapturedLaunch = {
        session: `${res.session.harness} ${res.session.native}`,
        systemAppend: options.systemAppend,
        startPrompt: options.prompt.sections.map((s) => s.text).join("\n"),
        messages: [],
      };
      launches.push(entry);
      bySession.set(entry.session, entry);
      return res;
    },
    async send(session: { harness: string; native: string }, message: string) {
      const key = `${session.harness} ${session.native}`;
      bySession.get(key)?.messages.push(message);
      return origSend(session as never, message);
    },
  });

  return {
    binding: { instance: fake.instance, control },
    launches,
  };
}

function initGitRepo(repo: string): void {
  mkdirSync(repo, { recursive: true });
  const runGit = (args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test Author",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test Author",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  };
  runGit(["init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  runGit(["add", "README.md"]);
  runGit(["commit", "-m", "Initial commit"]);
}

describe("Swarm SESSION_ENVIRONMENT_CONTEXT provider", () => {
  test("returns empty sections for non-Swarm sessions", () => {
    const provider = createSwarmEnvironmentContextProvider();
    expect(provider.id).toBe(SWARM_SYSTEM_PROVIDER_ID);

    const nonSwarmSnapshots: EnvironmentSnapshot[] = [
      makeSnapshot(),
      makeSnapshot({ tools: { source: "launch-configuration", mode: "all", disabled: [] } }),
      makeSnapshot({ tools: { source: "launch-configuration", mode: "niwa-only", disabled: [] } }),
      makeSnapshot({
        tools: { source: "launch-configuration", mode: "allow", allow: ["Read", "Edit", "Bash"], disabled: [] },
      }),
      makeSnapshot({
        tools: { source: "launch-configuration", mode: "allow", allow: ["swarm.post"], disabled: [] },
      }),
      makeSnapshot({
        tools: { source: "launch-configuration", mode: "allow", allow: ["swarm.read"], disabled: [] },
      }),
    ];

    for (const snap of nonSwarmSnapshots) {
      expect(provider.sections(snap)).toEqual([]);
      expect(swarmSystemSections(snap)).toEqual([]);
    }
  });

  test("returns base constant systemAppend section for worker and verifier sessions", async () => {
    const provider = createSwarmEnvironmentContextProvider();
    const workerSections = await provider.sections(
      makeSnapshot({
        tools: {
          source: "launch-configuration",
          mode: "allow",
          allow: visibleActionsForRole("worker"),
          disabled: [],
        },
      }),
    );
    const verifierSections = await provider.sections(
      makeSnapshot({
        tools: {
          source: "launch-configuration",
          mode: "allow",
          allow: visibleActionsForRole("verifier"),
          disabled: [],
        },
      }),
    );

    expect(workerSections).toEqual(verifierSections);
    expect(workerSections).toHaveLength(1);
    const section = workerSections[0]!;
    expect(section.id).toBe(SWARM_SYSTEM_SECTION_ID);
    expect(section.channel).toBe("systemAppend");
    expect(section.fallbackToTurn).toBe(true);
    expect(section.tier).toBe("constant");
    expect(section.text).toBe(SWARM_BASE_SYSTEM_RULES);

    // Thin decorator budget: stripped environment bans and artificial 1200-char cap
    expect(section.text.length).toBeLessThanOrEqual(600);

    // Essential Swarm mechanics
    expect(section.text).toContain("[Niwa Swarm Rules]");
    expect(section.text).toContain("wakeup doorbell");
    expect(section.text).toContain("@mention");
    expect(section.text).toContain("@coordinator");
    expect(section.text).toContain("[done]");
    expect(section.text).toContain("#seq");
    expect(section.text).toContain("empty ACKs");
    expect(section.text).toContain("swarm.wait");
    expect(section.text).toContain("never poll");

    // Must NOT repeat environment-owned bans or artificial post-length caps
    expect(section.text).not.toContain("git stash");
    expect(section.text).not.toContain("refs/stash");
    expect(section.text).not.toContain("git push");
    expect(section.text).not.toContain("base branch");
    expect(section.text).not.toContain("git diff");
    expect(section.text).not.toContain("git archive");
    expect(section.text).not.toContain("1200");

    // Must not include coordinator addendum
    expect(section.text).not.toContain(SWARM_COORDINATOR_ADDENDUM);
    expect(section.text).not.toContain("never pause via kill");
  });

  test("includes coordinator addendum when swarm.add or swarm.finish is allowed", async () => {
    const provider = createSwarmEnvironmentContextProvider();

    const cases = [
      visibleActionsForRole("coordinator"),
      ["swarm.post", "swarm.read", "swarm.add"],
      ["swarm.post", "swarm.read", "swarm.finish"],
    ];

    for (const allow of cases) {
      const sections = await provider.sections(
        makeSnapshot({
          tools: { source: "launch-configuration", mode: "allow", allow, disabled: [] },
        }),
      );
      expect(sections).toHaveLength(1);
      const section = sections[0]!;
      expect(section.id).toBe(SWARM_SYSTEM_SECTION_ID);
      expect(section.channel).toBe("systemAppend");
      expect(section.fallbackToTurn).toBe(true);
      expect(section.tier).toBe("constant");
      expect(section.text).toBe(SWARM_COORDINATOR_SYSTEM_RULES);
      expect(section.text.length).toBeLessThanOrEqual(1400);
      expect(section.text).toContain(SWARM_COORDINATOR_ADDENDUM);
      expect(section.text).toContain("Keep turns short");
      expect(section.text).toContain("DeepSeek");
      expect(section.text).toContain("frontier models");
      expect(section.text).toContain("never edit product files");
      expect(section.text).toContain("fork");
      expect(section.text).toContain("swarm.model");
      expect(section.text).toContain("never pause via kill");
      expect(section.text).toContain("swarm.channel");
      expect(section.text).toContain("@#channel");
      expect(section.text).toContain("swarm.reverse.answer");
      expect(section.text).toContain("out-of-workspace");
      expect(section.text).toContain("swarm.decision");
      expect(section.text).not.toContain("git stash");
      expect(section.text).not.toContain("git push");
      expect(section.text).not.toContain("1200");
    }
  });

  test("delivers native systemAppend for Swarm sessions, falls back to turnContext when unsupported, and skips non-Swarm sessions", async () => {
    const home = await tempHome();
    const repo = join(home.path, "repo");
    initGitRepo(repo);

    const nativeHarness = createContextAwareHarness("native-sys", true);
    const turnOnlyHarness = createContextAwareHarness("turn-only", false);
    const host = createNiwa({ home: home.path });
    const stack = baseStack();

    host.use(
      ...stack.plugins.filter((p) => p.name !== "sessions"),
      sessions({
        harnesses: [nativeHarness.binding, turnOnlyHarness.binding],
        sandbox: openBoxes(),
        niwaMcp: { command: "echo", args: [] },
        environmentContext: { systemProviders: ["swarm"] },
      }),
      git({ cleanup: false }),
      swarm({
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "sys-rules-repo",
          local: repo,
          base: "main",
        }),
      }),
      workflow({ scheduledPrompts: false }),
    );
    await host.serve();

    try {
      await eventually(async () => {
        const { items } = await host.call(workflowList, {});
        return items.some((i) => i.builtin?.plugin === "swarm");
      }, 45_000);

      // 1. Ordinary non-Swarm session must receive ZERO Swarm system rules.
      await host.call(sessionStart, {
        harness: "native-sys",
        cwd: repo,
        prompt: "Ordinary non-swarm prompt",
      });
      expect(nativeHarness.launches).toHaveLength(1);
      expect(nativeHarness.launches[0]!.systemAppend).toBeUndefined();
      expect(nativeHarness.launches[0]!.startPrompt).not.toContain("Niwa Swarm Rules");

      // 2. Launch an isolated-branches Swarm mission with coordinator, worker, verifier, and turn-only fallback worker.
      const launched = await host.call(swarmLaunch, {
        rootPin: { id: "root_sys", rev: 1 },
        profile: "isolated-branches",
        goal: "Verify native Swarm system prompt injection",
        autoStartCoordinator: true,
        key: "launch-sys-rules",
      });

      await host.call(swarmAdd, {
        mission: launched.mission,
        key: "add-impl",
        name: "impl",
        model: { harness: "native-sys", model: "default" },
        brief: "Implement feature slice",
      });
      await host.call(swarmAdd, {
        mission: launched.mission,
        key: "add-review",
        name: "review",
        role: "verifier",
        workspace: "inherit",
        model: { harness: "native-sys", model: "default" },
        brief: "Verify feature slice",
      });
      await host.call(swarmAdd, {
        mission: launched.mission,
        key: "add-fallback",
        name: "fallback",
        model: { harness: "turn-only", model: "default" },
        brief: "Work on harness without native systemAppend",
      });

      await eventually(() => {
        const cmds = host.db.client
          .select()
          .from(swarmCommandsTable)
          .where(and(eq(swarmCommandsTable.m, launched.mission), eq(swarmCommandsTable.kind, "provision")))
          .all();
        return cmds.length === 4 && cmds.every((c) => c.state === "acknowledged");
      }, 55_000);

      const coordLaunch = nativeHarness.launches.find((l) => l.messages.some((m) => m.includes("member=@coordinator")));
      const workerLaunch = nativeHarness.launches.find((l) => l.messages.some((m) => m.includes("member=@impl")));
      const verifierLaunch = nativeHarness.launches.find((l) => l.messages.some((m) => m.includes("member=@review")));
      const fallbackLaunch = turnOnlyHarness.launches.find((l) => l.messages.some((m) => m.includes("member=@fallback")));

      expect(coordLaunch).toBeDefined();
      expect(workerLaunch).toBeDefined();
      expect(verifierLaunch).toBeDefined();
      expect(fallbackLaunch).toBeDefined();

      // Coordinator gets base + coordinator addendum via native systemAppend without duplicating rules in kickoff.
      expect(coordLaunch!.systemAppend).toBe(SWARM_COORDINATOR_SYSTEM_RULES);
      expect(coordLaunch!.messages[0]).not.toContain("[Niwa Swarm Rules]");
      expect(coordLaunch!.messages[0]).not.toContain("[Niwa Swarm Operating Rules]");

      // Worker & verifier get base rules only via native systemAppend without duplicating rules in kickoff.
      expect(workerLaunch!.systemAppend).toBe(SWARM_BASE_SYSTEM_RULES);
      expect(workerLaunch!.messages[0]).not.toContain("[Niwa Swarm Rules]");
      expect(workerLaunch!.messages[0]).not.toContain("[Niwa Swarm Operating Rules]");

      expect(verifierLaunch!.systemAppend).toBe(SWARM_BASE_SYSTEM_RULES);
      expect(verifierLaunch!.messages[0]).not.toContain("[Niwa Swarm Rules]");
      expect(verifierLaunch!.messages[0]).not.toContain("[Niwa Swarm Operating Rules]");

      // Harness without native systemAppend falls back cleanly to turnContext on the first turn.
      expect(fallbackLaunch!.systemAppend).toBeUndefined();
      expect(fallbackLaunch!.messages[0]).toContain(SWARM_BASE_SYSTEM_RULES);
      expect(fallbackLaunch!.messages[0]).not.toContain(SWARM_COORDINATOR_ADDENDUM);

      // Journal prepared records verify channel assignment and zero leakage into non-Swarm launch.
      const prepared = (await host.records.read({ types: [SessionEnvironmentPrepared] })).map((row) =>
        SessionEnvironmentPrepared.schema.parse(row.data),
      );
      const sectionId = `swarm:${SWARM_SYSTEM_PROVIDER_ID}:${SWARM_SYSTEM_SECTION_ID}`;
      const configuredCount = prepared.filter((p) =>
        p.sections.some((s) => s.id === sectionId && s.channel === "systemAppend" && s.state === "configured"),
      ).length;
      const fallbackCount = prepared.filter((p) =>
        p.sections.some((s) => s.id === sectionId && s.channel === "turnContext" && s.state === "pending-input"),
      ).length;
      const skippedNonSwarmCount = prepared.filter((p) => !p.sections.some((s) => s.id === sectionId)).length;

      expect(configuredCount).toBe(3);
      expect(fallbackCount).toBe(1);
      expect(skippedNonSwarmCount).toBe(1);
    } finally {
      await host.close();
      await home.cleanup();
    }
  }, 120_000);

  test("falls back to turnContext without refusing when host omits swarm from systemProviders", async () => {
    const home = await tempHome();
    const repo = join(home.path, "repo");
    initGitRepo(repo);

    const nativeHarness = createContextAwareHarness("native-sys", true);
    const host = createNiwa({ home: home.path });
    const stack = baseStack();

    host.use(
      ...stack.plugins.filter((p) => p.name !== "sessions"),
      sessions({
        harnesses: [nativeHarness.binding],
        sandbox: openBoxes(),
        niwaMcp: { command: "echo", args: [] },
        environmentContext: {},
      }),
      git({ cleanup: false }),
      swarm({
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "fallback-repo",
          local: repo,
          base: "main",
        }),
      }),
      workflow({ scheduledPrompts: false }),
    );
    await host.serve();

    try {
      await eventually(async () => {
        const { items } = await host.call(workflowList, {});
        return items.some((i) => i.builtin?.plugin === "swarm");
      }, 45_000);

      const launched = await host.call(swarmLaunch, {
        rootPin: { id: "root_fb", rev: 1 },
        profile: "standard",
        goal: "Verify fallback when swarm is not listed in systemProviders",
        autoStartCoordinator: true,
        key: "launch-fallback",
      });

      await eventually(() => {
        const cmds = host.db.client
          .select()
          .from(swarmCommandsTable)
          .where(and(eq(swarmCommandsTable.m, launched.mission), eq(swarmCommandsTable.kind, "provision")))
          .all();
        return cmds.length === 1 && cmds.every((c) => c.state === "acknowledged");
      }, 55_000);

      expect(nativeHarness.launches).toHaveLength(1);
      expect(nativeHarness.launches[0]!.systemAppend).toBeUndefined();
      expect(nativeHarness.launches[0]!.messages[0]).toContain(SWARM_COORDINATOR_SYSTEM_RULES);
    } finally {
      await host.close();
      await home.cleanup();
    }
  }, 120_000);
});
