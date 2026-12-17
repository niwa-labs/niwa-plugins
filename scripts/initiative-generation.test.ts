import { afterEach, expect, test } from "bun:test";
import { actionName, grant, principalOf } from "@niwa-labs/niwa/core";
import {
  baseStack, connect, connectAsOwner, createNiwa, eventually, fakeHarness, FAKE_HARNESS, kv, openBoxes, tempHome,
  testClock, workflow,
} from "@niwa-labs/niwa/testing";
import { workflowWait } from "@niwa-labs/niwa/workflow/records";
import { apps, appApprove, appGet, appList, appPublish, appRemove, appWorkflowStart } from "../packages/apps/src/index.ts";
import {
  initiative, initiativeApprove, initiativeDataset, initiativeGenerate, initiativeGeneration, initiativePreview,
  initiativeReport, initiativeRestore, initiativeReview, initiativeSubmit, initiativeView, sessionGenerator, type Blueprint, type Generation,
  type GenerationOptions, type GenerationRequest,
} from "../packages/initiative/src/index.ts";

import { project } from "../packages/initiative/src/generation-bundle.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const alice = { namespace: "fixture", user: "alice" };
const request: GenerationRequest = { key: "today", kind: "app", subject: "Поручения", expected: "Сводка по статусам" };
const blueprint: Blueprint = {
  title: "Задачи команды", description: "Поручения с группировкой по статусу", source: "deliveries", layout: "summary",
  columns: [{ field: "subject", label: "Задача" }, { field: "status", label: "Состояние" }],
  groupBy: "status", sortBy: "subject", order: "asc", aggregate: "total",
};

async function world(overrides: Partial<GenerationOptions> = {}, path?: string) {
  const home = path ? { path } : await tempHome();
  if ("cleanup" in home) cleanup.push(() => home.cleanup());
  const clock = testClock(1_730_000_000_000);
  const host = createNiwa({ home: home.path, clock });
  const { instance, control } = fakeHarness({ answer: blueprint });
  const binding = {
    control,
    instance: { ...instance, sides: { control: { ...instance.sides.control!, tools: { allow: true, niwaOnly: false } } } },
  };
  let owner: Awaited<ReturnType<typeof connectAsOwner>>;
  const calls: string[] = [];
  const call = (name: string, input: Record<string, unknown>) => {
    calls.push(name);
    return owner.call(actionName(name), input);
  };
  let auth = true, lose = false;
  const opts: GenerationOptions = {
    authorize: async (s) => auth && s.user === alice.user,
    generate: sessionGenerator({ harness: FAKE_HARNESS, cwd: home.path, call }),
    apps: async (_, name, input) => {
      const result = await call(name, input);
      if (lose && name === "app.publish") throw new Error("lost reply");
      return result;
    },
    approve: (_, input) => call("app.approve", input),
    pollMs: 1000, ...overrides,
  };
  host.use(...baseStack({ harnesses: [binding], sandbox: openBoxes() }).plugins, kv(), apps(),
    initiative({
      resolve: (c, a) => c.kind === "client" && c.principal?.kind === "owner" ? alice :
        c.kind === "client" && c.principal?.kind === "session" &&
        ["initiative.view", "initiative.preview", "initiative.generation", "initiative.dataset"].includes(a)
          ? { ...alice, user: String(c.principal.id) } : undefined,
      generation: opts,
    }), workflow());
  await host.serve();
  owner = await connectAsOwner(home.path);
  const stop = async () => { await owner.close(); await host.close() };
  cleanup.push(stop);
  const phase = async (target: Generation["phase"], key = request.key) => {
    let found: Generation | undefined;
    await eventually(async () => {
      found = await owner.call(initiativeGeneration, { key });
      if (found.phase === "blocked" && target !== "blocked") throw new Error(JSON.stringify(found));
      return found.phase === target;
    }, 12_000);
    return found!;
  };
  const draft = async (input = request) => {
    await owner.call(initiativeGenerate, input);
    return phase("draft", input.key);
  };
  const review = async (item: Generation) => {
    await owner.call(initiativeReview, { key: item.key, digest: item.digest!, allow: true });
  };
  return { owner, calls, host, clock, control, phase, home, stop, draft, review,
    revoke: () => { auth = false }, lose: () => { lose = true } };
}

