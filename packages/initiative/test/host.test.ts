import { timerCreate, TimerFired } from "@niwa-labs/niwa/timer/records";
import { initiativeDelegate, initiativeRefresh } from "../src/records.ts";
import { afterEach, expect, test } from "bun:test";
import { action, actionRef, grant, principalOf, record } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import { baseStack, connect, connectAsOwner, createNiwa, eventually, tempHome, testClock } from "@niwa-labs/niwa/testing";
import { z } from "zod";
import {
  initiative,
  initiativeSubmit,
  initiativeGet,
  initiativeCheck,
  initiativeView,
  initiativeDecide,
  Duty,
  Fact,
  type InitiativeOptions,
} from "../src/index.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const scope = { namespace: "work", user: "alice" };
const duty = { key: "release:1", subject: "Stable release", expected: "Channel receipt" };
const start = 1700000000000;
const input = z.object({
  duty: Duty.optional(),
  rule: z.string().optional(),
  fact: Fact.optional(),
  other: z.boolean().optional(),
});
const pushed = record("fixture.pushed", input);
const seen = record("fixture.seen", input);
const push = actionRef("fixture.push", { description: "Emit a fixture event", input, output: z.object({}) });
const fixture = plugin("fixture", (api) => {
  api.declare(pushed, seen);
  api.action(
    action(push, {
      world: "niwa",
      effect: "record",
      recovery: "repeat",
      run: async (d, ctx) => {
        await ctx.emit(d.other ? seen : pushed, d);
        return {};
      },
    }),
  );
});
async function world(opts: Partial<InitiativeOptions> = {}, path?: string) {
  const home = path ? { path } : await tempHome();
  if ("cleanup" in home) cleanup.push(() => home.cleanup());
  const clock = testClock(start);
  const host = createNiwa({ home: home.path, clock });
  host.use(
    ...baseStack().plugins,
    fixture,
    initiative({
      resolve: (c, a) =>
        c.kind === "client" && c.principal?.kind === "owner"
          ? scope
          : c.kind === "client" &&
              c.principal?.kind === "session" &&
              ["initiative.view", "initiative.get", "initiative.submit"].includes(a)
            ? { ...scope, user: String(c.principal.id) }
            : undefined,
      sources: [pushed, seen].map((t) => ({
        type: t.name,
        map(row) {
          const d = input.parse(row.data);
          return d.duty ? { ...scope, duty: d.duty, rule: d.rule } : d.fact ? { ...scope, fact: d.fact } : undefined;
        },
      })),
      verify: (_, d, r) => r === "receipt:" + d.key,
      ...opts,
    }),
  );
  await host.serve();
  const owner = await connectAsOwner(home.path);
  const close = async () => {
    await owner.close();
    await host.close();
  };
  cleanup.push(close);
  const records = async (type: string) => (await host.records.read()).filter((r) => r.type === type);
  return { host, home, owner, clock, records, close };
}
test("a missed episode alerts once, resolves with proof and survives replay and restart", async () => {
  const { owner, clock, records, home, close } = await world();
  const d = { ...duty, dueAt: start + 100 };
  await owner.call(push, { duty: d });
  await eventually(async () => (await records("timer.sleep.requested")).length > 0);
  await clock.advance(101);
  const items = async () => (await owner.call(initiativeView, {})).items;
  await eventually(async () => (await items())[0]?.status === "attention");
  await owner.call(push, { duty: d });
  await owner.call(initiativeCheck, { key: d.key, status: "unknown" });
  await owner.call(initiativeCheck, { key: d.key, status: "waiting" });
  await expect(owner.call(initiativeCheck, { key: d.key, status: "done", receipt: "fake" })).rejects.toThrow();
  expect((await items())[0]?.status).toBe("attention");
  await owner.call(initiativeCheck, { key: d.key, status: "done", receipt: "receipt:" + d.key });
  await owner.call(initiativeSubmit, d);
  expect((await items()).filter((i) => i.status === "attention")).toHaveLength(0);
  expect((await items()).filter((i) => i.status === "done" && i.receipt)).toHaveLength(1);
  expect((await records("initiative.attention")).map((r) => (r.data as { open: boolean }).open)).toEqual([true, false]);
  await close();
  cleanup.pop();
  const again = await world({}, home.path);
  expect((await again.owner.call(initiativeSubmit, d)).status).toBe("done");
  expect(await again.records("initiative.attention")).toHaveLength(2);
});
test("scoped callers cannot read or attest another person's delivery", async () => {
  const { owner, host, home } = await world();
  await owner.call(initiativeSubmit, duty);
  const bob = await connect({
    home: home.path,
    id: "session:bob",
    token: host.issueToken(principalOf("session", "bob"), {
      grant: grant(["initiative.get", "initiative.view", "initiative.submit"]),
    }),
  });
  cleanup.push(() => bob.close());
  expect((await bob.call(initiativeView, {})).items).toEqual([]);
  await expect(bob.call(initiativeGet, { key: duty.key })).rejects.toThrow();
  await expect(
    bob.call(initiativeCheck, { key: duty.key, status: "done", receipt: "receipt:" + duty.key }),
  ).rejects.toThrow();
  await bob.call(initiativeSubmit, { ...duty, subject: "Bob" });
  expect((await owner.call(initiativeGet, { key: duty.key })).subject).toBe(duty.subject);
  await expect(owner.call(initiativeSubmit, { ...duty, subject: "Changed" })).rejects.toThrow();
});
test("facts correlate quietly, escalate observed impact once and close", async () => {
  const { owner, records } = await world();
  const fact = { topic: "latency", evidence: "Longer builds" };
  await owner.call(push, { fact });
  await eventually(async () => (await records("initiative.observed")).length === 1);
  expect((await owner.call(initiativeView, {})).findings).toHaveLength(0);
  await owner.call(push, { other: true, fact: { ...fact, evidence: "Backlog" } });
  await eventually(async () => (await owner.call(initiativeView, {})).findings.length === 1);
  expect(await records("initiative.attention")).toHaveLength(0);
  for (const impact of ["Missed SLA", "Second missed SLA"]) await owner.call(push, { fact: { ...fact, impact } });
  await owner.call(push, { fact: { ...fact, resolved: true, evidence: "Recovered" } });
  await eventually(async () => (await records("initiative.attention")).length === 2);
  expect((await owner.call(initiativeView, {})).findings).toHaveLength(0);
});
test("a repeated request needs explicit authority and checks it on every new episode", async () => {
  let authorized = true;
  const { owner, records } = await world({
    rules: [{ key: "publish", title: "Confirm releases", authorize: () => authorized }],
  });
  const event = (n: number) => owner.call(push, { duty: { ...duty, key: "v" + n }, rule: "publish" });
  await event(1);
  await event(1);
  await event(2);
  await eventually(async () => (await records("initiative.reflected")).length === 1);
  expect((await owner.call(initiativeView, {})).items).toHaveLength(0);
  await owner.call(initiativeDecide, { rule: "publish", allow: true });
  await event(3);
  await event(3);
  await event(4);
  await eventually(async () => (await records("initiative.changed")).length === 2);
  authorized = false;
  await event(5);
  await owner.call(push, { duty });
  await eventually(async () => (await records("initiative.changed")).length === 3);
  await expect(owner.call(initiativeGet, { key: "v5" })).rejects.toThrow();
});

