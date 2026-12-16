// Delegate on a real host: a request put to the agent is answered from the owner's decisions,
// decided within bounds, judged, or forwarded to the owner, and what was forwarded never outlives
// the request it was forwarded for.

import { afterEach, expect, test } from "bun:test";

import { action, grant, principalOf, record, stableJson } from "@niwa-labs/niwa/core";
import type { Address, Caller, Question, StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { RequestCreated, RequestId, holdAnswerCheck, requestAnswer, requestAsk, requestCancel, requestGet, requestResolve } from "@niwa-labs/niwa/requests/records";
import { baseStack, connect, connectAsOwner, createNiwa, eventually, requests, tempHome, testClock } from "@niwa-labs/niwa/testing";
import type { NiwaApi, TestClock } from "@niwa-labs/niwa/testing";
import { z } from "zod";

import { delegate } from "../src/index.ts";
import { contextSource, delegateDecide, delegateDecisionList, delegateRecall, delegateRevoke } from "../src/records.ts";
import type { ContextRequest } from "../src/records.ts";

const START = 1_700_000_000_000;
const RIN: Address = { kind: "agent", id: "rin" };
// The requests module of the base stack binds a session to a client address of its own, not to an
// agent, so in these tests the owner gives the answer in the judge's place.
const JUDGE: Address = { kind: "agent", id: "judge" };
const LEAD: Address = { kind: "agent", id: "lead" };
const JUDGE_WAIT = 30 * 60_000;

/** The owner is the owner; a session speaks as the agent of its name. */
function bind(caller: Caller): Address | undefined {
  if (caller.kind !== "client") return undefined;
  if (caller.principal?.kind === "owner") return { kind: "owner" };
  if (caller.principal?.kind === "session") return { kind: "agent", id: String(caller.principal.id) };
  return { kind: "client", id: caller.id };
}

/** A question in an area, with a choice of two options. */
function choice(title: string, area?: string): Question {
  return {
    kind: "choice",
    title,
    ...(area === undefined ? {} : { area }),
    options: [
      { id: "tabs", label: "Tabs", flavor: "plain" },
      { id: "spaces", label: "Spaces", flavor: "plain" },
    ],
    allowOther: false,
  } as Question;
}

const memoryContext = contextSource("memory.context");
const contextAsked: ContextRequest[] = [];
/** A memory as delegate sees it: it answers a request for context with one conclusion and keeps two back. */
const memory = plugin("memory", (api) => {
  api.action(
    action(memoryContext, {
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input) => {
        contextAsked.push(input);
        const at = input.at ?? 0;
        return {
          at,
          items: [{ text: "The owner indents Go with tabs.", project: "/work/go", source: { owner: { kind: "agent" as const, id: input.memory }, note: "note-5e1f0a2b", seq: at } }],
          withheld: [{ note: "note-00000001" }, { note: "note-00000002" }],
        };
      },
    }),
  );
});