test("isolated model builds a private, source-backed draft and exact approval produces a verified live release", async () => {
  const w = await world();
  const { key } = request;
  const secret = "Эту строку нельзя включать в исходники и ввод модели";
  await w.owner.call(initiativeSubmit, { key: "terms", subject: secret, expected: "done" });
  expect((await w.owner.call(initiativeView, {})).generations).toEqual([]);
  const draft = await w.draft();
  expect(w.calls).toEqual(["session.start", "session.ask", "session.end"]);
  expect(w.control.asked[0]).not.toContain(secret);
  expect((await w.owner.call(initiativeGenerate, request)).digest).toBe(draft.digest);
  await expect(w.owner.call(initiativeGenerate, { ...request, kind: "workflow" })).rejects.toThrow();
  expect((await w.owner.call(appList, {})).apps).toHaveLength(0);
  const preview = await w.owner.call(initiativePreview, { key });
  expect(preview.files["index.html"]).toContain("initiative.dataset");
  expect(preview.files["index.html"]).not.toContain(secret);
  expect(preview.permissions).toEqual(["initiative.dataset"]);
  expect(preview.rows).toBe(1);
  expect(preview.checks.length).toBeGreaterThan(2);
  expect(preview.audience).toEqual(["owner"]);
  await expect(w.owner.call(initiativeReview, { key, digest: "0".repeat(64), allow: true })).rejects.toThrow();
  await w.review(draft);
  const pending = await w.phase("approval");
  expect(pending.version).toHaveLength(64);
  expect(pending.receipt).toBeUndefined();
  await expect(w.owner.call(initiativeApprove, { key, version: "0".repeat(64), allow: true })).rejects.toThrow();
  const ref = { id: draft.id, digest: draft.digest! };
  await expect(w.owner.call(initiativeDataset, ref)).rejects.toThrow();
  await w.owner.call(initiativeApprove, { key, version: pending.version!, allow: true });
  const active = await w.phase("active");
  expect(active.receipt).toContain(pending.version!);
  expect((await w.owner.call(initiativeDataset, ref)).rows).toEqual([{ subject: secret, status: "pending" }]);
  const manifestPath = w.home.path + "/apps/" + draft.id + "/" + active.version + ".json";
  const manifest = await Bun.file(manifestPath).text();
  await Bun.write(manifestPath, JSON.stringify({ ...JSON.parse(manifest), scriptHashes: [] }));
  await expect(w.owner.call(initiativeDataset, ref)).rejects.toThrow();
  await Bun.write(manifestPath, manifest);
  expect((await w.owner.call(initiativeDataset, ref)).rows).toHaveLength(1);
  expect(w.calls.filter((a) => a === "app.publish")).toHaveLength(1);
  const alerts = (await w.host.records.read()).filter((r) => r.type === "initiative.attention");
  expect(alerts.map((e) => (e.data as { open: boolean }).open)).toEqual([true, false]);
  const bob = await connect({ home: w.home.path, id: "session:bob",
    token: w.host.issueToken(principalOf("session","bob"), { grant: grant(["initiative.view","initiative.preview","initiative.dataset","app.get"]) }) });
  cleanup.push(() => bob.close());
  expect((await bob.call(initiativeView, {})).generations).toEqual([]);
  await expect(bob.call(initiativePreview, { key })).rejects.toThrow();
  await expect(bob.call(initiativeDataset, ref)).rejects.toThrow();
  await expect(bob.call(appGet, { id: draft.id })).rejects.toThrow();
  w.revoke();
  await expect(w.owner.call(initiativePreview, { key })).rejects.toThrow();
  await expect(w.owner.call(initiativeDataset, ref)).rejects.toThrow();
  expect((await w.owner.call(initiativeView, {})).generations).toEqual([]);
}, 30_000);