test("recurring Niwa timer creates one episode per scheduled due without a model", async () => {
  const { clock, owner, records } = await world({
    sources: [
      {
        type: TimerFired.name,
        map(row) {
          const tick = TimerFired.schema.parse(row.data);
          if (tick.timer !== "release-check" || tick.owner?.kind !== "owner" || tick.triggerSource === "manual") return;
          return { ...scope, duty: { ...duty, key: "release:" + tick.due, dueAt: tick.due + 500 } };
        },
      },
    ],
  });
  await owner.call(timerCreate, { name: "release-check", schedule: { kind: "every", ms: 60000 } });
  for (let n = 1; n <= 2; n++) {
    await clock.advance(60000);
    await eventually(async () => (await owner.call(initiativeView, {})).items.length === n);
  }
  expect(await records("initiative.attention")).toHaveLength(1);
});

test("initial installation ignores pre-existing events and disabled sources create no findings", async () => {
  const home = await tempHome();
  cleanup.push(() => home.cleanup());
  const host = createNiwa({ home: home.path });
  host.use(...baseStack().plugins, fixture);
  await host.serve();
  try {
    await host.call(push, { duty: { ...duty, key: "old", dueAt: 1 } });
  } finally {
    await host.close();
  }
  const w = await world({ modules: { observation: false, reflection: false } }, home.path);
  await w.owner.call(push, { fact: { topic: "old", evidence: "ignored", impact: "ignored" } });
  await w.owner.call(push, { duty, rule: "unconfigured" });
  await w.owner.call(push, { duty });
  await eventually(async () => (await w.owner.call(initiativeView, {})).items.length > 0);
  expect((await w.owner.call(initiativeView, {})).items.map((i) => i.key)).toEqual([duty.key]);
  expect(await w.records("initiative.observed")).toHaveLength(0);
  expect(await w.records("initiative.attention")).toHaveLength(0);
});