interface World {
  readonly host: ReturnType<typeof createNiwa>;
  readonly home: string;
  readonly clock: TestClock;
  readonly owner: NiwaApi;
  /** A session that speaks as an agent, held to a grant. */
  readonly session: (name: string, rules: readonly string[]) => Promise<NiwaApi>;
  readonly records: (type: string) => Promise<StoredRecord[]>;
  /** The lead asks rin a question, as a request of its own. */
  readonly ask: (question: Question, deadline?: number) => Promise<string>;
  /** The requests addressed to someone, as they were created. */
  readonly to: (address: Address) => Promise<Array<{ id: string; question: string; input: Question; from?: Address }>>;
  readonly status: (id: string) => Promise<string>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function wrapPlugin(target: Plugin, wrappers: Record<string, (input: any) => Promise<void> | void>): Plugin {
  return plugin(target.name, (api) => {
    target.setup({
      ...api,
      action(declared) {
        const wrap = wrappers[declared.name];
        if (wrap === undefined) return api.action(declared);
        api.action({
          ...declared,
          run: async (input, ctx) => {
            await wrap(input);
            return declared.run(input, ctx);
          },
        });
      },
    });
  });
}

async function world(opts: { judges?: Record<string, Address>; extra?: readonly Plugin[]; wrapRequests?: Record<string, (input: any) => Promise<void> | void> } = {}): Promise<World> {
  const home = await tempHome();
  const clock = testClock(START);
  const host = createNiwa({ home: home.path, clock });
  cleanups.push(() => home.cleanup());
  cleanups.push(() => host.close());
  const stack = baseStack().plugins.map((entry) => (entry.name === "requests" && opts.wrapRequests !== undefined ? wrapPlugin(entry, opts.wrapRequests) : entry));
  host.use(
    ...stack,
    ...(opts.extra ?? []),
    memory,
    delegate({ agent: "rin", messages: { bind }, judgeWaitMs: JUDGE_WAIT, ...(opts.judges === undefined ? {} : { judges: opts.judges, context: ["memory.context"] }) }),
  );
  await host.serve();
  const owner = await connectAsOwner(home.path);
  cleanups.push(() => owner.close());
  const records = async (type: string) => (await host.records.read()).filter((row) => row.type === type);
  const session = async (name: string, rules: readonly string[]) => {
    const token = host.issueToken(principalOf("session", name), { grant: grant([...rules]) });
    const client = await connect({ home: home.path, id: `session:${name}`, token });
    cleanups.push(() => client.close());
    return client;
  };
  const ask = async (question: Question, deadline?: number) => {
    const asked = await host.call(requestAsk, {
      to: RIN,
      question: "style.indent" as never,
      input: question,
      from: LEAD,
      ...(deadline === undefined ? {} : { deadline }),
    } as never);
    return (asked as { id: string }).id;
  };
  const to = async (address: Address) =>
    (await records("request.created"))
      .map((row) => row.data as { id: string; to: Address; question: string; input: Question; from?: Address })
      .filter((one) => stableJson(one.to) === stableJson(address));
  const status = async (id: string) => (await host.call(requestGet, { id: id as never })).status;
  return { host, home: home.path, clock, owner, session, records, ask, to, status };
}

/** The answer of a request, once it has one. */
async function answerOf(w: World, id: string): Promise<unknown> {
  return (await w.host.call(requestGet, { id: id as never })).answer;
}

test("a request the owner has not decided is forwarded to him, and his answer is recalled the next time", async () => {
  const w = await world();
  const first = await w.ask(choice("Tabs or spaces in Go?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  const [forward] = await w.to({ kind: "owner" });
  expect(forward?.from).toEqual(RIN);
  expect(forward?.input.title).toBe("Tabs or spaces in Go?");

  await w.owner.call(requestAnswer, { id: forward?.id as never, answer: { ids: ["tabs"] } });
  await eventually(async () => (await w.status(first)) === "answered");
  expect(await answerOf(w, first)).toEqual({ ids: ["tabs"] });
  await eventually(async () => (await w.records("delegate.decided")).length === 1);
  expect((await w.records("delegate.decided"))[0]?.data).toMatchObject({ area: "style", kind: "owner", answer: { ids: ["tabs"] } });

  const second = await w.ask(choice("Tabs or spaces in Go?", "style"));
  await eventually(async () => (await w.status(second)) === "answered");
  expect(await answerOf(w, second)).toEqual({ ids: ["tabs"] });
  const answered = (await w.records("request.answered")).map((row) => row.data as { id: string; how?: string; area?: string; source?: string });
  expect(answered.find((one) => one.id === second)).toMatchObject({ how: "recalled", area: "style" });
  expect(await w.to({ kind: "owner" })).toHaveLength(1);
});

for (const route of ["forward", "judge"] as const) {
  test(`an authenticated ${route} answer reaches the original request and keeps its scope on restart`, async () => {
    const home = await tempHome();
    cleanups.push(() => home.cleanup());
    const pick = record("surface.picked", z.object({ id: RequestId }));
    const address: Address = route === "judge" ? JUDGE : { kind: "owner" };
    const surface = plugin("surface", api => {
      api.declare(pick);
      api.on(pick, async ({ id }, ctx) => { await ctx.call(requestAnswer, { id, answer: { ids: ["tabs"] } }); });
    });
    const addressing = (caller: Caller) => caller.kind === "handler" && caller.handler.startsWith("surface/") ? address : bind(caller);
    const start = async () => {
      const host = createNiwa({ home: home.path });
      host.use(requests({ bind: addressing }), surface, delegate({
        agent: "rin", messages: { bind: addressing }, judges: route === "forward" ? {} : { style: JUDGE }, context: [],
      }));
      await host.serve();
      return host;
    };
    let host = await start();
    cleanups.push(() => host.close());
    const input = choice("Tabs or spaces?", "style");
    const ask = () => host.call(requestAsk, { to: RIN, question: "style.indent" as never, input, from: LEAD });
    const original = await ask();
    const copies = async () => (await host.records.read()).filter(row =>
      row.type === RequestCreated.name && stableJson(RequestCreated.schema.parse(row.data).from ?? null) === stableJson(RIN));
    await eventually(async () => (await copies()).length === 1);
    const copy = RequestCreated.schema.parse((await copies())[0]!.data);
    expect(copy.answerPolicy).toBe(route === "forward" ? "owner-only" : undefined);
    await host.emit(pick, { id: copy.id });
    await eventually(async () => (await host.records.read()).some(row => row.type === "delegate.decided"));
    expect(await host.call(requestGet, { id: original.id })).toMatchObject({ status: "answered", answer: { ids: ["tabs"] } });
    await host.close();
    host = await start();
    const second = await ask();
    if (route === "judge") {
      await eventually(async () => (await copies()).length === 2);
      expect((await host.call(requestGet, { id: second.id })).status).toBe("open");
    } else {
      await eventually(async () => (await host.call(requestGet, { id: second.id })).status === "answered");
      expect(await host.call(requestGet, { id: second.id })).toMatchObject({ answer: { ids: ["tabs"] } });
      expect(await copies()).toHaveLength(1);
    }
    const decisions = (await host.records.read()).filter(row => row.type === "delegate.decided");
    expect(decisions.map(row => row.data)).toMatchObject([{ kind: route === "judge" ? "judge" : "owner", by: address }]);
  });
}

test("a decision holds in its own area, and a question without an area is never recalled", async () => {
  const w = await world();
  const first = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  await w.owner.call(requestAnswer, { id: (await w.to({ kind: "owner" }))[0]?.id as never, answer: { ids: ["tabs"] } });
  await eventually(async () => (await w.status(first)) === "answered");

  await w.ask(choice("Tabs or spaces?", "docs"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 2);
  await w.ask(choice("Tabs or spaces?"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 3);
  const recall = await w.host.call(delegateRecall, { question: "style.indent" as never, input: choice("Tabs or spaces?") });
  expect(recall).toEqual({ found: false });
});

test("a revoked decision is no longer recalled, but a recall as of before the revocation still finds it", async () => {
  const w = await world();
  const first = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  await w.owner.call(requestAnswer, { id: (await w.to({ kind: "owner" }))[0]?.id as never, answer: { ids: ["spaces"] } });
  await eventually(async () => (await w.records("delegate.decided")).length === 1);
  const decision = ((await w.records("delegate.decided"))[0]?.data as { id: string }).id;
  const before = (await w.host.records.read()).at(-1)?.seq ?? 0;

  const rin = await w.session("rin", ["delegate.*"]);
  await expect(rin.call(delegateRevoke, { decision: decision as never })).rejects.toThrow(/owner/);
  await w.owner.call(delegateRevoke, { decision: decision as never, reason: "changed my mind" });

  const input = choice("Tabs or spaces?", "style");
  expect(await w.host.call(delegateRecall, { question: "style.indent" as never, input })).toEqual({ found: false });
  expect(await w.host.call(delegateRecall, { question: "style.indent" as never, input, asOf: before })).toMatchObject({ found: true, decision, answer: { ids: ["spaces"] } });
  expect(await answerOf(w, first)).toEqual({ ids: ["spaces"] });

  await w.ask(input);
  await eventually(async () => (await w.to({ kind: "owner" })).length === 2);
  const listedDefault = await w.owner.call(delegateDecisionList, {});
  expect(listedDefault.items).toEqual([]);
  const listed = await w.owner.call(delegateDecisionList, { includeRevoked: true });
  expect(listed.items).toEqual([expect.objectContaining({ id: decision, area: "style", kind: "owner", revoked: true })]);
  const detail = await w.owner.call(delegateDecisionList, { id: decision as never });
  expect(detail.items).toEqual([
    expect.objectContaining({
      id: decision,
      area: "style",
      kind: "owner",
      revoked: true,
      revokedReason: "changed my mind",
      answer: { ids: ["spaces"] },
    }),
  ]);
});

test("requests waiting for the owner wait side by side", async () => {
  const w = await world();
  const indent = await w.ask(choice("Tabs or spaces?", "style"));
  const width = await w.ask(choice("80 or 100 columns?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 2);
  const forwards = await w.to({ kind: "owner" });
  const widthForward = forwards.find((one) => one.input.title.startsWith("80"));
  await w.owner.call(requestAnswer, { id: widthForward?.id as never, answer: { ids: ["spaces"] } });
  await eventually(async () => (await w.status(width)) === "answered");
  expect(await w.status(indent)).toBe("open");
});

test("the owner cancelling a forward cancels the request it was forwarded for", async () => {
  const w = await world();
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  await w.owner.call(requestCancel, { id: (await w.to({ kind: "owner" }))[0]?.id as never, reason: "not now" });
  await eventually(async () => (await w.status(asked)) === "cancelled");
});

test("a forward is withdrawn when its request is cancelled by the asker", async () => {
  const w = await world();
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  await w.host.call(requestCancel, { id: asked as never, by: LEAD });
  const forward = (await w.to({ kind: "owner" }))[0]?.id ?? "";
  await eventually(async () => (await w.status(forward)) === "cancelled");
});

test("a forward is withdrawn when its request expires", async () => {
  const w = await world();
  const asked = await w.ask(choice("Tabs or spaces?", "style"), START + 60_000);
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  await w.clock.advance(60_000);
  await eventually(async () => (await w.status(asked)) === "expired");
  const forward = (await w.to({ kind: "owner" }))[0]?.id ?? "";
  await eventually(async () => (await w.status(forward)) === "cancelled");
});

test("a forward asked after its request was over is withdrawn at once", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asking = false;
  const w = await world({
    wrapRequests: {
      [requestAsk.name]: async (input: { to: Address }) => {
        if (input.to.kind === "owner") {
          asking = true;
          await held;
        }
      },
    },
  });
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(() => asking);
  await w.host.call(requestCancel, { id: asked as never, by: LEAD });
  release();
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  const forward = (await w.to({ kind: "owner" }))[0]?.id ?? "";
  await eventually(async () => (await w.status(forward)) === "cancelled");
});

test("the agent decides within its bounds: the request is answered and the forward withdrawn", async () => {
  const w = await world();
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  const rin = await w.session("rin", ["delegate.decide@style"]);

  const decided = await rin.call(delegateDecide, { request: asked as never, area: "style", answer: { ids: ["spaces"] } });
  await eventually(async () => (await w.status(asked)) === "answered");
  expect(await answerOf(w, asked)).toEqual({ ids: ["spaces"] });
  expect((await w.records("delegate.decided")).map((row) => row.data)).toEqual([
    expect.objectContaining({ id: decided.decision, kind: "agent", area: "style", by: RIN, request: asked }),
  ]);
  const forward = (await w.to({ kind: "owner" }))[0]?.id ?? "";
  await eventually(async () => (await w.status(forward)) === "cancelled");

  // An agent's decision answers its request; it is not the owner's, so it is not recalled.
  expect(await w.host.call(delegateRecall, { question: "style.indent" as never, input: choice("Tabs or spaces?", "style") })).toEqual({ found: false });
});

test("a decision outside the request's own area is refused, whatever the grant allows", async () => {
  const w = await world();
  const asked = await w.ask(choice("Pay the invoice?", "money"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  const rin = await w.session("rin", ["delegate.decide@style"]);
  await expect(rin.call(delegateDecide, { request: asked as never, area: "style", answer: { ids: ["tabs"] } })).rejects.toThrow(/area/);
  await expect(rin.call(delegateDecide, { request: asked as never, area: "money", answer: { ids: ["tabs"] } })).rejects.toThrow();
  expect(await w.records("delegate.decided")).toHaveLength(0);
  expect(await w.status(asked)).toBe("open");
});

test("only a request put to the agent, and still open, is decided", async () => {
  const w = await world();
  const rin = await w.session("rin", ["delegate.decide@style"]);
  const elsewhere = (await w.host.call(requestAsk, { to: JUDGE, question: "style.indent" as never, input: choice("Tabs?", "style") })) as { id: string };
  await expect(rin.call(delegateDecide, { request: elsewhere.id as never, area: "style", answer: { ids: ["tabs"] } })).rejects.toThrow(/rin/);
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await w.host.call(requestCancel, { id: asked as never, by: LEAD });
  await expect(rin.call(delegateDecide, { request: asked as never, area: "style", answer: { ids: ["tabs"] } })).rejects.toThrow(/cancelled/);
});

test("a request of an area with a judge goes to the judge, with the context the data owner gives", async () => {
  const w = await world({ judges: { style: JUDGE } });
  const before = contextAsked.length;
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to(JUDGE)).length === 1);
  const [judged] = await w.to(JUDGE);
  expect(judged?.from).toEqual(RIN);
  expect(judged?.input.detail).toContain("The owner indents Go with tabs.");
  expect(judged?.input.detail).toContain("note-5e1f0a2b of agent rin");
  expect(judged?.input.detail).toContain("2 more");
  expect(judged?.input.detail).toContain("/work/go");
  const created = (await w.records("request.created")).find((row) => (row.data as { id: string }).id === asked);
  expect(contextAsked.slice(before)).toEqual([
    expect.objectContaining({ memory: "rin", for: JUDGE, at: created?.seq, query: "Tabs or spaces?", purpose: expect.stringContaining("style") }),
  ]);
  expect(await w.to({ kind: "owner" })).toHaveLength(0);

  await w.owner.call(requestResolve, { id: judged?.id as never, answer: { ids: ["tabs"] } });
  await eventually(async () => (await w.status(asked)) === "answered");
  await eventually(async () => (await w.records("delegate.decided")).length === 1);
  // The owner answered in the judge's place: the decision is his, not the judge's.
  expect((await w.records("delegate.decided"))[0]?.data).toMatchObject({ kind: "owner", area: "style", by: { kind: "owner" } });
  expect(await w.host.call(delegateRecall, { question: "style.indent" as never, input: choice("Tabs or spaces?", "style") })).toMatchObject({ found: true, answer: { ids: ["tabs"] } });
  const next = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.status(next)) === "answered");
  expect(await answerOf(w, next)).toEqual({ ids: ["tabs"] });
  expect(await w.to(JUDGE)).toHaveLength(1);
});

test("a request the judge does not answer in time goes on to the owner", async () => {
  const w = await world({ judges: { style: JUDGE } });
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to(JUDGE)).length === 1);
  const judged = (await w.to(JUDGE))[0]?.id ?? "";
  await w.clock.advance(JUDGE_WAIT - 1);
  await Bun.sleep(50);
  expect(await w.status(judged)).toBe("open");
  await w.clock.advance(1);
  await eventually(async () => (await w.status(judged)) === "expired");
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  await w.owner.call(requestAnswer, { id: (await w.to({ kind: "owner" }))[0]?.id as never, answer: { ids: ["spaces"] } });
  await eventually(async () => (await w.status(asked)) === "answered");
  expect(await answerOf(w, asked)).toEqual({ ids: ["spaces"] });
});

test("a judge's question is withdrawn with its request, and nothing goes on to the owner", async () => {
  const w = await world({ judges: { style: JUDGE } });
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to(JUDGE)).length === 1);
  await w.host.call(requestCancel, { id: asked as never, by: LEAD });
  const judged = (await w.to(JUDGE))[0]?.id ?? "";
  await eventually(async () => (await w.status(judged)) === "cancelled");
  await Bun.sleep(50);
  expect(await w.to({ kind: "owner" })).toHaveLength(0);
});