test("draft recovery, lost publish reply, external approval, update and CAS restore never replay an effect", async () => {
  const first = await world();
  const draft = await first.draft();
  await first.stop();
  cleanup.pop();
  const w = await world({ generate: async (_, brief) => {
    expect(brief.previous?.title).toBe(blueprint.title);
    return { ...blueprint, title: "Новая сводка", layout: "table" };
  } }, first.home.path);
  expect((await w.owner.call(initiativeGenerate, request)).digest).toBe(draft.digest);
  expect(w.control.asked).toHaveLength(0);
  w.lose();
  await w.review(draft);
  const pending = await w.phase("approval");
  expect(w.calls.filter((a) => a === "app.publish")).toHaveLength(1);
  await w.owner.call(appApprove, { id: draft.id, version: pending.version!, expectedHead: null, approve: true });
  const firstActive = await w.phase("active");
  const input = { ...request, key: "revision", update: { id: draft.id, expectedHead: firstActive.version! } };
  await expect(w.owner.call(initiativeGenerate, { ...input, update: { ...input.update, expectedHead: "9".repeat(64) } })).rejects.toThrow();
  const next = await w.draft(input);
  await expect(w.owner.call(initiativeGenerate, { ...input, key: "conflict" })).rejects.toThrow();
  await w.review(next);
  const active = await w.phase("active", input.key);
  expect(active.previousVersion).toBe(firstActive.version!);
  expect(active.version).not.toBe(firstActive.version);
  expect((await w.owner.call(initiativeGeneration, { key: request.key })).current).toBe(false);
  await expect(w.owner.call(initiativeDataset, { id: draft.id, digest: draft.digest! })).rejects.toThrow();
  await expect(w.owner.call(initiativeRestore, { key: input.key, version: firstActive.version! })).rejects.toThrow();
  await w.owner.call(initiativeRestore, { key: input.key, version: active.version! });
  const restored = await w.phase("restored", input.key);
  expect(restored.receipt).toContain(firstActive.version!);
  expect(String((await w.owner.call(appGet, { id: draft.id })).head)).toBe(firstActive.version!);
  expect((await w.owner.call(initiativeDataset, { id: draft.id, digest: draft.digest! })).rows).toEqual([]);
  expect(w.calls.filter((a) => a === "app.publish")).toHaveLength(2);
  expect(w.calls.filter((a) => a === "app.activate")).toHaveLength(1);
}, 60_000);

test("a real registered workflow runs a reviewed pure aggregate without trigger, data or effect grants", async () => {
  const w = await world({ generate: async () => ({ ...blueprint, aggregate: "mean" }) });
  const item = await w.draft({ ...request, kind: "workflow" });
  const preview = await w.owner.call(initiativePreview, { key: item.key });
  expect(preview.files["workflows/analyze.ts"]).toContain("counts.length");
  expect(preview.files["workflows/analyze.ts"]).not.toContain("call(");
  await w.review(item);
  const pending = await w.phase("approval");
  await w.owner.call(appApprove, { id: item.id, version: pending.version!, expectedHead: null, approve: true });
  const active = await w.phase("active");
  const detail = await w.owner.call(appGet, { id: item.id });
  expect(detail.triggers).toEqual([]);
  expect(detail.policy.capabilities.workflows).toBe(true);
  expect(preview.permissions).toEqual(["initiative.dataset", "workflows"]);
  const id = detail.workflowBindings.analyze!.workflowId;
  expect(active.receipt).toContain(id);
  await expect(w.owner.call(appWorkflowStart, {
    id: item.id, workflow: "analyze", expectedHead: "0".repeat(64), args: { counts: [2,3,10] },
  })).rejects.toThrow();
  const start = await w.owner.call(appWorkflowStart, {
    id: item.id, workflow: "analyze", expectedHead: active.version!, expectedGeneration: detail.generation, args: { counts:[2,3,10] },
  });
  const result = await w.owner.call(workflowWait, { run: start.run, timeoutMs: 10_000, includeResult: true });
  expect(result.outcome).toMatchObject({ status: "done", result: { groups: 3, value: 5 } });
}, 60_000);

test("missing and unacceptable source results produce a single actionable block and no synthetic records", async () => {
  const w = await world({ generate: async (_, b) =>
    b.kind === "report" ? { unavailable: "No access" } : { ...blueprint, source: "forbidden" } });
  for (const kind of ["app", "report"] as const) {
    const input = { ...request, key: kind, kind };
    await w.owner.call(initiativeGenerate, input);
    const blocked = await w.phase("blocked", kind);
    expect(blocked.reason).toBeTruthy();
    expect(blocked.receipt).toBeUndefined();
    expect((await w.owner.call(initiativeGenerate, input)).phase).toBe("blocked");
    await expect(w.owner.call(initiativePreview, { key: kind })).rejects.toThrow();
  }
  expect(w.calls).toEqual([]);
  expect((await w.host.records.read()).filter((r) => r.type === "initiative.attention")).toHaveLength(2);
}, 30_000);