test("bounded evidence is deduplicated and impact requires no causal theory", async () => {
  const w = await world();
  const fact = { topic: "delivery", evidence: "No receipts", impact: "Eight missed deliveries" };
  await w.owner.call(push, { fact });
  await w.owner.call(push, { fact });
  for (let i = 0; i < 8; i++) await w.owner.call(push, { fact: { ...fact, evidence: "sample " + i } });
  await w.owner.call(push, { duty });
  await eventually(async () => (await w.records("initiative.changed")).length === 1);
  const finding = (await w.owner.call(initiativeView, {})).findings[0]!;
  expect(finding.evidence).toHaveLength(6);
  expect(finding.evidence[0]).toBe(fact.evidence);
  expect(finding.readHint).toContain(fact.topic);
  expect(finding.totalChars).toBe(fact.evidence.length + 8 * "sample 0".length);
  expect(await w.records("initiative.observed")).toHaveLength(9);
  expect(await w.records("initiative.attention")).toHaveLength(1);
});

test("lost remote outcome stays actionable through acknowledgements and revocation", async () => {
  let authorized = true;
  const calls: string[] = [];
  const w = await world({
    handoff: {
      authorize: () => authorized,
      async call(_, op, d) {
        calls.push(op);
        if (op === "submit") throw Error("transport lost");
        return { ...d, status: "waiting" };
      },
    },
  });
  await w.owner.call(initiativeDelegate, duty);
  await w.owner.call(initiativeRefresh, { key: duty.key });
  await w.owner.call(initiativeDelegate, duty);
  authorized = false;
  await w.owner.call(initiativeRefresh, { key: duty.key });
  expect(calls).toEqual(["submit", "get"]);
  const view = await w.owner.call(initiativeView, {});
  expect(view.uncertain).toEqual([duty.key]);
  expect(view.delegated).toEqual([duty.key]);
  expect(await w.records("initiative.attention")).toHaveLength(1);
  expect(await w.records("initiative.changed")).toHaveLength(0);
});

test("deadline reconciliation checks the authoritative receipt before notifying", async () => {
  const checks: string[] = [];
  const w = await world({
    inspect: async (s, d) => {
      expect(s).toEqual(scope);
      checks.push(d.key);
      if (d.key === "lost") throw Error("unavailable");
      return "receipt:" + d.key;
    },
  });
  for (const key of ["found", "lost", "cancelled"])
    await w.owner.call(initiativeSubmit, { ...duty, key, dueAt: start + 500 });
  await w.owner.call(initiativeCheck, { key: "cancelled", status: "cancelled" });
  await eventually(async () => (await w.records("timer.sleep.requested")).length >= 3);
  await w.clock.advance(501);
  await eventually(async () => (await w.owner.call(initiativeView, {})).uncertain.includes("lost"));
  expect((await w.owner.call(initiativeGet, { key: "found" })).status).toBe("done");
  expect(checks.sort()).toEqual(["found", "lost"]);
  expect(await w.records("initiative.attention")).toHaveLength(1);
});

