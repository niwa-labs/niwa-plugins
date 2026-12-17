import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { connect, createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import { grant, principalOf } from "@niwa-labs/niwa/core";
import {
  parseBoardTokens,
  swarm,
  swarmAdd,
  swarmChannel,
  swarmGenerationsTable,
  swarmLaunch,
  swarmMembersTable,
  swarmPost,
  swarmRead,
  swarmWait,
} from "../src/index.ts";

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
});