const hasDecision = async (w: World, kind: string) => (await w.records("delegate.decided")).some((row) => (row.data as { kind: string }).kind === kind);

/** A permission question with a one-time, a standing and a refusing option. */
function permission(title: string, area?: string): Question {
  return {
    kind: "permission",
    title,
    ...(area === undefined ? {} : { area }),
    options: [
      { id: "once", label: "Allow this once", flavor: "allow_once" },
      { id: "always", label: "Always allow", flavor: "allow_always" },
      { id: "no", label: "Refuse", flavor: "reject_once" },
    ],
    subject: { kind: "execute", target: "make test" },
  } as Question;
}

test("a one-time permission answer is not recalled: the next request goes to the owner again", async () => {
  const w = await world();
  const question = permission("Run make test?", "shell");
  const first = await w.ask(question);
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  await w.owner.call(requestAnswer, { id: (await w.to({ kind: "owner" }))[0]?.id as never, answer: { ids: ["once"] } });
  await eventually(async () => (await w.status(first)) === "answered");
  await eventually(async () => (await w.records("delegate.decided")).length === 1);
  expect(await w.host.call(delegateRecall, { question: "style.indent" as never, input: question })).toEqual({ found: false });

  const second = await w.ask(question);
  await eventually(async () => (await w.to({ kind: "owner" })).length === 2);
  expect(await w.status(second)).toBe("open");

  // A standing permission is recalled, as any other decision.
  await w.owner.call(requestAnswer, { id: (await w.to({ kind: "owner" }))[1]?.id as never, answer: { ids: ["always"] } });
  await eventually(async () => (await w.status(second)) === "answered");
  await eventually(async () => (await w.records("delegate.decided")).length === 2);
  const third = await w.ask(question);
  await eventually(async () => (await w.status(third)) === "answered");
  expect(await w.to({ kind: "owner" })).toHaveLength(2);
});