test("unexpected links use independent current evidence in a single scope", async () => {
  const w = await world();
  const issue = { topic: "support", evidence: "Long waits after v3.8.2" };
  await w.owner.call(push, { fact: issue });
  await w.owner.call(push, { other: true, fact: { topic: "release", evidence: "Cache configuration changed in v3.8.2" } });
  const view = () => w.owner.call(initiativeView, {});
  await eventually(async () => (await view()).connections.length === 1);
  expect((await view()).connections[0]?.reference).toBe("v3.8.2");
  expect(await w.records("initiative.attention")).toHaveLength(0);
  await w.owner.call(push, { fact: { ...issue, resolved: true } });
  await eventually(async () => (await view()).connections.length === 0);
});

import { sessionObserver, type Scan, type Observer } from "../src/index.ts";

const observer = (analyze: Observer["analyze"]): Observer => ({
  authorize: (s) => s.user === "alice",
  analyze,
  coalesceMs: 20,
  ttlMs: 3000,
  periodMs: 1000,
  maxCalls: 3,
});
type World = Awaited<ReturnType<typeof world>>;
async function signal(w: World, evidence: string, other = false, request = false) {
  const count = (await w.records("initiative.observed")).length;
  await w.owner.call(push, { fact: { topic: "service", evidence, request }, other });
  await eventually(async () => (await w.records("initiative.observed")).length > count);
}
async function advanceScan(w: World, n: number, ms = 25) {
  await eventually(async () => (await w.records("timer.sleep.requested")).length >= n);
  await w.clock.advance(ms);
}
test("a quiet lead survives restart, confirms only on fresh data, is hidden on revocation and closes once", async () => {
  const scans: Scan[] = [];
  let allow = true;
  const o = observer(async (s, scan) => {
    scans.push(scan);
    const n = scans.length;
    return {
      kind: n === 1 ? "suspect" : n === 2 ? "confirm" : "reject",
      claim: "Очередь замедляет ответы",
      refs: [scan.evidence[0]!.id, scan.evidence.at(-1)!.id],
    };
  });
  o.authorize = (s, source) => allow && s.user === "alice" && source.startsWith("fixture.");
  o.enrich = async () => "Ограниченный замер";
  const a = await world({ observer: o });
  await signal(a, "Клиенты дольше ждут");
  await signal(a, "Очередь растёт", true);
  await advanceScan(a, 1);
  await eventually(async () => (await a.records("initiative.reviewed")).length === 1);
  expect(scans).toHaveLength(1);
  expect(scans[0]?.evidence).toHaveLength(2);
  expect(await a.records("initiative.attention")).toHaveLength(0);
  await eventually(async () => (await a.records("timer.sleep.requested")).length === 2);
  await a.close();
  const b = await world({ observer: o }, a.home.path);
  await b.clock.advance(100);
  expect(scans).toHaveLength(1);
  await signal(b, "После разгрузки время ожидания снизилось");
  await advanceScan(b, 3);
  await eventually(async () => (await b.records("initiative.attention")).length === 1);
  expect(scans[1]?.prior?.claim).toContain("Очередь");
  expect(scans[1]?.context).toContain("замер");
  expect((await b.owner.call(initiativeView, {})).findings.some((f) => f.conclusion)).toBe(true);
  allow = false;
  expect((await b.owner.call(initiativeView, {})).findings).toEqual([]);
  allow = true;
  await signal(b, "Новая проверка отвергает связь");
  await advanceScan(b, 4);
  await eventually(async () => (await b.records("initiative.attention")).length === 2);
  expect((await b.records("initiative.attention")).map((r) => (r.data as { open: boolean }).open)).toEqual([true, false]);
}, 20000);
test("rate limit and negative evidence validation persist, and expiry needs no model", async () => {
  let calls = 0;
  const o = observer(async (_, scan) => ({
    kind: "suspect",
    claim: "Проверить",
    refs: [++calls === 1 ? "e999999" : scan.evidence.at(-1)!.id],
  }));
  o.maxCalls = 1;
  const a = await world({ observer: o });
  await signal(a, "Первый признак");
  await advanceScan(a, 1);
  await eventually(() => calls === 1);
  await a.close();
  const b = await world({ observer: o }, a.home.path);
  await signal(b, "Второй признак");
  await advanceScan(b, 2, 200);
  expect(calls).toBe(1);
  expect(await b.records("initiative.reviewed")).toHaveLength(0);
  await b.clock.advance(1000);
  await eventually(async () => (await b.records("initiative.reviewed")).length === 1);
  await advanceScan(b, 3, 3001);
  await eventually(async () => (await b.records("initiative.reviewed")).length === 2);
  expect((await b.records("initiative.reviewed")).at(-1)?.data).toMatchObject({ kind: "expire" });
  expect(calls).toBe(2);
}, 20000);
test("free reflection proposes a bounded duty, requires current source rights and an explicit choice", async () => {
  let allow = true;
  const o = observer(async (_, scan) => ({
    kind: "propose",
    title: "Сверить доставку",
    expected: "Повторяется запрос на подтверждение",
    refs: scan.evidence.map((e) => e.id),
  }));
  o.authorize = () => allow;
  const w = await world({ observer: o });
  await signal(w, "Ответьте по доставке", false, true);
  await signal(w, "Где подтверждение отправки?", false, true);
  await advanceScan(w, 1);
  const view = () => w.owner.call(initiativeView, {});
  await eventually(async () => (await view()).proposals.length === 1);
  expect((await view()).items).toEqual([]);
  const rule = (await view()).proposals[0]!.rule;
  allow = false;
  await expect(w.owner.call(initiativeDecide, { rule, allow: true })).rejects.toThrow();
  allow = true;
  await w.owner.call(initiativeDecide, { rule, allow: true });
  expect((await view()).items).toMatchObject([
    { key: rule, subject: "Сверить доставку", expected: "Повторяется запрос на подтверждение", status: "pending" },
  ]);
  await expect(w.owner.call(initiativeDecide, { rule, allow: true })).rejects.toThrow();
  allow = false;
  expect((await view()).items).toHaveLength(0);
  await expect(w.owner.call(initiativeGet, { key: rule })).rejects.toThrow();
});
test("isolated model adapter denies tools and closes even on an injected effect", async () => {
  const calls: string[] = [];
  const analyze = sessionObserver({
    harness: "test",
    cwd: "/fixture",
    call: async (name, input) => {
      calls.push(name);
      if (name === "session.start") {
        expect(input).toMatchObject({
          context: "isolated",
          visible: { actions: [] },
          tools: { allow: [] },
          box: { only: [] },
        });
        return { session: "s-test" };
      }
      return { value: { kind: "quiet", action: "write" } };
    },
  });
  await expect(analyze(scope, { evidence: [] })).rejects.toThrow();
  expect(calls).toEqual(["session.start", "session.ask", "session.end"]);
});

