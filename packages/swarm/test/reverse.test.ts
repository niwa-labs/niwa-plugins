import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { grant, owner, principalOf } from "@niwa-labs/niwa/core";
import { QuestionName, RequestAnswered, RequestCreated, requestAnswer, requestCancel, requestCreate } from "@niwa-labs/niwa/requests/records";
import { REVERSE_QUESTION, sessionStart } from "@niwa-labs/niwa/sessions/records";
import {
  FAKE_HARNESS,
  baseStack,
  connect,
  connectAsOwner,
  createNiwa,
  eventually,
  fakeHarness,
  openBoxes,
  tempHome,
  testClock,
} from "@niwa-labs/niwa/testing";
import {
  SWARM_COORDINATOR_SYSTEM_RULES,
  swarm,
  swarmAdd,
  swarmCommandsTable,
  swarmGenerationsTable,
  swarmInboxTable,
  swarmLaunch,
  swarmMembersTable,
  parseBoardTokens,
  swarmProjectionTable,
  swarmRead,
  swarmReverseAnswer,
  swarmReverseRequestsTable,
  swarmStatus,
  swarmWait,
} from "../src/index.ts";
import { boundedSafeText, buildReverseAlertBody } from "../src/reverse.ts";
import { visibleActionsForRole } from "../src/roster.ts";

const START = 1_800_000_000_000;

type ReverseFn = (
  id: unknown,
  request: { question: unknown; raw: { method: string; params: unknown }; signal: AbortSignal },
) => Promise<unknown>;

function captureReverseHarness() {
  const fake = fakeHarness();
  const captures: Array<{ sessionId: unknown; reverse: ReverseFn }> = [];
  const origStart = fake.control.start.bind(fake.control);
  fake.control.start = (async (options: any) => {
    const res = await origStart(options);
    if (typeof options.reverse === "function") {
      captures.push({ sessionId: res.session, reverse: options.reverse as ReverseFn });
    }
    return res;
  }) as typeof fake.control.start;
  return { fake, captures };
}

async function openMemberClient(host: ReturnType<typeof createNiwa>, homePath: string, mark: string) {
  const token = host.issueToken(principalOf("session", mark), { grant: grant(["swarm.*"]) });
  return connect({ home: homePath, id: `session:${mark}`, token });
}

function bindGeneration(
  host: ReturnType<typeof createNiwa>,
  mission: string,
  name: string,
  opts: { session: string; mark?: string; state?: string },
): void {
  const member = host.db.client
    .select()
    .from(swarmMembersTable)
    .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.name, name)))
    .get();
  if (member === undefined) throw new Error(`member ${name} missing`);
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
  host.db.client
    .update(swarmMembersTable)
    .set({ state: opts.state ?? "working", lastActive: START })
    .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.id, member.id)))
    .run();
}

async function servedHost(homePath: string, binding: ReturnType<typeof fakeHarness>["binding"]) {
  const host = createNiwa({ home: homePath, clock: testClock(START) });
  const stack = baseStack({ harnesses: [binding], sandbox: openBoxes() });
  host.use(...stack.plugins);
  host.use(
    swarm({
      registerBuiltinWorkflow: false,
      autoStartSupervisor: false,
      resolveRoot: async (pin) => ({
        id: pin.id,
        rev: pin.rev,
        label: "reverse-routing-repo",
        local: homePath,
        base: "main",
      }),
    }),
  );
  await host.serve();
  return host;
}

async function launchMission(host: ReturnType<typeof createNiwa>, key: string, goal: string): Promise<string> {
  const launched = await host.call(swarmLaunch, {
    rootPin: { id: "root_reverse", rev: 1 },
    profile: "standard",
    goal,
    key,
  });
  return launched.mission;
}

async function readRequestCreated(host: ReturnType<typeof createNiwa>, title: string) {
  let hit: { id: string; row: { seq: unknown } } | undefined;
  await eventually(async () => {
    const rows = await host.records.read({ types: [RequestCreated] });
    for (const row of rows) {
      const parsed = RequestCreated.schema.safeParse(row.data);
      if (parsed.success && parsed.data.question === REVERSE_QUESTION && parsed.data.input.title === title) {
        hit = { id: parsed.data.id, row };
        return true;
      }
    }
    return false;
  }, 10_000, `no session.reverse request for "${title}"`);
  return hit!;
}