test("a refusal for this time only is not recalled either", async () => {
  const w = await world();
  const question = permission("Run make test?", "shell");
  await w.ask(question);
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  await w.owner.call(requestAnswer, { id: (await w.to({ kind: "owner" }))[0]?.id as never, answer: { ids: ["no"] } });
  await eventually(async () => (await w.records("delegate.decided")).length === 1);
  await w.ask(question);
  await eventually(async () => (await w.to({ kind: "owner" })).length === 2);
});

test("an answer the request's question does not take is refused and nothing is decided", async () => {
  const w = await world();
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  const rin = await w.session("rin", ["delegate.decide@style"]);
  await expect(rin.call(delegateDecide, { request: asked as never, area: "style", answer: { text: "either" } })).rejects.toThrow(/not valid|not answered/);
  await expect(rin.call(delegateDecide, { request: asked as never, area: "style", answer: { ids: ["elastic"] } })).rejects.toThrow();
  expect(await w.records("delegate.decided")).toHaveLength(0);
  expect(await w.status(asked)).toBe("open");
});

/** Wrap `request.resolve` so the agent's decision waits before reaching the request. */
function holdDecided(): { wrapRequests: Record<string, (input: any) => Promise<void>>; release: () => void } {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  return {
    wrapRequests: {
      [requestResolve.name]: async (input: { info?: { how?: string } }) => {
        if (input.info?.how === "decided") await held;
      },
    },
    release,
  };
}