test("revocation during generation drops the response and never stages or publishes it", async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<Blueprint>();
  let allowed = true;
  const w = await world({ authorize: () => allowed, generate: async () => { started.resolve(); return finish.promise } });
  await w.owner.call(initiativeGenerate, request);
  await started.promise;
  allowed = false;
  finish.resolve(blueprint);
  await eventually(async () => (await w.host.records.read()).some((r) =>
    r.type === "initiative.generation-changed" && (r.data as Generation).phase === "blocked"));
  await expect(w.owner.call(initiativeGeneration, { key: request.key })).rejects.toThrow();
  allowed = true;
  await expect(w.owner.call(initiativePreview, { key: request.key })).rejects.toThrow();
  expect((await w.phase("blocked")).digest).toBeUndefined();
  expect(w.calls).toEqual([]);
}, 30_000);

test("decline, removal and competing user versions never produce an activation receipt", async () => {
  const w = await world({ generate: async () => blueprint });
  const item = await w.draft();
  await w.owner.call(initiativeReview, { key:item.key, digest:item.digest!, allow:false });
  await expect(w.owner.call(initiativeReview, { key:item.key, digest:item.digest!, allow:true })).rejects.toThrow();
  expect(w.calls).toEqual([]);
  const overlap = await w.draft({ ...request, key: "another" });
  const stranger = await w.owner.call(appPublish, { id:overlap.id, html:"<h1>User draft</h1>", expectedHead:null });
  await w.review(overlap);
  expect((await w.phase("blocked", overlap.key)).receipt).toBeUndefined();
  expect((await w.owner.call(appGet,{id:overlap.id})).head).toBe(stranger.version);
  const removed = await w.draft({ ...request, key: "removed" });
  await w.owner.call(appPublish, { id: removed.id, html:"<h1>Removed app</h1>", expectedHead:null });
  await w.owner.call(appRemove, { id: removed.id });
  await w.review(removed);
  expect((await w.phase("blocked", removed.key)).receipt).toBeUndefined();
  expect(w.calls.filter((name) => name === "app.publish")).toHaveLength(0);
}, 30_000);


test("live scoped data is never embedded, an unverified activation rechecks without republishing", async () => {
  let available = true;
  let duringRead: (() => Promise<void>) | undefined;
  const secret = "PRIVATE source row 451635";
  let status = "new";
  const w = await world({
    generate: async () => ({ ...blueprint, source: "board" }),
    sources: [{
      id: "board", title: "Рабочая доска", fields: ["subject", "status", "private"],
      async read(s) {
        expect(s).toEqual(alice);
        if (!available) throw new Error("transport timeout");
        await duringRead?.();
        return Array.from({ length: 501 }, (_, i) => ({ subject: secret, status, private: "excluded " + i }));
      },
    }],
    audience: async (s) => [s.user],
  });
  const draft = await w.draft();
  const preview = await w.owner.call(initiativePreview, { key: request.key });
  expect(preview.rows).toBe(501);
  expect(preview.audience).toEqual([alice.user]);
  expect(JSON.stringify(preview)).not.toContain(secret);
  await w.review(draft);
  const pending = await w.phase("approval");
  available = false;
  await w.owner.call(appApprove, { id: draft.id, version: pending.version!, expectedHead:null, approve:true });
  const blocked = await w.phase("blocked");
  expect(blocked.receipt).toBeUndefined();
  expect(blocked.reason).toContain("Источник");
  const stages = (await w.host.records.read()).filter((e) => e.type === "initiative.generation-changed");
  const target = stages.at(-1)!.seq;
  await eventually(async () => (await w.host.records.read()).some((e) => e.type === "timer.sleep.requested" &&
    (e.data as { key:string }).key.endsWith("/" + target + "/0")));
  available = true;
  await w.clock.advance(1001);
  await eventually(async () => (await w.owner.call(initiativeGeneration, { key: request.key })).phase === "active");
  const active = await w.phase("active");
  expect(active.receipt).toContain(pending.version!);
  const page = await w.owner.call(initiativeDataset, { id: draft.id, digest: draft.digest! });
  expect(page.rows).toHaveLength(500);
  expect(page.rows[0]).toEqual({ subject: secret, status:"new" });
  expect(page.truncated).toBe(true);
  expect(page).toMatchObject({ nextOffset: 500, total: 501 });
  const cursor = { id: draft.id, digest: draft.digest!, offset: page.nextOffset, snapshot: page.snapshot };
  const last = await w.owner.call(initiativeDataset, cursor);
  expect(last).toEqual({ rows: [{ subject: secret, status }], truncated: false, total: 501, snapshot: page.snapshot });
  await expect(w.owner.call(initiativeDataset, { ...cursor, snapshot: undefined })).rejects.toThrow();
  status = "changed";
  await expect(w.owner.call(initiativeDataset, cursor)).rejects.toThrow();
  status = "new";
  expect(w.calls.filter((a) => a === "app.publish")).toHaveLength(1);
  const events = await w.host.records.read();
  expect(JSON.stringify(events)).not.toContain(secret);
  expect(events.filter((e) => e.type === "initiative.attention").map((e) => (e.data as {open:boolean}).open))
    .toEqual([true, false]);
  duringRead = async () => { await w.owner.call(appRemove, { id: draft.id }) };
  await expect(w.owner.call(initiativeDataset, { id: draft.id, digest: draft.digest! })).rejects.toThrow();
}, 40_000);