test("accepted generated proposals call the generator once and retain the evidence authorization", async () => {
  let allow = true, calls = 0;
  const o = observer(async (_, scan) => ({
    kind: "propose", title: "Сводка", expected: "Сравнить статусы поручений", generation: { kind: "report" },
    refs: scan.evidence.map((e) => e.id),
  }));
  o.authorize = () => allow;
  const w = await world({
    observer: o,
    generation: {
      authorize: () => true,
      generate: async () => {
        calls++;
        return { source: "deliveries", title: "Статусы", description: "Поручения", columns: [{ field: "status", label: "Статус" }],
          groupBy: "status", sortBy: "status", layout: "table", order: "asc", aggregate: "total" };
      },
      apps: async () => { throw new Error("No publication without consent") },
    },
  });
  const view = () => w.owner.call(initiativeView, {});
  await signal(w, "Опять нужна сводка", false, true);
  await signal(w, "Сравнить статусы поручений", true, true);
  await advanceScan(w, 1);
  await eventually(async () => (await view()).proposals.length === 1);
  const proposal = (await view()).proposals[0]!;
  expect(proposal.generation?.kind).toBe("report");
  expect(calls).toBe(0);
  await w.owner.call(initiativeDecide, { rule: proposal.rule, allow: true });
  await eventually(async () => (await view()).generations?.[0]?.phase === "draft");
  await expect(w.owner.call(initiativeDecide, { rule: proposal.rule, allow: true })).rejects.toThrow();
  expect(calls).toBe(1);
  expect((await view()).items).toHaveLength(0);
  allow = false;
  expect((await view()).generations).toEqual([]);
  expect(await w.records("initiative.changed")).toHaveLength(0);
}, 20_000);