test("a request is decided once: a competing answer is refused and the same one gives the first decision back", async () => {
  const { wrapRequests, release } = holdDecided();
  const w = await world({ wrapRequests });
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  const rin = await w.session("rin", ["delegate.decide@style"]);
  const first = await rin.call(delegateDecide, { request: asked as never, area: "style", answer: { ids: ["spaces"] } });
  await expect(rin.call(delegateDecide, { request: asked as never, area: "style", answer: { ids: ["tabs"] } })).rejects.toThrow(/decided/);
  const again = await rin.call(delegateDecide, { request: asked as never, area: "style", answer: { ids: ["spaces"] } });
  expect(again.decision).toBe(first.decision);
  expect(await w.records("delegate.decided")).toHaveLength(1);
  release();
  await eventually(async () => (await w.status(asked)) === "answered");
  expect(await answerOf(w, asked)).toEqual({ ids: ["spaces"] });
});

test("concurrent delegates choosing the same answer receive one decision", async () => {
  const { wrapRequests, release } = holdDecided();
  const w = await world({ wrapRequests });
  try {
    const request = await w.ask(choice("Tabs or spaces?", "style"));
    await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
    const rin = await w.session("rin", ["delegate.decide@style"]);
    const input = { request: request as never, area: "style", answer: { ids: ["tabs"] } };
    const [one, two] = await Promise.all([rin.call(delegateDecide, input), rin.call(delegateDecide, input)]);
    expect(one).toEqual(two);
    expect(await w.records("delegate.decided")).toHaveLength(1);
    expect(await w.records("delegate.handling.started")).toHaveLength(1);
  } finally {
    release();
  }
});

