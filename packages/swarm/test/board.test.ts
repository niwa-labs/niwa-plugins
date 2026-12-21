import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { connect, createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import { grant, principalOf } from "@niwa-labs/niwa/core";
import { previewOfBody } from "../src/board.ts";
import { escapeUntrustedTags } from "../src/untrusted.ts";
import {
  parseBoardTokens,
  swarm,
  swarmAdd,
  swarmChannel,
  swarmCommandsTable,
  swarmDrain,
  swarmGenerationsTable,
  swarmLaunch,
  swarmMembersTable,
  swarmPause,
  swarmPost,
  swarmRead,
  swarmResume,
  swarmStatus,
  swarmWait,
} from "../src/index.ts";
import { visibleActionsForRole } from "../src/recovery.ts";

const START = 1_800_000_000_000;

async function openMemberClient(host: ReturnType<typeof createNiwa>, homePath: string, mark: string) {
  const token = host.issueToken(principalOf("session", mark), { grant: grant(["swarm.*"]) });
  return connect({ home: homePath, id: `session:${mark}`, token });
}

async function setupMission(clock = testClock(START)) {
  const home = await tempHome();
  const host = createNiwa({ home: home.path, clock });
  host.use(
    swarm({
      registerBuiltinWorkflow: false,
      autoStartSupervisor: false,
      resolveRoot: async (pin) => ({
        id: pin.id,
        rev: pin.rev,
        label: "synthetic-repo",
        local: home.path,
        base: "main",
        remote: null,
      }),
    }),
  );
  await host.serve();
  const launched = await host.call(swarmLaunch, {
    rootPin: { id: "root_alpha", rev: 1 },
    profile: "standard",
    goal: "Verify board semantics",
    key: "launch-1",
  });
  return { home, host, clock, mission: launched.mission };
}

describe("Swarm board parser, channels, cursors, and member end-turn wait", () => {
  test("mention parser ignores code blocks, inline code, quoted lines, emails, URLs, and escaped tokens", () => {
    const body = [
      "Hello @alice and @review and @#proof referencing #12.",
      "Ignore `@bob` and \\@charlie and \\#99.",
      "Contact dev@alice.example.com or https://bob@example.com/path#44.",
      "> @bob quoted line should not notify #77",
      "```ts",
      "// @bob @#proof @all #88 inside fenced block",
      "```",
    ].join("\n");

    const parsed = parseBoardTokens(
      body,
      new Set(["alice", "bob", "charlie"]),
      new Set(["review"]),
      new Set(["main", "proof"]),
    );
    expect(parsed.members).toEqual(["alice"]);
    expect(parsed.groups).toEqual(["review"]);
    expect(parsed.channels).toEqual(["proof"]);
    expect(parsed.all).toBe(false);
    expect(parsed.refs).toEqual([12]);
    expect(parsed.unknownDestinations).toEqual([]);
  });

  test("group aliases match explicit groups only (no substring matching) and reject unknown mentions with suggestions", async () => {
    const ctx = await setupMission();
    try {
      const added = await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-rev",
        name: "rev",
        brief: "Review slices",
        n: 2,
      });
      expect(added.members.map((m) => m.name)).toEqual(["rev-1", "rev-2"]);

      // Also add unrelated member whose name starts with `rev` (NOT part of group `rev`)
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-reviewer",
        name: "reviewer-solo",
        brief: "Solo reviewer",
      });

      // Posting to @rev hits ONLY rev-1 and rev-2 (2 recipients, NOT reviewer-solo!)
      const groupPost = await ctx.host.call(swarmPost, {
        mission: ctx.mission,
        key: "post-group",
        body: "@rev Please check checkpoint",
      });
      expect(groupPost.recipientCount).toBe(2);

      // Unknown destination rejected with suggestion
      await expect(
        ctx.host.call(swarmPost, {
          mission: ctx.mission,
          key: "post-bad",
          body: "@rev-9 hello",
        }),
      ).rejects.toThrow(/Unknown destination/);
    } finally {
      await ctx.host.close();
      await ctx.home.cleanup();
    }
  });

  test("channels support create, subscribe, @#channel cross-channel snapshot, and archive freeze", async () => {
    const ctx = await setupMission();
    try {
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-a",
        name: "alice",
        brief: "Work on proof",
      });
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-b",
        name: "bob",
        brief: "Work on sim",
      });

      await ctx.host.call(swarmChannel, {
        mission: ctx.mission,
        op: "create",
        name: "proof",
      });
      await ctx.host.call(swarmChannel, {
        mission: ctx.mission,
        op: "subscribe",
        name: "proof",
        member: "alice",
      });

      // Posting in main with @#proof targets subscribers of #proof (alice)
      const chMention = await ctx.host.call(swarmPost, {
        mission: ctx.mission,
        key: "ch-mention",
        channel: "main",
        body: "@#proof Please verify lemma",
      });
      expect(chMention.recipientCount).toBe(1);

      // Archive freezes writes and subscriptions
      await ctx.host.call(swarmChannel, {
        mission: ctx.mission,
        op: "archive",
        name: "proof",
      });
      await expect(
        ctx.host.call(swarmPost, {
          mission: ctx.mission,
          key: "post-archived",
          channel: "proof",
          body: "Should fail",
        }),
      ).rejects.toThrow(/archived/);
      await expect(
        ctx.host.call(swarmChannel, {
          mission: ctx.mission,
          op: "subscribe",
          name: "proof",
          member: "bob",
        }),
      ).rejects.toThrow(/archived/);
    } finally {
      await ctx.host.close();
      await ctx.home.cleanup();
    }
  });

  test("swarm.channel is visible to all roles and enforces ACLs for bound workers and coordinator", async () => {
    for (const role of ["coordinator", "worker", "verifier"] as const) {
      expect(visibleActionsForRole(role)).toContain("swarm.channel");
    }

    const ctx = await setupMission();
    try {
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-w1",
        name: "alice",
        brief: "Work on backend",
      });
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-w2",
        name: "bob",
        brief: "Work on frontend",
      });

      const bindMember = (name: string, mark: string, session: string) => {
        const row = ctx.host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, ctx.mission), eq(swarmMembersTable.name, name)))
          .get()!;
        ctx.host.db.client
          .update(swarmGenerationsTable)
          .set({ mark, session, status: "bound" })
          .where(eq(swarmGenerationsTable.member, row.id))
          .run();
      };
      bindMember("alice", "mark-alice-ch", "s-alice-ch");
      bindMember("bob", "mark-bob-ch", "s-bob-ch");

      const aliceClient = await openMemberClient(ctx.host, ctx.home.path, "mark-alice-ch");
      const bobClient = await openMemberClient(ctx.host, ctx.home.path, "mark-bob-ch");
      try {
        const created = await aliceClient.call(swarmChannel, {
          op: "create",
          name: "backend",
        });
        expect(created.channel?.name).toBe("backend");

        const listed = await bobClient.call(swarmChannel, { op: "list" });
        expect(listed.items?.map((c) => c.name)).toContain("backend");

        await bobClient.call(swarmChannel, { op: "subscribe", name: "backend" });

        // Worker cannot subscribe another member or archive a channel.
        await expect(
          aliceClient.call(swarmChannel, { op: "subscribe", name: "backend", member: "bob" }),
        ).rejects.toThrow(/own subscriptions/);
        await expect(
          aliceClient.call(swarmChannel, { op: "archive", name: "backend" }),
        ).rejects.toThrow(/coordinator/);

        const ping = await aliceClient.call(swarmPost, {
          key: "ch-ping",
          channel: "main",
          body: "@#backend API contract ready",
        });
        expect(ping.recipientCount).toBe(1);

        await bobClient.call(swarmChannel, { op: "unsubscribe", name: "backend" });
        const afterUnsub = await aliceClient.call(swarmPost, {
          key: "ch-ping-2",
          channel: "main",
          body: "@#backend Follow-up",
        });
        expect(afterUnsub.recipientCount).toBe(0);
      } finally {
        await aliceClient.close();
        await bobClient.close();
      }
    } finally {
      await ctx.host.close();
      await ctx.home.cleanup();
    }
  });

  test("@all requires owner/coordinator AND kind contract or rule; worker is denied", async () => {
    const ctx = await setupMission();
    try {
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-w",
        name: "alice",
        brief: "Implement feature",
      });

      // Bind alice generation mark so she can call as authenticated bound member
      const aliceMember = ctx.host.db.client
        .select()
        .from(swarmMembersTable)
        .where(eq(swarmMembersTable.name, "alice"))
        .get()!;
      ctx.host.db.client
        .update(swarmGenerationsTable)
        .set({ mark: "mark-alice-1", session: "s-alice-1", status: "bound" })
        .where(eq(swarmGenerationsTable.member, aliceMember.id))
        .run();

      // Owner with wrong kind -> rejected
      await expect(
        ctx.host.call(swarmPost, {
          mission: ctx.mission,
          key: "all-wrong-kind",
          body: "@all hello",
          kind: "message",
        }),
      ).rejects.toThrow(/contract.*rule/i);

      // Owner with kind: "rule" -> succeeds
      const rulePost = await ctx.host.call(swarmPost, {
        mission: ctx.mission,
        key: "all-rule",
        body: "@all Keep public API stable",
        kind: "rule",
      });
      expect(rulePost.recipientCount).toBeGreaterThanOrEqual(2);

      // Worker trying @all -> denied even with kind: "rule"
      const aliceClient = await openMemberClient(ctx.host, ctx.home.path, "mark-alice-1");
      try {
        await expect(
          aliceClient.call(swarmPost, { key: "worker-all", body: "@all broadcast", kind: "rule" }),
        ).rejects.toThrow(/Only owner or coordinator/);
      } finally {
        await aliceClient.close();
      }
    } finally {
      await ctx.host.close();
      await ctx.home.cleanup();
    }
  });

  test("reply without a mention wakes only the parent author, once, and remains readable to the team", async () => {
    const { host, home, mission } = await setupMission();
    const bind = async (name: string) => {
      await host.call(swarmAdd, {mission, name, key:"add-" + name, brief:"Check the change"});
      const member = host.db.client.select().from(swarmMembersTable).where(eq(swarmMembersTable.name, name)).get()!;
      host.db.client.update(swarmGenerationsTable).set({mark:name+"-1",session:"s-"+name,status:"bound"})
        .where(eq(swarmGenerationsTable.member, member.id)).run();
      return openMemberClient(host, home.path, name+"-1");
    };
    try {
      const alice = await bind("alice");
      const bob = await bind("bob");
      try {
        const first = await alice.call(swarmPost, { key:"ask", body:"Can you confirm the parser behavior?" });
        const reply = {mission, key:"answer", body:"Confirmed by the integration test.", replyTo:first.seq};
        const posted = await host.call(swarmPost, reply);
        expect(posted.rootSeq).toBe(first.seq);
        expect((await host.call(swarmPost,reply)).seq).toBe(posted.seq);
        const waiting = await alice.call(swarmWait,{since:first.seq,mentions_only:true});
        expect(waiting).toMatchObject({parked:false});
        if ("parked" in waiting && !waiting.parked) expect(waiting.items.map(item => item.seq)).toEqual([posted.seq]);
        expect(await bob.call(swarmWait,{since:first.seq,mentions_only:true})).toMatchObject({parked:true});
        const read = await bob.call(swarmRead,{seqs:[posted.seq]});
        expect("items" in read && read.items.map(p=>p.seq)).toEqual([posted.seq]);
      } finally { await alice.close(); await bob.close(); }
    } finally { await host.close(); await home.cleanup(); }
  });

  test("sparse #seq lookup never acknowledges unseen lower posts, and member swarm.wait parks end-turn", async () => {
    const ctx = await setupMission();
    try {
      const added = await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-w",
        name: "alice",
        brief: "Start work",
      });
      const briefSeq = added.briefSeqs[0]!;

      const aliceMember = ctx.host.db.client
        .select()
        .from(swarmMembersTable)
        .where(eq(swarmMembersTable.name, "alice"))
        .get()!;
      ctx.host.db.client
        .update(swarmGenerationsTable)
        .set({ mark: "mark-alice-1", session: "s-alice-1", status: "bound" })
        .where(eq(swarmGenerationsTable.member, aliceMember.id))
        .run();

      // Post two messages mentioning alice: seq1 and seq2
      const p1 = await ctx.host.call(swarmPost, {
        mission: ctx.mission,
        key: "m1",
        body: "@alice first task",
      });
      const p2 = await ctx.host.call(swarmPost, {
        mission: ctx.mission,
        key: "m2",
        body: "@alice second task",
        replyTo: p1.seq,
      });
      expect(p2.rootSeq).toBe(p1.seq);

      const aliceClient = await openMemberClient(ctx.host, ctx.home.path, "mark-alice-1");
      try {
        // Alice reads ONLY p2 via sparse seqs lookup — must NOT mark p1 as seen!
        const sparse = await aliceClient.call(swarmRead, { seqs: [p2.seq] });
        expect("items" in sparse && sparse.items.map((i) => i.seq)).toEqual([p2.seq]);

        // Calling member swarm.wait(since: briefSeq) immediately returns the unseen p1!
        const waitBatch = await aliceClient.call(swarmWait, { since: briefSeq, mentions_only: true });
        expect(waitBatch).toMatchObject({ parked: false });
        if ("parked" in waitBatch && !waitBatch.parked) {
          expect(waitBatch.items.map((i) => i.seq)).toEqual([p1.seq]);
        }

        // Now all mentions are seen -> swarm.wait parks end-turn (`{ parked: true, endTurn: true }`)
        const parked = await aliceClient.call(swarmWait, { since: p2.seq, mentions_only: true });
        expect(parked).toMatchObject({ parked: true, endTurn: true, since: p2.seq });

        // Bound member CANNOT escape to external blocking wait by supplying mission/timeoutMs
        await expect(
          aliceClient.call(swarmWait, { mission: ctx.mission, since: p2.seq, timeoutMs: 1000 }),
        ).rejects.toThrow(/end-turn wait/);
      } finally {
        await aliceClient.close();
      }
    } finally {
      await ctx.host.close();
      await ctx.home.cleanup();
    }
  });

  test("board mentions auto-wake waiting bound coordinator and verifier, coalesce bursts, respect waitMode, and defer while paused until resume", async () => {
    const ctx = await setupMission();
    try {
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-worker",
        name: "alice",
        brief: "Implement feature",
      });
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-review",
        name: "review",
        role: "verifier",
        brief: "Review feature",
      });
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-watcher",
        name: "watcher",
        brief: "Watch main channel",
      });

      const bindAndWait = (name: string) => {
        const member = ctx.host.db.client
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, ctx.mission), eq(swarmMembersTable.name, name)))
          .get()!;
        ctx.host.db.client
          .update(swarmGenerationsTable)
          .set({ mark: `mark-${name}-1`, session: `s-${name}-1`, status: "bound" })
          .where(eq(swarmGenerationsTable.member, member.id))
          .run();
        ctx.host.db.client
          .update(swarmCommandsTable)
          .set({ state: "acknowledged" })
          .where(
            and(
              eq(swarmCommandsTable.m, ctx.mission),
              eq(swarmCommandsTable.member, name),
              eq(swarmCommandsTable.kind, "provision"),
            ),
          )
          .run();
        ctx.host.db.client
          .update(swarmMembersTable)
          .set({ state: "waiting" })
          .where(eq(swarmMembersTable.id, member.id))
          .run();
        return member;
      };

      bindAndWait("coordinator");
      bindAndWait("alice");
      bindAndWait("review");
      bindAndWait("watcher");

      // Watcher opts into mentions_only: false (waitMode: "all"), review stays mentions_only: true
      const watcherClient = await openMemberClient(ctx.host, ctx.home.path, "mark-watcher-1");
      const aliceClient = await openMemberClient(ctx.host, ctx.home.path, "mark-alice-1");
      try {
        const status0 = await ctx.host.call(swarmStatus, { mission: ctx.mission });
        const parkedWatcher = await watcherClient.call(swarmWait, {
          since: status0.boardSeq,
          mentions_only: false,
        });
        expect(parkedWatcher).toMatchObject({ parked: true, endTurn: true });

        // 1. Alice posts mentioning @coordinator and @review -> both auto-wake, watcher wakes via waitMode: "all"
        await aliceClient.call(swarmPost, {
          key: "submit-1",
          body: "@coordinator @review Ready for verification",
        });

        const wakes1 = ctx.host.db.client
          .select()
          .from(swarmCommandsTable)
          .where(and(eq(swarmCommandsTable.m, ctx.mission), eq(swarmCommandsTable.kind, "wake")))
          .all();
        expect(wakes1.map((c) => c.member).sort()).toEqual(["coordinator", "review", "watcher"]);
        expect(wakes1.every((c) => c.state === "pending")).toBe(true);

        const stAfter1 = await ctx.host.call(swarmStatus, { mission: ctx.mission });
        expect(stAfter1.roster.items.find((m) => m.name === "coordinator")?.state).toBe("queued");
        expect(stAfter1.roster.items.find((m) => m.name === "review")?.state).toBe("queued");
        expect(stAfter1.roster.items.find((m) => m.name === "watcher")?.state).toBe("queued");
        expect(stAfter1.roster.items.find((m) => m.name === "alice")?.state).toBe("waiting");

        // 2. Burst of additional mentions to @coordinator and @review MUST coalesce (zero duplicate wakes!)
        await aliceClient.call(swarmPost, {
          key: "submit-2",
          body: "@coordinator @review Follow-up commit digest",
        });
        await aliceClient.call(swarmPost, {
          key: "submit-3",
          body: "@coordinator @review Tests passed",
        });

        const wakes2 = ctx.host.db.client
          .select()
          .from(swarmCommandsTable)
          .where(and(eq(swarmCommandsTable.m, ctx.mission), eq(swarmCommandsTable.kind, "wake")))
          .all();
        expect(wakes2).toHaveLength(3);

        // Drain claims the pending wake commands
        const drained = await ctx.host.call(swarmDrain, { mission: ctx.mission, epoch: 1, limit: 16 });
        const drainedWakes = drained.commands.filter((c) => c.kind === "wake");
        expect(drainedWakes.map((c) => c.member).sort()).toEqual(["coordinator", "review", "watcher"]);

        // Even if member state were back in waiting while a wake is still claimed, dedup blocks duplicate wake
        ctx.host.db.client
          .update(swarmMembersTable)
          .set({ state: "waiting" })
          .where(and(eq(swarmMembersTable.m, ctx.mission), eq(swarmMembersTable.name, "review")))
          .run();
        await aliceClient.call(swarmPost, {
          key: "submit-4",
          body: "@review Another ping while wake is in-flight",
        });
        const wakes3 = ctx.host.db.client
          .select()
          .from(swarmCommandsTable)
          .where(and(eq(swarmCommandsTable.m, ctx.mission), eq(swarmCommandsTable.kind, "wake")))
          .all();
        expect(wakes3).toHaveLength(3);

        // 3. Ordinary unmentioned post does NOT wake mentions_only member (alice)
        await ctx.host.call(swarmPost, {
          mission: ctx.mission,
          key: "ordinary-msg",
          body: "General status update without mentions",
        });
        expect(
          ctx.host.db.client
            .select()
            .from(swarmCommandsTable)
            .where(
              and(
                eq(swarmCommandsTable.m, ctx.mission),
                eq(swarmCommandsTable.kind, "wake"),
                eq(swarmCommandsTable.member, "alice"),
              ),
            )
            .all(),
        ).toHaveLength(0);

        // 4. Paused mission defers auto-wake until swarm.resume
        const curStatus = await ctx.host.call(swarmStatus, { mission: ctx.mission });
        const paused = await ctx.host.call(swarmPause, {
          mission: ctx.mission,
          key: "pause-wake-test",
          expectedRev: curStatus.rev,
          reason: "Hold dispatch",
        });
        await ctx.host.call(swarmPost, {
          mission: ctx.mission,
          key: "mention-while-paused",
          body: "@alice Work queued during pause",
        });
        expect(
          ctx.host.db.client
            .select()
            .from(swarmCommandsTable)
            .where(
              and(
                eq(swarmCommandsTable.m, ctx.mission),
                eq(swarmCommandsTable.kind, "wake"),
                eq(swarmCommandsTable.member, "alice"),
              ),
            )
            .all(),
        ).toHaveLength(0);

        const stBeforeResume = await ctx.host.call(swarmStatus, { mission: ctx.mission });
        await ctx.host.call(swarmResume, {
          mission: ctx.mission,
          key: "resume-wake-test",
          expectedRev: stBeforeResume.rev,
          reason: "Resume dispatch",
        });
        void paused;
        const aliceWakes = ctx.host.db.client
          .select()
          .from(swarmCommandsTable)
          .where(
            and(
              eq(swarmCommandsTable.m, ctx.mission),
              eq(swarmCommandsTable.kind, "wake"),
              eq(swarmCommandsTable.member, "alice"),
            ),
          )
          .all();
        expect(aliceWakes).toHaveLength(1);
        expect(aliceWakes[0]?.state).toBe("pending");

        // 5. Direct reply wakes a waiting parent author without an explicit @mention, while unbound members never wake
        await ctx.host.call(swarmAdd, {
          mission: ctx.mission,
          key: "add-unbound",
          name: "unbound",
          brief: "Not bound yet",
        });
        ctx.host.db.client
          .update(swarmMembersTable)
          .set({ state: "waiting" })
          .where(and(eq(swarmMembersTable.m, ctx.mission), eq(swarmMembersTable.name, "unbound")))
          .run();
        await ctx.host.call(swarmPost, {
          mission: ctx.mission,
          key: "mention-unbound",
          body: "@unbound Should not enqueue wake without a bound session",
        });
        expect(
          ctx.host.db.client
            .select()
            .from(swarmCommandsTable)
            .where(
              and(
                eq(swarmCommandsTable.m, ctx.mission),
                eq(swarmCommandsTable.kind, "wake"),
                eq(swarmCommandsTable.member, "unbound"),
              ),
            )
            .all(),
        ).toHaveLength(0);

        const question = await watcherClient.call(swarmPost, {
          key: "watcher-q",
          body: "Is the migration safe?",
        });
        // Mark watcher's prior wake acknowledged and put watcher back to waiting
        ctx.host.db.client
          .update(swarmCommandsTable)
          .set({ state: "acknowledged" })
          .where(
            and(
              eq(swarmCommandsTable.m, ctx.mission),
              eq(swarmCommandsTable.member, "watcher"),
              eq(swarmCommandsTable.kind, "wake"),
            ),
          )
          .run();
        ctx.host.db.client
          .update(swarmMembersTable)
          .set({ state: "waiting" })
          .where(and(eq(swarmMembersTable.m, ctx.mission), eq(swarmMembersTable.name, "watcher")))
          .run();
        await watcherClient.call(swarmWait, { since: question.seq, mentions_only: true });
        await aliceClient.call(swarmPost, {
          key: "reply-watcher",
          body: "Yes, verified.",
          replyTo: question.seq,
        });
        const watcherWakes = ctx.host.db.client
          .select()
          .from(swarmCommandsTable)
          .where(
            and(
              eq(swarmCommandsTable.m, ctx.mission),
              eq(swarmCommandsTable.kind, "wake"),
              eq(swarmCommandsTable.member, "watcher"),
              eq(swarmCommandsTable.state, "pending"),
            ),
          )
          .all();
        expect(watcherWakes).toHaveLength(1);
      } finally {
        await aliceClient.close();
        await watcherClient.close();
      }
    } finally {
      await ctx.host.close();
      await ctx.home.cleanup();
    }
  });
});