test("reserved duties are created only by authorized sources and revocation also covers the deadline", async () => {
  let visible = true, inspections = 0;
  const w = await world({
    authorizeDuty: (_, key, op) => key !== duty.key || (op === "signal" || (op === "read" && visible)),
    inspect: async () => { inspections++; return "receipt:" + duty.key },
  });
  await expect(w.owner.call(initiativeSubmit, duty)).rejects.toThrow();
  await w.owner.call(push, { duty: { ...duty, dueAt: start + 10 } });
  await eventually(async () => (await w.records("timer.sleep.requested")).length > 0);
  await expect(w.owner.call(initiativeCheck, { key: duty.key, status: "done", receipt: "receipt:" + duty.key })).rejects.toThrow();
  expect((await w.owner.call(initiativeGet, { key: duty.key })).status).toBe("pending");
  visible = false;
  await w.clock.advance(30);
  await eventually(async () => (await w.records("timer.slept")).length > 0);
  expect((await w.owner.call(initiativeView, {})).items).toEqual([]);
  await expect(w.owner.call(initiativeGet, { key: duty.key })).rejects.toThrow();
  expect(inspections).toBe(0);
});


test("an absent effect is rechecked after restart, alerts once and closes only on verified proof", async () => {
  let lookups = 0;
  const policy = {
    inspect: async () => {
      lookups++;
      if (lookups === 1) return undefined;
      if (lookups === 2) return "mistaken-receipt";
      return "receipt:" + duty.key;
    },
    recheckMs: 1000,
  };
  const first = await world(policy);
  await first.owner.call(initiativeSubmit, { ...duty, dueAt: start + 50 });
  await eventually(async () => (await first.records("timer.sleep.requested")).length === 1);
  await first.clock.advance(60);
  await eventually(async () => (await first.records("timer.sleep.requested")).length === 2);
  expect(lookups).toBe(1);
  expect((await first.owner.call(initiativeGet, { key: duty.key })).status).toBe("attention");
  expect(await first.records("initiative.attention")).toHaveLength(1);
  await first.close();
  cleanup.pop();
  const again = await world(policy, first.home.path);
  await again.clock.advance(1061);
  await eventually(async () => (await again.records("timer.sleep.requested")).length === 3);
  expect(lookups).toBe(2);
  expect((await again.owner.call(initiativeView, {})).uncertain).toContain(duty.key);
  expect(await again.records("initiative.attention")).toHaveLength(1);
  await again.clock.advance(1001);
  await eventually(async () => (await again.owner.call(initiativeGet, { key: duty.key })).status === "done");
  expect((await again.owner.call(initiativeGet, { key: duty.key })).receipt).toBe("receipt:" + duty.key);
  expect((await again.records("initiative.attention")).map((e) => (e.data as { open: boolean }).open)).toEqual([true, false]);
  await again.clock.advance(10000);
  expect(lookups).toBe(3);
  expect(await again.records("timer.sleep.requested")).toHaveLength(3);
}, 20_000);