test("a decision the request did not take is revoked, not left standing", async () => {
  const { wrapRequests, release } = holdDecided();
  const w = await world({ wrapRequests });
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  const rin = await w.session("rin", ["delegate.decide@style"]);
  const decided = await rin.call(delegateDecide, { request: asked as never, area: "style", answer: { ids: ["spaces"] } });
  await w.host.call(requestCancel, { id: asked as never, by: LEAD });
  release();
  await eventually(async () => (await w.records("delegate.revoked")).length === 1);
  expect((await w.records("delegate.revoked"))[0]?.data).toMatchObject({ decision: decided.decision });
  expect(await w.status(asked)).toBe("cancelled");
  const listedDefault = await w.owner.call(delegateDecisionList, {});
  expect(listedDefault.items).toEqual([]);
  const listed = await w.owner.call(delegateDecisionList, { includeRevoked: true });
  expect(listed.items).toEqual([expect.objectContaining({ id: decided.decision, revoked: true })]);
});

test("a short id of a request names it for a decision", async () => {
  const w = await world();
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  const rin = await w.session("rin", ["delegate.decide@style"]);
  await rin.call(delegateDecide, { request: asked.slice(-6) as never, area: "style", answer: { ids: ["tabs"] } });
  await eventually(async () => (await w.status(asked)) === "answered");
});