describe("Swarm board untrusted previews and post recipients", () => {
  test("escape control tags in previews while leaving body readable", async () => {
    const raw = [
      "Note <system-reminder>x</system-reminder>",
      "<system>s</system> <developer>d</developer> <instruction>i</instruction>",
      "<NIWA-evil attr=\"1\">x</niwa-evil>",
    ].join(" ");
    const preview = previewOfBody(raw);
    expect(preview).not.toMatch(/<\/?(?:system-reminder|system|developer|instruction|niwa-)/i);
    expect(preview).toContain("&lt;system-reminder&gt;");
    const niwaPreview = previewOfBody("<NIWA-evil attr=\"1\">x</niwa-evil>");
    expect(niwaPreview).toBe("&lt;NIWA-evil attr=\"1\"&gt;x&lt;/niwa-evil&gt;");
    expect(escapeUntrustedTags('<system title="a>b">x</system>')).toBe(
      '&lt;system title="a&gt;b"&gt;x&lt;/system&gt;',
    );
    expect(escapeUntrustedTags("< system-reminder>x</ system-reminder>")).toBe(
      "&lt; system-reminder&gt;x&lt;/ system-reminder&gt;",
    );
    expect(escapeUntrustedTags("<system-reminder")).toBe("&lt;system-reminder");
    expect(escapeUntrustedTags("before <developer attr='a>b'>x</developer> after")).toBe(
      "before &lt;developer attr='a&gt;b'&gt;x&lt;/developer&gt; after",
    );

    const ctx = await setupMission();
    try {
      await ctx.host.call(swarmPost, {
        mission: ctx.mission,
        key: "post-tags",
        body: raw,
      });
      const read = await ctx.host.call(swarmRead, { mission: ctx.mission, channel: "main" });
      const posts = "items" in read ? read.items : [];
      const post = posts.find((item) => item.preview.includes("Note"));
      expect(post).toBeDefined();
      expect(post!.preview).not.toMatch(/<\/?(?:system-reminder|system|developer|instruction|niwa-)/i);
      expect(post!.preview).toContain("&lt;system-reminder&gt;");
      expect(post!.body).toContain("<system-reminder>");
    } finally {
      await ctx.host.close();
      await ctx.home.cleanup();
    }
  });

  test("swarm.post returns optional recipient details capped at 16", async () => {
    const ctx = await setupMission();
    try {
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-alpha",
        name: "alpha",
        brief: "Alpha group",
        n: 10,
      });
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-beta",
        name: "beta",
        brief: "Beta group",
        n: 10,
      });
      const receipt = await ctx.host.call(swarmPost, {
        mission: ctx.mission,
        key: "post-all",
        kind: "contract",
        body: "@all Shared contract update",
      });
      expect(receipt.recipientCount).toBeGreaterThan(16);
      expect(receipt.recipients).toHaveLength(16);
      const names = receipt.recipients!.map((r) => r.name);
      expect(names).toEqual([...names].sort());
      for (const recipient of receipt.recipients!) {
        expect(Object.keys(recipient).sort()).toEqual(["lastActiveAgeMs", "name", "state"]);
        expect(recipient.lastActiveAgeMs).toBeGreaterThanOrEqual(0);
        expect(recipient.state.length).toBeGreaterThan(0);
      }
      const replay = await ctx.host.call(swarmPost, {
        mission: ctx.mission,
        key: "post-all",
        kind: "contract",
        body: "@all Shared contract update",
      });
      expect(replay.recipients).toEqual(receipt.recipients);
    } finally {
      await ctx.host.close();
      await ctx.home.cleanup();
    }
  });

  test("channel subscribe, unsubscribe, and re-subscribe at the same boardSeq succeed cleanly", async () => {
    const ctx = await setupMission();
    try {
      await ctx.host.call(swarmAdd, {
        mission: ctx.mission,
        key: "add-alice",
        name: "alice",
        brief: "Work on topic",
      });
      await ctx.host.call(swarmChannel, {
        mission: ctx.mission,
        op: "create",
        name: "topic",
      });

      const sub1 = await ctx.host.call(swarmChannel, {
        mission: ctx.mission,
        op: "subscribe",
        name: "topic",
        member: "alice",
      });
      expect(sub1.channel?.subscribers).toEqual(["alice"]);

      const unsub = await ctx.host.call(swarmChannel, {
        mission: ctx.mission,
        op: "unsubscribe",
        name: "topic",
        member: "alice",
      });
      expect(unsub.channel?.subscribers).toEqual([]);

      // Re-subscribe at the exact same boardSeq without PK collision
      const sub2 = await ctx.host.call(swarmChannel, {
        mission: ctx.mission,
        op: "subscribe",
        name: "topic",
        member: "alice",
      });
      expect(sub2.channel?.subscribers).toEqual(["alice"]);
    } finally {
      await ctx.host.close();
      await ctx.home.cleanup();
    }
  });

  test("safe internal-journal swarm actions declare world: niwa and destructive: false", () => {
    const registered = new Map<string, { effect: string; world?: string; destructive?: boolean }>();
    const fakeApi = {
      db: { migrate: () => undefined, open: false },
      action(act: { name: string; effect: string; world?: string; destructive?: boolean }) {
        registered.set(act.name, act);
      },
      declare: () => undefined,
      offer: () => undefined,
      service: () => undefined,
      summarize: () => undefined,
    };
    swarm({ registerBuiltinWorkflow: false, autoStartSupervisor: false }).setup(fakeApi as never);

    for (const name of [
      "swarm.title",
      "swarm.channel",
      "swarm.post",
      "swarm.plan.patch",
      "swarm.work.report",
      "swarm.decision",
      "swarm.reverse.answer",
      "swarm.capture",
      "swarm.bind",
      "swarm.bind-session",
      "swarm.drain",
      "swarm.ack",
      "swarm.checkpoint",
      "swarm.tick",
    ]) {
      expect(registered.get(name)).toMatchObject({
        effect: "record",
        world: "niwa",
        destructive: false,
      });
    }
    expect(registered.get("swarm.kill")).toMatchObject({ destructive: true });
    expect(registered.get("swarm.cancel")).toMatchObject({ destructive: true });
  });
});
