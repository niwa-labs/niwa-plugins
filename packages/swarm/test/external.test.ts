import { describe, expect, test } from "bun:test";
import { connect, createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import { grant, principalOf } from "@niwa-labs/niwa/core";
import {
  grantExternalAccess,
  openBoardPath,
  revokeExternalAccess,
  swarm,
  swarmArtifactImport,
  swarmArtifactRead,
  swarmCancel,
  swarmCapture,
  swarmChannel,
  swarmKill,
  swarmLaunch,
  swarmList,
  swarmModels,
  swarmPause,
  swarmPost,
  swarmRead,
  swarmSnapshot,
  swarmStatus,
  swarmWait,
} from "../src/index.ts";
import { sha256Hex } from "../src/artifacts.ts";

const START = 1_800_000_000_000;

async function openExternalClient(host: ReturnType<typeof createNiwa>, homePath: string, id: string) {
  const token = host.issueToken(principalOf("client", id), { grant: grant(["swarm.*"]) });
  return connect({ home: homePath, id: `client:${id}`, token });
}

describe("Outside CLI/MCP contract, ACL delegation, external swarm.wait, idempotency, and artifacts", () => {
  test("external grants isolate missions, enforce verb/channel ACL, deny coordinator kill & @all, and recheck revocation", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "ext-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const m1 = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_ext", rev: 1 },
          profile: "standard",
          goal: "Visible mission",
          key: "l-1",
        })
      ).mission;
      const m2 = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_ext", rev: 1 },
          profile: "standard",
          goal: "Hidden sibling mission",
          key: "l-2",
        })
      ).mission;

      const reader = await openExternalClient(host, home.path, "ext-reader");
      const participant = await openExternalClient(host, home.path, "ext-part");
      try {
        // Initially zero visible missions for unbound external agent
        const emptyList = await reader.call(swarmList, {});
        expect(emptyList.items).toEqual([]);

        // Grant reader on m1 ONLY, participant on m1 channel "main" ONLY
        grantExternalAccess(host.db, { principal: "client:ext-reader", mission: m1, role: "reader" });
        grantExternalAccess(host.db, {
          principal: "client:ext-part",
          mission: m1,
          role: "participant",
          channel: "main",
        });

        // Reader sees m1 (with exact open_board) and NEVER sees m2
        const readerList = await reader.call(swarmList, {});
        expect(readerList.items.map((r) => r.mission)).toEqual([m1]);
        expect(readerList.items[0]?.open_board).toBe(openBoardPath(m1));

        await expect(reader.call(swarmStatus, { mission: m2 })).rejects.toThrow(/Access denied/);

        // Reader cannot post
        await expect(
          reader.call(swarmPost, { mission: m1, key: "r-post", body: "hello" }),
        ).rejects.toThrow(/Access denied/);

        // Participant can post on main (with external actor badge!), cannot use @all, cannot kill coordinator!
        const pPost = await participant.call(swarmPost, {
          mission: m1,
          key: "p-1",
          body: "@coordinator Status please?",
        });
        expect(pPost.seq).toBe(1);

        const readBack = await reader.call(swarmRead, { mission: m1, channel: "main" });
        expect("items" in readBack && readBack.items[0]?.authorKind).toBe("external");
        expect("items" in readBack && readBack.items[0]?.author).toContain("external:");

        await expect(
          participant.call(swarmPost, {
            mission: m1,
            key: "p-all",
            body: "@all broadcast",
            kind: "rule",
          }),
        ).rejects.toThrow(/Only owner or coordinator/);

        // Participant cannot post to ungranted channel
        await host.call(swarmChannel, { mission: m1, op: "create", name: "secret" });
        await expect(
          participant.call(swarmPost, {
            mission: m1,
            key: "p-sec",
            channel: "secret",
            body: "peek",
          }),
        ).rejects.toThrow(/Access denied/);

        // Even with explicit kill grant, external delegate CANNOT kill coordinator or cascade!
        grantExternalAccess(host.db, {
          principal: "client:ext-part",
          mission: m1,
          verbs: ["kill"],
        });
        const st = await host.call(swarmStatus, { mission: m1 });
        await expect(
          participant.call(swarmKill, {
            mission: m1,
            key: "k-coord",
            expectedRev: st.rev,
            member: "coordinator",
            expectedGen: 1,
            reason: "nope",
          }),
        ).rejects.toThrow(/Only owner may retire coordinator/);

        // Revoking grant denies immediate next call
        revokeExternalAccess(host.db, { principal: "client:ext-reader", mission: m1 });
        await expect(reader.call(swarmSnapshot, { mission: m1 })).rejects.toThrow(/Access denied/);
      } finally {
        await reader.close();
        await participant.close();
      }

      // swarm.models returns approved catalog ONLY (zero pool/quota/rate fields!)
      const models = await host.call(swarmModels, { mission: m1 });
      expect(models.items.length).toBeGreaterThan(0);
      expect(JSON.stringify(models)).not.toMatch(/pool|quota|retryAfter/i);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("external swarm.wait supports zero-poll, live wakeup, mission isolation, timeout, AbortSignal, and terminal closed", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "wait-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const mA = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_w", rev: 1 },
          profile: "standard",
          goal: "Wait A",
          key: "lw-a",
        })
      ).mission;
      const mB = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_w", rev: 1 },
          profile: "standard",
          goal: "Wait B",
          key: "lw-b",
        })
      ).mission;

      // Zero poll returns timeout immediately
      const zero = await host.call(swarmWait, { mission: mA, since: 0, timeoutMs: 0 });
      expect(zero).toMatchObject({ mission: mA, state: "timeout", items: [], through: 0, head: 0, more: false });

      // Start blocking external wait on mA; post to mB (must NOT wake mA!), then post to mA (wakes immediately!)
      const waiting = host.call(swarmWait, { mission: mA, since: 0, timeoutMs: 5_000 });
      await host.call(swarmPost, { mission: mB, key: "pb-1", body: "Noise on B" });
      await host.call(swarmPost, { mission: mA, key: "pa-1", body: "@coordinator Hello A" });

      const woke = await waiting;
      expect(woke).toMatchObject({ mission: mA, state: "messages", through: 1, head: 1, more: false });
      if ("items" in woke) {
        expect(woke.items).toHaveLength(1);
        expect(woke.items[0]?.body).toBe("@coordinator Hello A");
      }

      // AbortSignal cancels waiter cleanly without hanging
      const ac = new AbortController();
      const abortWait = host.call(
        swarmWait,
        { mission: mA, since: 1, timeoutMs: 10_000 },
        { signal: ac.signal },
      );
      setTimeout(() => ac.abort(), 30);
      const aborted = await abortWait;
      expect(aborted).toMatchObject({ mission: mA, state: "timeout", items: [] });

      // Terminal mission: returns buffered unread messages FIRST, then `state: "closed"`!
      await host.call(swarmPost, { mission: mA, key: "pa-2", body: "Final update" });
      const stA = await host.call(swarmStatus, { mission: mA });
      await host.call(swarmCancel, {
        mission: mA,
        key: "cancel-a",
        expectedRev: stA.rev,
        reason: "Finished test",
      });

      const buffered = await host.call(swarmWait, { mission: mA, since: 1, timeoutMs: 100 });
      expect(buffered).toMatchObject({ mission: mA, state: "messages", through: 2 });

      const closed = await host.call(swarmWait, { mission: mA, since: 2, timeoutMs: 100 });
      expect(closed).toMatchObject({ mission: mA, state: "closed", items: [], through: 2 });
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("idempotency deduplicates BEFORE revision CAS and conflicts on changed payload; artifact import validates PNG & rejects SVG", async () => {
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const textBytes = new TextEncoder().encode("Привет мир! ".repeat(50));
    const appFiles = new Map<string, Uint8Array>([
      ["file-png", pngBytes],
      ["file-txt", textBytes],
      ["file-svg", new TextEncoder().encode("<svg><script>alert(1)</script></svg>")],
    ]);

    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        readAppFile: async (id) => appFiles.get(id),
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "art-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const l1 = await host.call(swarmLaunch, {
        rootPin: { id: "root_art", rev: 1 },
        profile: "standard",
        goal: "Idempotency & artifacts",
        key: "same-launch-key",
      });
      // Exact replay returns original mission id!
      const l2 = await host.call(swarmLaunch, {
        rootPin: { id: "root_art", rev: 1 },
        profile: "standard",
        goal: "Idempotency & artifacts",
        key: "same-launch-key",
      });
      expect(l2.mission).toBe(l1.mission);

      // Changed payload with same key -> conflict!
      await expect(
        host.call(swarmLaunch, {
          rootPin: { id: "root_art", rev: 1 },
          profile: "standard",
          goal: "Different goal!",
          key: "same-launch-key",
        }),
      ).rejects.toThrow(/already used/i);

      // Control command idempotency replay succeeds even AFTER rev moved forward!
      const st0 = await host.call(swarmStatus, { mission: l1.mission });
      const p1 = await host.call(swarmPause, {
        mission: l1.mission,
        key: "pause-idem",
        expectedRev: st0.rev,
        reason: "Hold",
      });
      const p2 = await host.call(swarmPause, {
        mission: l1.mission,
        key: "pause-idem",
        expectedRev: st0.rev, // stale rev, but same key + payload -> returns original command!
        reason: "Hold",
      });
      expect(p2.command).toBe(p1.command);

      // SVG rejected for capture!
      await expect(
        host.call(swarmArtifactImport, {
          mission: l1.mission,
          rootPin: { id: "root_art", rev: 1 },
          appFileId: "file-svg",
          digest: sha256Hex(appFiles.get("file-svg")!),
          bytes: appFiles.get("file-svg")!.byteLength,
          mime: "image/svg+xml",
          purpose: "capture",
          key: "imp-svg",
        }),
      ).rejects.toThrow(/Unsupported image mime|image\/png/i);

      // Valid PNG imports & attaches to Screenshot Reel!
      const pngImp = await host.call(swarmArtifactImport, {
        mission: l1.mission,
        rootPin: { id: "root_art", rev: 1 },
        appFileId: "file-png",
        digest: sha256Hex(pngBytes),
        bytes: pngBytes.byteLength,
        mime: "image/png",
        purpose: "capture",
        key: "imp-png",
      });
      const cap = await host.call(swarmCapture, {
        mission: l1.mission,
        key: "cap-1",
        artifact: pngImp.ref,
        caption: "Before/after dashboard render",
        post: true,
      });
      expect(cap.capture.mime).toBe("image/png");
      expect(cap.seq).toBeGreaterThan(0);

      // UTF-8 multi-byte chunked text read never splits UTF-8 codepoints!
      const txtImp = await host.call(swarmArtifactImport, {
        mission: l1.mission,
        rootPin: { id: "root_art", rev: 1 },
        appFileId: "file-txt",
        digest: sha256Hex(textBytes),
        bytes: textBytes.byteLength,
        mime: "text/plain",
        purpose: "evidence",
        key: "imp-txt",
      });
      const chunk1 = await host.call(swarmArtifactRead, {
        mission: l1.mission,
        ref: txtImp.ref,
        offset: 0,
        maxBytes: 15, // right in the middle of Cyrillic 2-byte characters
      });
      expect(chunk1.text).not.toContain("\uFFFD");
      expect(chunk1.nextOffset).toBeDefined();
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