const STARTER: Address = { kind: "agent", id: "starter" };
const OTHER: Address = { kind: "agent", id: "other" };

/** A handler of the agent that asks rin a form of its own, whose value must also pass a refinement. */
function formAsker(): Plugin {
  return plugin("form-asker", (api) => {
    api.on(RequestCreated, { id: "start", filter: { "to.kind": "agent", "to.id": "starter" } }, async (_created, ctx) => {
      const asked = await ctx.call(requestAsk, {
        to: RIN,
        question: "size.pick" as never,
        input: { kind: "form", title: "How many?", schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } } as Question,
        from: LEAD,
      });
      holdAnswerCheck(asked.id, z.object({ n: z.number().min(0) }));
    });
  });
}

test("an owner's answer the original form refuses is asked for again, and the corrected one answers the request", async () => {
  const w = await world({ extra: [formAsker()] });
  await w.host.call(requestAsk, { to: STARTER, question: "size.start" as never, input: choice("Go?"), from: LEAD } as never);
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  const original = (await w.to(RIN))[0]?.id ?? "";
  await w.owner.call(requestAnswer, { id: (await w.to({ kind: "owner" }))[0]?.id as never, answer: { form: { n: -1 } } });
  await eventually(async () => (await w.to({ kind: "owner" })).length === 2);
  const [, again] = await w.to({ kind: "owner" });
  expect(again?.input.detail).toContain("not accepted");
  expect(await w.status(original)).toBe("open");
  await w.owner.call(requestAnswer, { id: again?.id as never, answer: { form: { n: 3 } } });
  await eventually(async () => (await w.status(original)) === "answered");
  expect(await answerOf(w, original)).toEqual({ form: { n: 3 } });
});

test("an owner who keeps giving an answer the form refuses ends the request", async () => {
  const w = await world({ extra: [formAsker()] });
  await w.host.call(requestAsk, { to: STARTER, question: "size.start" as never, input: choice("Go?"), from: LEAD } as never);
  const original = async () => (await w.to(RIN))[0]?.id ?? "";
  for (let round = 1; round <= 3; round++) {
    await eventually(async () => (await w.to({ kind: "owner" })).length === round);
    await w.owner.call(requestAnswer, { id: (await w.to({ kind: "owner" }))[round - 1]?.id as never, answer: { form: { n: -round } } });
  }
  await eventually(async () => (await w.status(await original())) === "cancelled");
  expect(await w.to({ kind: "owner" })).toHaveLength(3);
});

