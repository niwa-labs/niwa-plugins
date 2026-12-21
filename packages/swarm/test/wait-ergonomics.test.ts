import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { grant, owner, principalOf, record } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import {
  QuestionName,
  requestAnswer,
  requestCreate,
} from "@niwa-labs/niwa/requests/records";
import {
  REVERSE_QUESTION,
  SessionEnded,
  SessionRefSchema,
  SessionTurnEnded,
  sessionEnd,
  sessionStart,
} from "@niwa-labs/niwa/sessions/records";
import { FAKE_HARNESS, baseStack, connect, connectAsOwner, createNiwa, fakeHarness, openBoxes, tempHome, testClock } from "@niwa-labs/niwa/testing";
import { z } from "zod";
import {
  MAX_WAIT_TIMEOUT_MS,
  MONITOR_TICK_MS,
  grantExternalAccess,
  revokeExternalAccess,
  swarm,
  swarmAdd,
  swarmChannel,
  swarmCursorsTable,
  swarmGenerationsTable,
  swarmLaunch,
  swarmMembersTable,
  swarmPost,
  swarmStatus,
  swarmTick,
  swarmWait,
} from "../src/index.ts";

const START = 1_800_000_000_000;

const WatchStuckTestRecord = record(
  "watch.stuck",
  z.object({
    subject: z.string().min(1),
    since: z.number().int().nonnegative(),
    last: z.number().int().nonnegative(),
    kind: z.enum(["silent", "looping", "shielded-cancel"]),
  }),
);

const WatchRecoveredTestRecord = record(
  "watch.recovered",
  z.object({
    subject: z.string().min(1),
    since: z.number().int().nonnegative(),
    kind: z.enum(["silent", "looping", "shielded-cancel"]),
  }),
);

function watchRecordStub() {
  return plugin("watch-stub", (api) => {
    api.declare(WatchStuckTestRecord, WatchRecoveredTestRecord);
  });
}

async function openExternalClient(host: ReturnType<typeof createNiwa>, homePath: string, id: string) {
  const token = host.issueToken(principalOf("client", id), { grant: grant(["swarm.*"]) });
  return connect({ home: homePath, id: `client:${id}`, token });
}

async function openMemberClient(host: ReturnType<typeof createNiwa>, homePath: string, mark: string) {
  const token = host.issueToken(principalOf("session", mark), { grant: grant(["swarm.*"]) });
  return connect({ home: homePath, id: `session:${mark}`, token });
}

function bindMemberGeneration(
  host: ReturnType<typeof createNiwa>,
  mission: string,
  memberName: string,
  opts: { session: string; mark?: string; state?: string },
): void {
  const member = host.db.client
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, memberName)))
    .get()!;
  host.db.client
    .update(swarmGenerationsTable)
    .set({
      session: opts.session,
      ...(opts.mark === undefined ? {} : { mark: opts.mark }),
      status: "bound",
      launched: START,
    })
    .where(and(eq(swarmGenerationsTable.m, mission), eq(swarmGenerationsTable.member, member.id)))
    .run();
  if (opts.state !== undefined) {
    host.db.client
      .update(swarmMembersTable)
      .set({ state: opts.state, lastActive: START })
      .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.id, member.id)))
      .run();
  }
}