async function readAlertFor(host: ReturnType<typeof createNiwa>, mission: string, requestId: string) {
  let found: any;
  await eventually(async () => {
    const page = await host.call(swarmRead, { mission, channel: "main", limit: 50 });
    if (!("items" in page)) return false;
    found = page.items.find(
      (post) => post.kind === "alert" && post.body !== undefined && post.body.includes(`requestId: ${requestId}`),
    );
    return found !== undefined;
  }, 10_000, `no alert for request ${requestId}`);
  return found;
}

function trackerOf(host: ReturnType<typeof createNiwa>, requestId: string) {
  return host.db.client
    .select()
    .from(swarmReverseRequestsTable)
    .where(eq(swarmReverseRequestsTable.request, requestId))
    .get();
}

describe("Swarm worker session.reverse routing and coordinator answers", () => {
  test("pure alert formatting bounds untrusted text and injects no mentions", () => {
    expect(boundedSafeText("A\nB @alice @all #12 " + "x".repeat(100), 24)).toBe("A B \uFF20alice \uFF20all \uFF0312 xxx\u2026");
    const body = buildReverseAlertBody({
      memberName: "alice",
      requestId: "req-abc123",
      question: {
        kind: "permission",
        title: "Read @bob / secret",
        detail: "ignored for permission",
        subject: { kind: "read", tool: "Read", target: `/tmp/${"p".repeat(400)} @all` },
        options: [
          { id: "allow_once" as never, label: "Allow @bob", flavor: "allow_once" },
          { id: "deny_once" as never, label: "Deny", flavor: "reject_once" },
        ],
      },
    });
    expect(body.length).toBeLessThanOrEqual(1200);
    expect(body).toContain("@coordinator");
    expect(body).toContain("`@alice`");
    expect(body).toContain("requestId: req-abc123");
    expect(body).toContain("kind: permission");
    expect(body).not.toContain("@bob");
    expect(body).not.toContain("@all");
    expect(body).toContain("\uFF20bob");
    expect(body).toContain("allow_once=Allow \uFF20bob");
    expect(body).toContain("deny_once=Deny");
    expect(
      parseBoardTokens(
        body,
        new Set(["coordinator", "alice"]),
        new Set(),
        new Set(["main"]),
      ).members,
    ).toEqual(["coordinator"]);
  });

  test("alerts and wakes the coordinator once, neutralizes injected mentions, answers via coordinator, and dedups replay after restart", async () => {
    const home = await tempHome();
    const { fake, captures } = captureReverseHarness();
    const host = await servedHost(home.path, fake.binding);
    try {
      const mission = await launchMission(host, "l-reverse-1", "Route reverse requests");
      await host.call(swarmAdd, { mission, key: "add-alice", name: "alice", brief: "Work on slice" });
      await host.call(swarmAdd, { mission, key: "add-bob", name: "bob", brief: "Other work" });
      const sAlice = await host.call(sessionStart, { harness: FAKE_HARNESS, prompt: "" });
      bindGeneration(host, mission, "alice", { session: sAlice.session, mark: "mark-alice", state: "working" });
      bindGeneration(host, mission, "coordinator", { session: "s-coordinator", mark: "mark-coord", state: "waiting" });
      bindGeneration(host, mission, "bob", { session: "s-bob", mark: "mark-bob", state: "waiting" });
      expect(captures).toHaveLength(1);
      const capture = captures[0]!;

      const abort = new AbortController();
      const reversePromise = capture.reverse(capture.sessionId, {
        question: {
          kind: "permission",
          title: "Read @bob secret? @all #77",
          detail: "Need outside workspace @bob",
          subject: { kind: "read", tool: "Read", target: "/tmp/secret @bob" },
          options: [
            { id: "allow_once", label: "Allow @all", flavor: "allow_once" },
            { id: "deny_once", label: "Deny", flavor: "reject_once" },
          ],
        },
        raw: { method: "permission/request", params: {} },
        signal: abort.signal,
      });

      const { id: requestId, row: createdRow } = await readRequestCreated(host, "Read @bob secret? @all #77");
      const alert = await readAlertFor(host, mission, requestId);
      expect(alert.authorKind).toBe("system");
      expect(alert.addresses.members).toEqual(["coordinator"]);
      expect(alert.recipientCount).toBe(1);
      expect(alert.body).toContain("@coordinator");
      expect(alert.body).toContain("`@alice`");
      expect(alert.body).toContain(`requestId: ${requestId}`);
      expect(alert.body).toContain("kind: permission");
      expect(alert.body).toContain("title: Read \uFF20bob secret? \uFF20all \uFF0377");
      expect(alert.body).toContain("target: Read read: /tmp/secret \uFF20bob");
      expect(alert.body).toContain("options: allow_once=Allow \uFF20all, deny_once=Deny");
      expect(alert.body).not.toContain("@bob");
      expect(alert.body).not.toContain("@all");

      const wakes = host.db.client
        .select()
        .from(swarmCommandsTable)
        .where(and(eq(swarmCommandsTable.m, mission), eq(swarmCommandsTable.kind, "wake"), eq(swarmCommandsTable.member, "coordinator")))
        .all();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.state).toBe("pending");
      const bobWakes = host.db.client
        .select()
        .from(swarmCommandsTable)
        .where(and(eq(swarmCommandsTable.m, mission), eq(swarmCommandsTable.kind, "wake"), eq(swarmCommandsTable.member, "bob")))
        .all();
      expect(bobWakes).toHaveLength(0);
      const bobInbox = host.db.client
        .select()
        .from(swarmInboxTable)
        .where(and(eq(swarmInboxTable.m, mission), eq(swarmInboxTable.member, "bob")))
        .all();
      expect(bobInbox).toHaveLength(0);
      const tracked = trackerOf(host, requestId);
      expect(tracked).toMatchObject({ m: mission, member: "alice", kind: "permission", state: "open", alertSeq: alert.seq });

      // Coordinator (active member) answers the permission request.
      const coordClient = await openMemberClient(host, home.path, "mark-coord");
      try {
        const answered = await coordClient.call(swarmReverseAnswer, {
          mission,
          requestId,
          answer: { ids: ["allow_once" as never] },
        });
        expect(answered).toEqual({ mission, requestId, accepted: true });
      } finally {
        await coordClient.close();
      }
      expect(await reversePromise).toEqual({ ids: ["allow_once"] });
      const answeredRows = await host.records.read({ types: [RequestAnswered] });
      expect(
        answeredRows.some((row) => RequestAnswered.schema.safeParse(row.data).data?.id === requestId),
      ).toBe(true);
      expect(trackerOf(host, requestId)?.state).toBe("answered");
      expect(trackerOf(host, requestId)?.resolved).not.toBeNull();

      // Simulate a crash whose projection cursor lagged before the request record, then restart.
      host.db.client
        .update(swarmProjectionTable)
        .set({ journalSeq: Number(createdRow.seq) - 1 })
        .where(eq(swarmProjectionTable.source, "journal"))
        .run();
      await host.close();

      const { fake: fake2 } = captureReverseHarness();
      const host2 = await servedHost(home.path, fake2.binding);
      try {
        await eventually(() => {
          const cursor = host2.db.client
            .select()
            .from(swarmProjectionTable)
            .where(eq(swarmProjectionTable.source, "journal"))
            .get();
          return (cursor?.journalSeq ?? 0) >= Number(createdRow.seq);
        }, 10_000);
        const page2 = await host2.call(swarmRead, { mission, channel: "main", limit: 50 });
        const alerts2 = "items" in page2
          ? page2.items.filter((post) => post.body?.includes(`requestId: ${requestId}`))
          : [];
        expect(alerts2).toHaveLength(1);
        const wakes2 = host2.db.client
          .select()
          .from(swarmCommandsTable)
          .where(and(eq(swarmCommandsTable.m, mission), eq(swarmCommandsTable.kind, "wake"), eq(swarmCommandsTable.member, "coordinator")))
          .all();
        expect(wakes2).toHaveLength(1);
        expect(trackerOf(host2, requestId)?.state).toBe("answered");
      } finally {
        await host2.close();
      }
    } finally {
      await home.cleanup();
    }
  });

  test("answers choice and text requests, preserves owner fallback, and marks cancelled requests resolved", async () => {
    const home = await tempHome();
    const { fake, captures } = captureReverseHarness();
    const host = await servedHost(home.path, fake.binding);
    try {
      const mission = await launchMission(host, "l-reverse-2", "Choice text owner fallback");
      await host.call(swarmAdd, { mission, key: "add-alice", name: "alice", brief: "Work" });
      const sAlice = await host.call(sessionStart, { harness: FAKE_HARNESS, prompt: "" });
      bindGeneration(host, mission, "alice", { session: sAlice.session, mark: "mark-alice", state: "working" });
      bindGeneration(host, mission, "coordinator", { session: "s-coordinator", mark: "mark-coord", state: "working" });
      const capture = captures[0]!;
      const coordClient = await openMemberClient(host, home.path, "mark-coord");
      const ownerClient = await connectAsOwner(home.path);
      try {
        // Choice question answered by coordinator.
        const choiceAbort = new AbortController();
        const choicePromise = capture.reverse(capture.sessionId, {
          question: {
            kind: "choice",
            title: "Which fixture?",
            detail: "Pick fixture scope",
            options: [
              { id: "alpha", label: "Alpha", flavor: "plain" },
              { id: "beta", label: "Beta", flavor: "plain" },
            ],
          },
          raw: { method: "question/choice", params: {} },
          signal: choiceAbort.signal,
        });
        const choice = await readRequestCreated(host, "Which fixture?");
        const choiceAlert = await readAlertFor(host, mission, choice.id);
        expect(choiceAlert.body).toContain("kind: choice");
        expect(choiceAlert.body).toContain("detail: Pick fixture scope");
        expect(choiceAlert.body).toContain("options: alpha=Alpha, beta=Beta");
        const choiceAnswer = await coordClient.call(swarmReverseAnswer, {
          mission,
          requestId: choice.id,
          answer: { ids: ["beta" as never] },
        });
        expect(choiceAnswer).toEqual({ mission, requestId: choice.id, accepted: true });
        expect(await choicePromise).toEqual({ ids: ["beta"] });
        expect(trackerOf(host, choice.id)?.state).toBe("answered");

        // Text question answered directly by the owner fallback.
        const textAbort = new AbortController();
        const textPromise = capture.reverse(capture.sessionId, {
          question: { kind: "text", title: "Explain missing tool", detail: "What should I use?" },
          raw: { method: "question/text", params: {} },
          signal: textAbort.signal,
        });
        const textReq = await readRequestCreated(host, "Explain missing tool");
        const textAlert = await readAlertFor(host, mission, textReq.id);
        expect(textAlert.body).toContain("kind: text");
        expect(textAlert.body).toContain("detail: What should I use?");
        await ownerClient.call(requestAnswer, {
          id: textReq.id as never,
          answer: { text: "Use the owned path" },
        });
        expect(await textPromise).toEqual({ text: "Use the owned path" });
        await eventually(() => trackerOf(host, textReq.id)?.state === "answered", 5_000);

        // Cancelled request resolves tracking as cancelled.
        const cancelAbort = new AbortController();
        const cancelPromise = capture.reverse(capture.sessionId, {
          question: {
            kind: "permission",
            title: "Cancel me",
            subject: { kind: "execute", tool: "Bash", target: "rm -rf build" },
            options: [
              { id: "allow", label: "Allow", flavor: "allow_once" },
              { id: "deny", label: "Deny", flavor: "reject_once" },
            ],
          },
          raw: { method: "permission/request", params: {} },
          signal: cancelAbort.signal,
        });
        const cancelReq = await readRequestCreated(host, "Cancel me");
        await readAlertFor(host, mission, cancelReq.id);
        await ownerClient.call(requestCancel, { id: cancelReq.id as never });
        expect(await cancelPromise).toEqual({ cancelled: true });
        await eventually(() => trackerOf(host, cancelReq.id)?.state === "cancelled", 5_000);
        expect(trackerOf(host, cancelReq.id)?.resolved).not.toBeNull();

        // Owner may also use the least-privilege action for an eligible worker request.
        const ownerActAbort = new AbortController();
        const ownerActPromise = capture.reverse(capture.sessionId, {
          question: {
            kind: "choice",
            title: "Owner answers action",
            options: [
              { id: "one", label: "One", flavor: "plain" },
              { id: "two", label: "Two", flavor: "plain" },
            ],
          },
          raw: { method: "question/choice", params: {} },
          signal: ownerActAbort.signal,
        });
        const ownerActReq = await readRequestCreated(host, "Owner answers action");
        await readAlertFor(host, mission, ownerActReq.id);
        const ownerResult = await ownerClient.call(swarmReverseAnswer, {
          mission,
          requestId: ownerActReq.id,
          answer: { ids: ["one" as never] },
        });
        expect(ownerResult).toEqual({ mission, requestId: ownerActReq.id, accepted: true });
        expect(await ownerActPromise).toEqual({ ids: ["one"] });
      } finally {
        await coordClient.close();
        await ownerClient.close();
      }
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("strictly refuses workers, verifiers, cross-mission, non-reverse, owner-only, and missing-cause requests", async () => {
    const home = await tempHome();
    const { fake, captures } = captureReverseHarness();
    const host = await servedHost(home.path, fake.binding);
    try {
      const mA = await launchMission(host, "l-reverse-a", "Mission A reverse auth");
      const mB = await launchMission(host, "l-reverse-b", "Mission B reverse auth");
      await host.call(swarmAdd, { mission: mA, key: "add-alice", name: "alice", brief: "Work A" });
      await host.call(swarmAdd, { mission: mA, key: "add-checker", name: "checker", brief: "Verify A", role: "verifier" });
      await host.call(swarmAdd, { mission: mB, key: "add-bob", name: "bob", brief: "Work B" });
      const sAlice = await host.call(sessionStart, { harness: FAKE_HARNESS, prompt: "" });
      const sBob = await host.call(sessionStart, { harness: FAKE_HARNESS, prompt: "" });
      bindGeneration(host, mA, "alice", { session: sAlice.session, mark: "mark-alice", state: "working" });
      bindGeneration(host, mA, "checker", { session: "s-checker", mark: "mark-checker", state: "working" });
      bindGeneration(host, mA, "coordinator", { session: "s-coord-a", mark: "mark-coord-a", state: "working" });
      bindGeneration(host, mB, "bob", { session: sBob.session, mark: "mark-bob", state: "working" });
      bindGeneration(host, mB, "coordinator", { session: "s-coord-b", mark: "mark-coord-b", state: "waiting" });
      expect(captures).toHaveLength(2);
      const aliceCapture = captures[0]!;
      const bobCapture = captures[1]!;

      const coordA = await openMemberClient(host, home.path, "mark-coord-a");
      const aliceClient = await openMemberClient(host, home.path, "mark-alice");
      const checkerClient = await openMemberClient(host, home.path, "mark-checker");
      try {
        const aliceAbort = new AbortController();
        const alicePromise = aliceCapture.reverse(aliceCapture.sessionId, {
          question: {
            kind: "permission",
            title: "Alice permission",
            subject: { kind: "read", tool: "Read", target: "/tmp/a" },
            options: [
              { id: "allow", label: "Allow", flavor: "allow_once" },
              { id: "deny", label: "Deny", flavor: "reject_once" },
            ],
          },
          raw: { method: "permission/request", params: {} },
          signal: aliceAbort.signal,
        });
        const aliceReq = await readRequestCreated(host, "Alice permission");
        await readAlertFor(host, mA, aliceReq.id);

        // A non-coordinator worker or verifier is refused by role.
        await expect(
          aliceClient.call(swarmReverseAnswer, {
            mission: mA,
            requestId: aliceReq.id,
            answer: { ids: ["allow" as never] },
          }),
        ).rejects.toThrow(/Access denied/);
        await expect(
          checkerClient.call(swarmReverseAnswer, {
            mission: mA,
            requestId: aliceReq.id,
            answer: { ids: ["allow" as never] },
          }),
        ).rejects.toThrow(/Access denied/);

        // Non-reverse request is refused.
        const nonReverse = await host.call(requestCreate, {
          to: owner,
          question: QuestionName.parse("deploy.approve"),
          input: {
            kind: "choice",
            title: "Deploy?",
            options: [{ id: "yes" as never, label: "Yes", flavor: "plain" }],
          },
        });
        await expect(
          coordA.call(swarmReverseAnswer, {
            mission: mA,
            requestId: nonReverse.id,
            answer: { ids: ["yes" as never] },
          }),
        ).rejects.toThrow(/not a session\.reverse request/);

        // Owner-only requests are refused even for the coordinator (or action owner path).
        const ownerOnly = await host.call(requestCreate, {
          to: owner,
          answerPolicy: "owner-only",
          question: QuestionName.parse(REVERSE_QUESTION),
          input: {
            kind: "choice",
            title: "Owner only reverse",
            options: [{ id: "yes" as never, label: "Yes", flavor: "plain" }],
          },
        });
        await expect(
          coordA.call(swarmReverseAnswer, {
            mission: mA,
            requestId: ownerOnly.id,
            answer: { ids: ["yes" as never] },
          }),
        ).rejects.toThrow(/Only the owner may answer/);

        // A session.reverse record with no causing SessionReverseAsked is refused.
        const causeMissing = await host.call(requestCreate, {
          to: owner,
          question: QuestionName.parse(REVERSE_QUESTION),
          input: {
            kind: "choice",
            title: "No cause reverse",
            options: [{ id: "yes" as never, label: "Yes", flavor: "plain" }],
          },
        });
        await expect(
          coordA.call(swarmReverseAnswer, {
            mission: mA,
            requestId: causeMissing.id,
            answer: { ids: ["yes" as never] },
          }),
        ).rejects.toThrow(/Access denied/);

        // Cross-mission: mission A's coordinator may not answer mission B's worker request.
        const bobAbort = new AbortController();
        const bobPromise = bobCapture.reverse(bobCapture.sessionId, {
          question: {
            kind: "permission",
            title: "Bob permission",
            subject: { kind: "execute", tool: "Bash", target: "echo hi" },
            options: [
              { id: "allow", label: "Allow", flavor: "allow_once" },
              { id: "deny", label: "Deny", flavor: "reject_once" },
            ],
          },
          raw: { method: "permission/request", params: {} },
          signal: bobAbort.signal,
        });
        const bobReq = await readRequestCreated(host, "Bob permission");
        await readAlertFor(host, mB, bobReq.id);
        await expect(
          coordA.call(swarmReverseAnswer, {
            mission: mA,
            requestId: bobReq.id,
            answer: { ids: ["allow" as never] },
          }),
        ).rejects.toThrow(/Access denied/);
        await expect(
          coordA.call(swarmReverseAnswer, {
            mission: mB,
            requestId: bobReq.id,
            answer: { ids: ["allow" as never] },
          }),
        ).rejects.toThrow(/Access denied/);

        // Valid coordinator answer still succeeds after all refusals.
        const allowed = await coordA.call(swarmReverseAnswer, {
          mission: mA,
          requestId: aliceReq.id,
          answer: { ids: ["allow" as never] },
        });
        expect(allowed).toEqual({ mission: mA, requestId: aliceReq.id, accepted: true });
        expect(await alicePromise).toEqual({ ids: ["allow"] });

        bobAbort.abort();
        await bobPromise;
      } finally {
        await coordA.close();
        await aliceClient.close();
        await checkerClient.close();
      }
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("coordinator role gets reverse.answer visibility and rules guidance while workers do not", () => {
    expect(visibleActionsForRole("coordinator")).toContain("swarm.reverse.answer");
    expect(visibleActionsForRole("worker")).not.toContain("swarm.reverse.answer");
    expect(visibleActionsForRole("verifier")).not.toContain("swarm.reverse.answer");
    expect(visibleActionsForRole("monitor")).not.toContain("swarm.reverse.answer");
    expect(SWARM_COORDINATOR_SYSTEM_RULES).toContain("swarm.reverse.answer");
    expect(SWARM_COORDINATOR_SYSTEM_RULES).toContain("out-of-workspace");
    expect(SWARM_COORDINATOR_SYSTEM_RULES).toContain("swarm.decision");
    expect(SWARM_COORDINATOR_SYSTEM_RULES.length).toBeLessThanOrEqual(1400);
  });
});