test("a question another handler of the agent asked for the same request is not withdrawn with the forward", async () => {
  const rival = plugin("rival", (api) => {
    api.on(RequestCreated, { id: "rival-ask", filter: { "to.kind": "agent", "to.id": "rin" } }, async (_created, ctx) => {
      await ctx.call(requestAsk, { to: OTHER, question: "style.other" as never, input: choice("Which editor?"), from: RIN });
    });
  });
  const w = await world({ extra: [rival] });
  const asked = await w.ask(choice("Tabs or spaces?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1 && (await w.to(OTHER)).length === 1);
  await w.host.call(requestCancel, { id: asked as never, by: LEAD });
  const forward = (await w.to({ kind: "owner" }))[0]?.id ?? "";
  await eventually(async () => (await w.status(forward)) === "cancelled");
  await Bun.sleep(50);
  expect(await w.status((await w.to(OTHER))[0]?.id ?? "")).toBe("open");
});

test("an area named like a property of every object goes to the owner", async () => {
  const w = await world();
  const asked = await w.ask(choice("Tabs or spaces?", "constructor"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  expect(await w.status(asked)).toBe("open");
});

test("a title on several lines is kept as a decision", async () => {
  const w = await world();
  const asked = await w.ask(choice("Tabs\nor spaces in Go, whatever the editor says about it later?", "style"));
  await eventually(async () => (await w.to({ kind: "owner" })).length === 1);
  await w.owner.call(requestAnswer, { id: (await w.to({ kind: "owner" }))[0]?.id as never, answer: { ids: ["tabs"] } });
  await eventually(async () => (await w.status(asked)) === "answered");
  await eventually(async () => await hasDecision(w, "owner"));
  expect((await w.records("delegate.decided"))[0]?.data).toMatchObject({ description: "Tabs or spaces in Go, whatever the editor says about it lat…" });
});

test("delegate.decision.list paginates newest-first, hides revoked by default, and supports targeted id detail", async () => {
  const w = await world();
  const ids: string[] = [];
  for (const label of ["First choice?", "Second choice?", "Third choice?"]) {
    await w.ask(choice(label, "style"));
    await eventually(async () => (await w.to({ kind: "owner" })).length === ids.length + 1);
    const forward = (await w.to({ kind: "owner" })).at(-1)!;
    await w.owner.call(requestAnswer, { id: forward.id as never, answer: { ids: ["tabs"] } });
    await eventually(async () => (await w.records("delegate.decided")).length === ids.length + 1);
    ids.push(((await w.records("delegate.decided")).at(-1)!.data as { id: string }).id);
  }
  const page1 = await w.owner.call(delegateDecisionList, { limit: 2 });
  expect(page1.items.map((one) => String(one.id))).toEqual([ids[2]!, ids[1]!]);
  expect(page1.items[0]?.revoked).toBeUndefined();
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).toBeDefined();

  const page2 = await w.owner.call(delegateDecisionList, { limit: 2, cursor: page1.nextCursor });
  expect(page2.items.map((one) => String(one.id))).toEqual([ids[0]!]);
  expect(page2.hasMore).toBeUndefined();
  expect(page2.nextCursor).toBeUndefined();

  await expect(w.owner.call(delegateDecisionList, { limit: 0 as never })).rejects.toThrow();
  await expect(w.owner.call(delegateDecisionList, { id: ids[0] as never, cursor: page1.nextCursor })).rejects.toThrow();

  const desc = await w.host.describe();
  const delegatePlugin = desc.plugins?.find((p) => p.name === "delegate");
  expect(delegatePlugin?.summary).toBe("Delegated request decisions, policy recall, and revocations");
  expect(delegatePlugin?.skill).toBe("niwa-memory");
  expect(desc.actions.find((a) => a.name === "delegate._record")?.internal).toBe(true);
  const catalog = (await w.owner.call("niwa.describe" as never, { prefix: "delegate." })) as { actions: Array<{ name: string }> };
  expect(catalog.actions.map((a) => a.name)).not.toContain("delegate._record");
});

test("a host without the requests module does not start", async () => {
  const home = await tempHome();
  cleanups.push(() => home.cleanup());
  const host = createNiwa({ home: home.path, clock: testClock(START) });
  cleanups.push(() => host.close());
  host.use(delegate({ agent: "rin" }));
  await expect(host.serve()).rejects.toThrow(/request/);
});