test("projection filters ISO and Unix dates and sorts the entire source before limiting transport", () => {
  const now = Date.parse("2026-12-17T00:00:00Z");
  const source = { id: blueprint.source, fields: ["subject", "status"], title: "Test" };
  const rows: {subject: string; status: number | string}[] =
    Array.from({length: 2732}, (_, i) => ({ subject: String(2732 - i), status: "2020-01-01" }));
  rows.at(-1)!.status = "2026-12-16T19:00:00+03:00";
  rows.at(-2)!.status = now - 60;
  expect(project({ ...blueprint, filters: [{ field: "status", op: "lastDays", value: 1 }] }, source, rows, now))
    .toEqual({rows: [rows.at(-1)!, rows.at(-2)!], truncated: false});
  const first = project(blueprint, source, rows, now);
  expect(first.total).toBe(2732);
  expect(first.rows[0]).toEqual(rows.at(-1)!);
  expect(first.nextOffset).toBe(500);
  expect(project(blueprint, source, rows, now, { offset: first.nextOffset, snapshot: first.snapshot }).rows[0]!.subject).toBe("501");
  expect(() => project(blueprint, source, Array(20001).fill(rows[0]), now)).toThrow("safe report size");
});

test("the generation watchdog blocks an overdue build and rejects its late response", async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<Blueprint>();
  let calls = 0;
  const w = await world({ generate: async () => { calls++; started.resolve(); return finish.promise } });
  const input = { ...request, dueAt: 1_730_000_000_050 };
  await w.owner.call(initiativeGenerate, input);
  await started.promise;
  try {
    await eventually(async () => (await w.host.records.read()).some((e) => e.type === "timer.sleep.requested"));
    await w.clock.advance(51);
    const blocked = await w.phase("blocked");
    expect(blocked.reason).toContain("в срок");
  } finally {
    finish.resolve(blueprint);
  }
  expect((await w.owner.call(initiativeGenerate, input)).phase).toBe("blocked");
  expect(calls).toBe(1);
  await expect(w.owner.call(initiativePreview, { key: request.key })).rejects.toThrow();
  expect(w.calls).toEqual([]);
}, 30_000);


test("a private report reads fresh permitted fields without Apps or publication consent", async () => {
  let title = "Первое";
  const w = await world({
    generate: async () => ({ ...blueprint, source: "work", filters: [{ field: "status", op: "eq", value: "new" }] }),
    sources: [{
      id: "work", title: "Work", fields: ["subject", "status", "hidden"],
      read: () => [{ subject: title, status: "new", hidden: "не выбран" }, { subject: "Прошлое", status: "old", hidden: "private" }],
    }],
  });
  const draft = await w.draft({ ...request, kind: "report" });
  const ref = { key: draft.key, digest: draft.digest! };
  await expect(w.owner.call(initiativeReport, { ...ref, digest: "0".repeat(64) })).rejects.toThrow();
  expect(await w.owner.call(initiativeReport, ref)).toEqual({ rows:[{ subject:"Первое", status:"new" }], truncated:false });
  title = "Изменилось";
  expect((await w.owner.call(initiativeReport, ref)).rows[0]).toEqual({ subject:title, status:"new" });
  expect(w.calls).toEqual([]);
  expect((await w.host.records.read()).filter((e) => e.type === "initiative.attention")).toHaveLength(0);
  w.revoke();
  await expect(w.owner.call(initiativeReport, ref)).rejects.toThrow();
}, 30_000);
