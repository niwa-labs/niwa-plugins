import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { connect, createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import { grant, principalOf } from "@niwa-labs/niwa/core";
import {
  EMPTY_FILE_DIGEST,
  assertNoSymlinkEscape,
  auditManifestDiff,
  captureDirectoryManifest,
  normalizeOwnedPath,
  prefixesOverlap,
  reserveOwnershipClaimsInTx,
  swarm,
  swarmAck,
  swarmAdd,
  swarmBuild,
  swarmDrain,
  swarmEdit,
  swarmGenerationsTable,
  swarmKill,
  swarmLaunch,
  swarmMembersTable,
  swarmModel,
  swarmPlanPatch,
  swarmStatus,
} from "../src/index.ts";
import { sha256Hex } from "../src/artifacts.ts";

const START = 1_800_000_000_000;

async function openMemberClient(host: ReturnType<typeof createNiwa>, homePath: string, mark: string) {
  const token = host.issueToken(principalOf("session", mark), { grant: grant(["swarm.*"]) });
  return connect({ home: homePath, id: `session:${mark}`, token });
}

describe("Mandatory 3A area ownership, edit broker, build broker, helper bounds, kill, and model switch", () => {
  test("path normalization rejects absolute, traversal, globs, case aliases, and symlink escapes", async () => {
    expect(normalizeOwnedPath("./src/core/").path).toBe("src/core");
    expect(() => normalizeOwnedPath("/etc/passwd")).toThrow(/root-relative/i);
    expect(() => normalizeOwnedPath("../escape")).toThrow(/traversal/i);
    expect(() => normalizeOwnedPath("src/*.ts")).toThrow(/glob/i);
    expect(prefixesOverlap("src/core", "SRC/CORE/mod.ts")).toBe(true);
    expect(prefixesOverlap("src/core", "src/core2")).toBe(false);

    const tmp = await tempHome();
    const outside = await tempHome();
    try {
      mkdirSync(join(tmp.path, "src"), { recursive: true });
      writeFileSync(join(outside.path, "secret.txt"), "top-secret");
      symlinkSync(join(outside.path, "secret.txt"), join(tmp.path, "src", "evil.txt"));

      expect(() => assertNoSymlinkEscape(tmp.path, "src/evil.txt")).toThrow(/symlink/i);
    } finally {
      await tmp.cleanup();
      await outside.cleanup();
    }
  });

  test("3A edit broker enforces assigned member, claim fence, expected file digest, and invalidates stale acceptance", async () => {
    const repo = await tempHome();
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "edit-repo",
          local: repo.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      mkdirSync(join(repo.path, "src", "kernel"), { recursive: true });
      const beforeManifest = captureDirectoryManifest(repo.path);

      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_edit", rev: 1 },
        profile: "standard",
        goal: "Controlled 3A edits",
        key: "l-edit",
      });
      await host.call(swarmAdd, {
        mission,
        key: "add-w",
        name: "writer",
        brief: "Edit kernel",
        ownedPaths: ["src/kernel"],
      });

      const wRow = host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "writer")))
        .get()!;
      host.db.client
        .update(swarmGenerationsTable)
        .set({ mark: "mark-writer", session: "s-writer", status: "bound" })
        .where(eq(swarmGenerationsTable.member, wRow.id))
        .run();

      await host.call(swarmPlanPatch, {
        mission,
        key: "plan-1",
        baseRev: 0,
        reason: "Add kernel node",
        ops: [
          { op: "thread", id: "t1", phase: "p1", ordinal: 0, title: "Kernel", goal: "Core" },
          { op: "addNode", id: "n1", thread: "t1", title: "Kernel impl", owner: "writer", paths: ["src/kernel"], estimate: 2 },
        ],
      });

      // Reserve explicit write claim on node n1 (different path under src/kernel)
      const { fence } = host.db.transaction((tx) =>
        reserveOwnershipClaimsInTx({
          tx,
          resource: "root:root_edit",
          missionId: mission,
          nodeId: "n1",
          memberName: "writer",
          paths: ["src/kernel/mod.ts"],
          mode: "write",
          actorId: "session:mark-writer",
          now: START,
          rootDirForSymlinkCheck: repo.path,
        }),
      );

      // Owner cannot call swarm.edit directly (Section 3.8 matrix: O = "-")
      await expect(
        host.call(swarmEdit, {
          mission,
          key: "owner-edit",
          node: "n1",
          path: "src/kernel/mod.ts",
          fence,
          expectedDigest: EMPTY_FILE_DIGEST,
          content: "export const v = 1;\n",
        }),
      ).rejects.toThrow(/Access denied/);

      const writerClient = await openMemberClient(host, home.path, "mark-writer");
      try {
        // Stale fence fails closed
        await expect(
          writerClient.call(swarmEdit, {
            key: "bad-fence",
            node: "n1",
            path: "src/kernel/mod.ts",
            fence: fence + 99,
            expectedDigest: EMPTY_FILE_DIGEST,
            content: "export const v = 1;\n",
          }),
        ).rejects.toThrow(/fence/i);

        // Out-of-claim path fails closed
        await expect(
          writerClient.call(swarmEdit, {
            key: "bad-path",
            node: "n1",
            path: "src/other/file.ts",
            fence,
            expectedDigest: EMPTY_FILE_DIGEST,
            content: "nope",
          }),
        ).rejects.toThrow(/outside owned write claims/i);

        // Valid edit succeeds with digest check & evidence receipt
        const edit1 = await writerClient.call(swarmEdit, {
          key: "ok-edit-1",
          node: "n1",
          path: "src/kernel/mod.ts",
          fence,
          expectedDigest: EMPTY_FILE_DIGEST,
          content: "export const v = 1;\n",
        });
        expect(edit1.digest).toBe(sha256Hex("export const v = 1;\n"));
        expect(readFileSync(join(repo.path, "src/kernel/mod.ts"), "utf8")).toBe("export const v = 1;\n");

        // Stale expectedDigest on second edit fails closed!
        await expect(
          writerClient.call(swarmEdit, {
            key: "stale-dig",
            node: "n1",
            path: "src/kernel/mod.ts",
            fence,
            expectedDigest: EMPTY_FILE_DIGEST,
            content: "export const v = 2;\n",
          }),
        ).rejects.toThrow(/Expected digest/);
      } finally {
        await writerClient.close();
      }

      // Audit manifest diff confirms zero out-of-scope violations
      const afterManifest = captureDirectoryManifest(repo.path);
      const diff = auditManifestDiff({
        before: beforeManifest,
        after: afterManifest,
        ownedPrefixes: ["src/kernel"],
      });
      expect(diff.added).toEqual(["src/kernel/mod.ts"]);
      expect(diff.violations).toEqual([]);
    } finally {
      await host.close();
      await home.cleanup();
      await repo.cleanup();
    }
  });

  test("3A build broker passes ONLY CARGO_TARGET_DIR with allowlisted templates and rejects raw/unknown templates", async () => {
    const repo = await tempHome();
    const targetDir = await tempHome();
    const home = await tempHome();
    const capturedEnvs: Record<string, string>[] = [];

    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "rust-repo",
          local: repo.path,
          base: "main",
        }),
        buildProfiles: [
          {
            id: "cargo-shared",
            rootPin: { id: "root_rust", rev: 1 },
            targetDir: targetDir.path,
            minFreeBytes: 1,
            templates: {
              "cargo-check": { id: "cargo-check", argv: ["cargo", "check", "--workspace"] },
            },
          },
        ],
        presets: [
          {
            id: "rust-3a",
            title: "Rust 3A",
            description: "Controlled Cargo builds",
            workspaceMode: "inherit",
            requireIndependentReview: true,
            maxLiveMembers: 8,
            maxDepth: 2,
            buildProfileId: "cargo-shared",
            policy: { buildProfileId: "cargo-shared" },
          },
        ],
        buildRunner: async ({ argv, env }) => {
          capturedEnvs.push(env);
          return { exit: 0, output: `ran: ${argv.join(" ")}` };
        },
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_rust", rev: 1 },
        profile: "rust-3a",
        goal: "Build workspace",
        key: "l-rust",
      });
      await host.call(swarmPlanPatch, {
        mission,
        key: "p-rust",
        baseRev: 0,
        reason: "Add build node",
        ops: [
          { op: "thread", id: "t1", phase: "p1", ordinal: 0, title: "Build", goal: "Check" },
          { op: "addNode", id: "b1", thread: "t1", title: "Cargo check", estimate: 1 },
        ],
      });

      // Unknown / arbitrary shell template rejected!
      await expect(
        host.call(swarmBuild, {
          mission,
          key: "b-bad",
          node: "b1",
          template: "rm -rf /",
          sourceDigest: "sha-src-1",
        }),
      ).rejects.toThrow(/not in profile.*allowlist/i);

      // Approved template runs with CARGO_TARGET_DIR pinned and zero arbitrary secrets
      const ok = await host.call(swarmBuild, {
        mission,
        key: "b-ok",
        node: "b1",
        template: "cargo-check",
        sourceDigest: "sha-src-1",
      });
      expect(ok.state).toBe("acknowledged");
      expect(capturedEnvs).toHaveLength(1);
      expect(capturedEnvs[0]!.CARGO_TARGET_DIR).toContain(targetDir.path.replace(/^\/private/, ""));
      expect(Object.keys(capturedEnvs[0]!).every((k) => ["CARGO_TARGET_DIR", "PATH", "HOME", "RUSTUP_HOME", "CARGO_HOME"].includes(k))).toBe(true);
    } finally {
      await host.close();
      await home.cleanup();
      await repo.cleanup();
      await targetDir.cleanup();
    }
  });

  test("helper bounds, kill reparenting, settled-boundary model switch, and stale generation denial", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        catalog: [
          // Launch validates the coordinator model against the same approved catalog.
          {
            harness: "default",
            model: "default",
            displayName: "Default",
            efforts: ["high"],
            supportsMcp: true,
            supportsResume: true,
            supportsLiveSteer: false,
            recommendedRoles: ["coordinator", "worker"],
          },
          {
            harness: "h1",
            model: "model-a",
            displayName: "Model A",
            efforts: ["high"],
            supportsMcp: true,
            supportsResume: true,
            supportsLiveSteer: false,
            recommendedRoles: ["coordinator", "worker"],
          },
          {
            harness: "h2",
            model: "model-b",
            displayName: "Model B",
            efforts: ["high"],
            supportsMcp: true,
            supportsResume: true,
            supportsLiveSteer: false,
            recommendedRoles: ["worker"],
          },
        ],
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "roster-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_r", rev: 1 },
        profile: "standard",
        goal: "Test roster controls",
        key: "l-roster",
      });

      // Add worker with restricted write paths
      const addedLead = await host.call(swarmAdd, {
        mission,
        key: "add-lead",
        name: "lead",
        brief: "Lead area",
        model: { harness: "h1", model: "model-a" },
        ownedPaths: ["src/a"],
      });

      // Supervisor drains & acks provision command to bind session + mark
      const dProv = await host.call(swarmDrain, { mission, epoch: 1, limit: 16 });
      const provCmd = dProv.commands.find((c) => c.id === addedLead.commands[0])!;
      expect(provCmd.payload.repo).toBe(home.path);
      expect(provCmd.payload.base).toBe("main");
      expect(provCmd.payload.cwd).toBe(home.path);
      expect(Array.isArray(provCmd.payload.visibleActions)).toBe(true);
      expect(provCmd.payload.visibleActions).toContain("swarm.post");
      await host.call(swarmAck, {
        mission,
        epoch: 1,
        id: provCmd.id,
        fence: provCmd.fence,
        status: "acknowledged",
        result: { session: "s-lead-g1", mark: "mark-lead-g1" },
      });

      const leadRow = host.db.client
        .select()
        .from(swarmMembersTable)
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "lead")))
        .get()!;
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting" })
        .where(eq(swarmMembersTable.id, leadRow.id))
        .run();

      const leadG1Client = await openMemberClient(host, home.path, "mark-lead-g1");
      try {
        // Helper trying to escalate outside adder's ownedPaths ("src/b") MUST be denied!
        await expect(
          leadG1Client.call(swarmAdd, {
            key: "add-esc",
            name: "helper-bad",
            brief: "Try escalate",
            model: { harness: "h1", model: "model-a" },
            ownedPaths: ["src/b"],
          }),
        ).rejects.toThrow(/exceeds adder's owned write set/i);

        // Valid helper under lead (depth 2) succeeds
        await leadG1Client.call(swarmAdd, {
          key: "add-helper",
          name: "helper-ok",
          brief: "Assist lead",
          model: { harness: "h1", model: "model-a" },
        });

        // Model switch on settled lead (g1 -> g2)
        const st0 = await host.call(swarmStatus, { mission });
        const swAck = await host.call(swarmModel, {
          mission,
          key: "sw-1",
          expectedRev: st0.rev,
          member: "lead",
          expectedGen: 1,
          to: { harness: "h2", model: "model-b" },
        });
        const drained = await host.call(swarmDrain, { mission, epoch: 1, limit: 16 });
        const swCmd = drained.commands.find((c) => c.id === swAck.command)!;
        expect(swCmd.payload.startKey).toBeTypeOf("string");
        expect(swCmd.payload.oldSession).toBe("s-lead-g1");
        expect(swCmd.payload.cwd).toBe(home.path);
        expect(Array.isArray(swCmd.payload.visibleActions)).toBe(true);
        expect(swCmd.payload.visibleActions).toContain("swarm.post");
        await host.call(swarmAck, {
          mission,
          epoch: 1,
          id: swCmd.id,
          fence: swCmd.fence,
          status: "acknowledged",
          result: { session: "s-lead-g2", mark: "mark-lead-g2" },
        });

        // Old generation mark-lead-g1 MUST be denied (never falls through to external!)
        await expect(leadG1Client.call(swarmStatus, {})).rejects.toThrow(/Access denied/);
      } finally {
        await leadG1Client.close();
      }

      // New generation mark-lead-g2 works and sees generation 2!
      const leadG2Client = await openMemberClient(host, home.path, "mark-lead-g2");
      let st2;
      try {
        st2 = await leadG2Client.call(swarmStatus, {});
        expect(st2.roster.items.find((m) => m.name === "lead")?.generation).toBe(2);
      } finally {
        await leadG2Client.close();
      }

      // Kill lead (g2) -> surviving helper-ok is reparented to coordinator!
      const killAck = await host.call(swarmKill, {
        mission,
        key: "kill-lead",
        expectedRev: st2.rev,
        member: "lead",
        expectedGen: 2,
        reason: "Retire lead",
      });
      const d2 = await host.call(swarmDrain, { mission, epoch: 1, limit: 16 });
      const kCmd = d2.commands.find((c) => c.id === killAck.command)!;
      await host.call(swarmAck, {
        mission,
        epoch: 1,
        id: kCmd.id,
        fence: kCmd.fence,
        status: "acknowledged",
        result: { killed: true },
      });

      const st3 = await host.call(swarmStatus, { mission });
      expect(st3.roster.items.find((m) => m.name === "lead")?.state).toBe("killed");
      expect(st3.roster.items.find((m) => m.name === "helper-ok")?.parent).toBe("coordinator");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