describe("swarm.wait long CLI timeouts and mission attention/event wakeups", () => {
  test("accepts timeouts up to 1 hour (3_600_000ms), rejects >1h, and keeps member-wait guardrails", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "long-wait-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_lw", rev: 1 },
        profile: "standard",
        goal: "Long wait test",
        key: "l-long",
      });
      await host.call(swarmAdd, { mission, key: "add-w", name: "worker", brief: "Work" });
      bindMemberGeneration(host, mission, "worker", { session: "s-w1", mark: "mark-w1", state: "working" });

      // Timeout > 30s (up to 1h) is accepted and wakes cleanly on post or AbortSignal
      expect(MAX_WAIT_TIMEOUT_MS).toBe(3_600_000);
      const ac = new AbortController();
      const hourWait = host.call(
        swarmWait,
        { mission, since: 1, timeoutMs: MAX_WAIT_TIMEOUT_MS },
        { signal: ac.signal },
      );
      setTimeout(() => ac.abort(), 25);
      const aborted = await hourWait;
      expect(aborted).toMatchObject({ mission, state: "timeout", items: [], through: 1, head: 1, more: false });

      // Timeout > 1h is rejected
      await expect(
        host.call(swarmWait, { mission, since: 1, timeoutMs: MAX_WAIT_TIMEOUT_MS + 1 }),
      ).rejects.toThrow();

      // Bound member still cannot pass external-only wait flags
      const memberClient = await openMemberClient(host, home.path, "mark-w1");
      try {
        await expect(
          memberClient.call(swarmWait, { since: 1, ignoreAttention: true }),
        ).rejects.toThrow(/Bound Swarm members/);
        await expect(
          memberClient.call(swarmWait, { since: 1, includeEvents: false }),
        ).rejects.toThrow(/Bound Swarm members/);
      } finally {
        await memberClient.close();
      }
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("wakes immediately with state: 'attention' on member open requests (via request.create & SessionReverseAsked), preserves cursors, respects ignoreAttention and message-first priority, and isolates missions", async () => {
    const home = await tempHome();
    const fake = fakeHarness();
    let aliceSessionId: unknown;
    let aliceReverse:
      | ((id: unknown, req: { question: unknown; raw: { method: string; params: unknown }; signal: AbortSignal }) => Promise<unknown>)
      | undefined;
    const origStart = fake.control.start.bind(fake.control);
    fake.control.start = (async (options: any) => {
      const res = await origStart(options);
      if (aliceSessionId === undefined) {
        aliceSessionId = res.session;
        aliceReverse = options.reverse;
      }
      return res;
    }) as typeof fake.control.start;
    const stack = baseStack({ harnesses: [fake.binding], sandbox: openBoxes() });
    const host = createNiwa({ home: home.path, clock: testClock(START) });
    host.use(...stack.plugins);
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "req-wait-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const mA = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_req", rev: 1 },
          profile: "standard",
          goal: "Mission A requests",
          key: "l-req-a",
        })
      ).mission;
      const mB = (
        await host.call(swarmLaunch, {
          rootPin: { id: "root_req", rev: 1 },
          profile: "standard",
          goal: "Mission B requests",
          key: "l-req-b",
        })
      ).mission;

      await host.call(swarmAdd, { mission: mA, key: "add-a", name: "alice", brief: "Work A" });
      await host.call(swarmAdd, { mission: mB, key: "add-b", name: "bob", brief: "Work B" });

      // Start real sessions via baseStack so SessionStarted maps `s-...` <-> `fake-harness session-N`
      const sAlice = await host.call(sessionStart, { harness: FAKE_HARNESS, prompt: "" });
      const sBob = await host.call(sessionStart, { harness: FAKE_HARNESS, prompt: "" });
      bindMemberGeneration(host, mA, "alice", { session: sAlice.session, state: "working" });
      bindMemberGeneration(host, mB, "bob", { session: sBob.session, state: "working" });

      const cursorsBefore = host.db.client.select().from(swarmCursorsTable).all();

      // Start blocking waiters on both mA and mB (long 120s timeout!)
      const waitA = host.call(swarmWait, { mission: mA, since: 1, timeoutMs: 120_000 });
      const waitB = host.call(swarmWait, { mission: mB, since: 1, timeoutMs: 150 });

      // Open a request from alice's session via `request.create` (`from: { kind: "session", ... }`)
      const [harness, native] = sAlice.ref.split(" ");
      const created = await host.call(requestCreate, {
        to: owner,
        from: { kind: "session", harness: harness!, id: native! },
        question: QuestionName.parse("deploy.approve"),
        input: {
          kind: "confirm",
          title: "Approve production deploy?",
          options: [
            { id: "yes" as never, label: "Approve", flavor: "allow_once" },
            { id: "no" as never, label: "Reject", flavor: "reject_once" },
          ],
        },
      });

      // mA wakes immediately with state: "attention" and rich openRequests + events
      const resA = await waitA;
      expect(resA).toMatchObject({
        mission: mA,
        state: "attention",
        items: [],
        through: 1,
        head: 1,
        more: false,
      });
      if ("openRequests" in resA) {
        expect(resA.openRequests).toEqual([
          {
            id: created.id,
            member: "alice",
            session: sAlice.session,
            question: "deploy.approve",
            title: "Approve production deploy?",
            kind: "confirm",
            to: owner,
          },
        ]);
        expect(resA.events?.[0]).toMatchObject({
          kind: "request-opened",
          member: "alice",
          session: sAlice.session,
        });
      }

      // Zero DB cursor mutations!
      expect(host.db.client.select().from(swarmCursorsTable).all()).toEqual(cursorsBefore);

      // Sibling mission mB did NOT wake for mA's request!
      const resB = await waitB;
      expect(resB).toMatchObject({ mission: mB, state: "timeout", items: [] });

      // While request is still open, zero-poll swarm.wait returns "attention" immediately
      const immediateAttn = await host.call(swarmWait, { mission: mA, since: 1, timeoutMs: 0 });
      expect(immediateAttn).toMatchObject({ mission: mA, state: "attention", through: 1, head: 1 });

      // ignoreAttention: true bypasses open request and times out cleanly
      const ignored = await host.call(swarmWait, {
        mission: mA,
        since: 1,
        timeoutMs: 0,
        ignoreAttention: true,
      });
      expect(ignored).toMatchObject({ mission: mA, state: "timeout", items: [] });

      // Buffered board post takes priority ("messages") AND still attaches openRequests!
      await host.call(swarmPost, { mission: mA, key: "p-msg", body: "@coordinator Update while awaiting approval" });
      const msgWithReq = await host.call(swarmWait, { mission: mA, since: 1, timeoutMs: 0 });
      expect(msgWithReq).toMatchObject({ mission: mA, state: "messages", through: 2, head: 2 });
      if ("openRequests" in msgWithReq) {
        expect(msgWithReq.openRequests?.map((r) => r.id)).toEqual([created.id]);
      }

      // Answering the request clears attention so swarm.wait no longer returns "attention"
      const ownerClient = await connectAsOwner(home.path);
      try {
        await ownerClient.call(requestAnswer, { id: created.id, answer: { ids: ["yes" as never] } });
      } finally {
        await ownerClient.close();
      }
      const cleared = await host.call(swarmWait, { mission: mA, since: 2, timeoutMs: 0 });
      expect(cleared).toMatchObject({ mission: mA, state: "timeout", items: [], through: 2, head: 2 });

      // Test real end-to-end SessionReverseAsked -> RequestCreated journal cause correlation!
      expect(aliceReverse).toBeDefined();
      const waitRev = host.call(swarmWait, { mission: mA, since: 2, timeoutMs: 120_000 });
      await new Promise((r) => setTimeout(r, 15));
      const revAbort = new AbortController();
      const permQuestion = {
        kind: "permission" as const,
        title: "Run rm -rf build?",
        subject: { kind: "execute", tool: "bash", target: "rm -rf build" },
        options: [
          { id: "allow" as never, label: "Allow", flavor: "allow_once" as const },
          { id: "deny" as never, label: "Deny", flavor: "reject_once" as const },
        ],
      };
      const reversePromise = aliceReverse!(aliceSessionId, {
        question: permQuestion,
        raw: { method: "permission/request", params: {} },
        signal: revAbort.signal,
      });

      const wokeRev = await waitRev;
      // The reverse request also posts a coordinator alert at seq 3, so buffered messages win.
      expect(wokeRev).toMatchObject({ mission: mA, state: "messages", through: 3, head: 3 });
      const alertPost = "items" in wokeRev ? wokeRev.items[0] : undefined;
      expect(alertPost).toMatchObject({ seq: 3, kind: "alert", authorKind: "system" });
      expect(alertPost?.addresses.members).toEqual(["coordinator"]);
      expect(alertPost?.body).toContain("@coordinator");
      expect(alertPost?.body).toContain("`@alice`");
      let revReqId: string | undefined;
      if ("openRequests" in wokeRev) {
        const hit = wokeRev.openRequests?.find(
          (r) => r.question === REVERSE_QUESTION && r.member === "alice" && r.session === sAlice.session,
        );
        expect(hit).toBeDefined();
        expect(hit?.title).toBe("Run rm -rf build?");
        revReqId = hit?.id;
      }
      expect(revReqId).toBeDefined();
      if (revReqId === undefined) throw new Error("reverse request id missing");
      expect(alertPost?.body).toContain(`requestId: ${revReqId}`);

      // While the request remains open, polling past the alert yields attention again.
      const stillAttention = await host.call(swarmWait, { mission: mA, since: 3, timeoutMs: 0 });
      expect(stillAttention).toMatchObject({ mission: mA, state: "attention", through: 3, head: 3 });
      if ("openRequests" in stillAttention) {
        expect(stillAttention.openRequests?.map((r) => r.id)).toEqual([revReqId]);
      }
      revAbort.abort();
      await reversePromise;
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("wakes on unexpected member SessionEnded, failed turns, watch.stuck, and monitor stall incidents, and enforces ACL revocation on wake", async () => {
    const home = await tempHome();
    const clock = testClock(START);
    const stack = baseStack({ sandbox: openBoxes() });
    const host = createNiwa({ home: home.path, clock });
    host.use(...stack.plugins);
    host.use(watchRecordStub());
    host.use(
      swarm({
        registerBuiltinWorkflow: false,
        autoStartSupervisor: false,
        resolveRoot: async (pin) => ({
          id: pin.id,
          rev: pin.rev,
          label: "event-wait-repo",
          local: home.path,
          base: "main",
        }),
      }),
    );
    await host.serve();
    try {
      const { mission } = await host.call(swarmLaunch, {
        rootPin: { id: "root_ev", rev: 1 },
        profile: "standard",
        goal: "Event & stall wakeups",
        key: "l-ev",
      });
      await host.call(swarmAdd, { mission, key: "add-a", name: "alice", brief: "Work A" });
      await host.call(swarmAdd, { mission, key: "add-b", name: "bob", brief: "Work B" });

      const sAlice = await host.call(sessionStart, { harness: FAKE_HARNESS, prompt: "" });
      const sBob = await host.call(sessionStart, { harness: FAKE_HARNESS, prompt: "" });
      bindMemberGeneration(host, mission, "alice", { session: sAlice.session, state: "working" });
      bindMemberGeneration(host, mission, "bob", { session: sBob.session, state: "working" });

      // 1. watch.stuck wakes waiter immediately with state: "attention" + worker-stalled event
      const waitStuck = host.call(swarmWait, { mission, since: 2, timeoutMs: 60_000 });
      await host.emit(WatchStuckTestRecord, {
        subject: `session:${sAlice.ref}`,
        since: START,
        last: START - 5_000,
        kind: "silent",
      });
      const wokeStuck = await waitStuck;
      expect(wokeStuck).toMatchObject({ mission, state: "attention", items: [], through: 2, head: 2 });
      if ("events" in wokeStuck) {
        expect(wokeStuck.events?.some((e) => e.kind === "worker-stalled" && e.member === "alice")).toBe(true);
      }

      // Recover alice so watch.stuck clears
      await host.emit(WatchRecoveredTestRecord, {
        subject: `session:${sAlice.ref}`,
        since: START,
        kind: "silent",
      });
      const afterRecover = await host.call(swarmWait, { mission, since: 2, timeoutMs: 0 });
      expect(afterRecover).toMatchObject({ mission, state: "timeout", items: [] });

      // 2. Failed turn wakes with state: "event" (kind: "session-ended")
      const waitFail = host.call(swarmWait, { mission, since: 2, timeoutMs: 60_000 });
      await new Promise((r) => setTimeout(r, 15));
      await host.emit(SessionTurnEnded, {
        session: SessionRefSchema.parse(sAlice.ref),
        turn: 1,
        how: "failed",
        diagnostic: "provider crashed",
      });
      const wokeFail = await waitFail;
      // Failed worker turns now block the member, open a worker-turn-failure incident (attention),
      // and post a cited forensics alert on the board.
      expect(wokeFail).toMatchObject({ mission, state: "attention", items: [], through: 2, head: 2 });
      if ("events" in wokeFail) {
        expect(
          wokeFail.events?.some((e) => e.kind === "worker-stalled" || e.kind === "session-ended"),
        ).toBe(true);
      }

      // Wait for the async worker-failure forensics alert to land so step 3 observes SessionEnded cleanly.
      const afterFail = await host.call(swarmWait, { mission, since: 2, timeoutMs: 5_000 });
      const headAfterFail = "head" in afterFail ? afterFail.head : 2;
      expect(headAfterFail).toBe(3);

      // 3. Unexpected SessionEnded wakes waiter with state: "event" AND projector marks member stopped
      //    (ignoreAttention skips the unresolved worker-turn-failure incident opened in step 2).
      const waitEnded = host.call(swarmWait, {
        mission,
        since: headAfterFail,
        timeoutMs: 60_000,
        ignoreAttention: true,
      });
      const waitNoEvents = host.call(swarmWait, {
        mission,
        since: headAfterFail,
        timeoutMs: 120,
        includeEvents: false,
        ignoreAttention: true,
      });
      await new Promise((r) => setTimeout(r, 15));
      await host.call(sessionEnd, { session: sAlice.session, reason: "unexpected process exit" });

      const wokeEnded = await waitEnded;
      expect(wokeEnded).toMatchObject({
        mission,
        state: "event",
        items: [],
        through: headAfterFail,
        head: headAfterFail,
      });
      if ("events" in wokeEnded) {
        expect(wokeEnded.events?.[0]).toMatchObject({
          kind: "session-ended",
          member: "alice",
          session: sAlice.session,
        });
      }
      // includeEvents: false ignored SessionEnded and timed out cleanly
      const ignoredEv = await waitNoEvents;
      expect(ignoredEv).toMatchObject({ mission, state: "timeout", items: [] });

      // Projector marked alice stopped
      const st = await host.call(swarmStatus, { mission });
      expect(st.roster.items.find((m) => m.name === "alice")?.state).toBe("stopped");

      // 4. ACL revocation during active wait fails closed on wake!
      grantExternalAccess(host.db, { principal: "client:ext-wait", mission, role: "reader" });
      const extClient = await openExternalClient(host, home.path, "ext-wait");
      try {
        const extWaiting = extClient.call(swarmWait, {
          mission,
          since: headAfterFail,
          timeoutMs: 60_000,
          ignoreAttention: true,
        });
        await new Promise((r) => setTimeout(r, 20));
        revokeExternalAccess(host.db, { principal: "client:ext-wait", mission });
        await host.emit(SessionEnded, {
          session: SessionRefSchema.parse(sBob.ref),
          reason: "trigger wake after revoke",
        });
        await expect(extWaiting).rejects.toThrow(/Access denied/);
      } finally {
        await extClient.close();
      }

      // 5. Monitor incident opens stall attention even when waiting on another channel
      await host.call(swarmChannel, { mission, op: "create", name: "dev" });
      host.db.client
        .update(swarmMembersTable)
        .set({ state: "waiting", lastActive: START })
        .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, "coordinator")))
        .run();
      await host.call(swarmPost, { mission, key: "p-coord", body: "@coordinator Please triage" });

      const waitOnDev = host.call(swarmWait, {
        mission,
        channel: "dev",
        since: headAfterFail + 1,
        timeoutMs: 60_000,
      });
      await clock.advance(MONITOR_TICK_MS + 1000);
      await host.call(swarmTick, { mission, epoch: 1, due: clock.now() });

      const wokeIncident = await waitOnDev;
      expect(wokeIncident).toMatchObject({ mission, state: "attention", items: [] });
      if ("events" in wokeIncident) {
        expect(wokeIncident.events?.some((e) => e.kind === "worker-stalled")).toBe(true);
      }
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
