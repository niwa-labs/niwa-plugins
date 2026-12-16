import { expect, test } from "bun:test";

import { CatchableError, NotSent, effectPossibleAfter, isCallTarget } from "@niwa-labs/niwa/core";
import type { Action, ActionContext, OperationId, StoredRecord } from "@niwa-labs/niwa/core";
import { createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import type { Plugin, PluginApi } from "@niwa-labs/niwa/plugin";

import { PlanRefusal, plan, planRevisionsTable, plansTable } from "../src/index.ts";
import { planGet, planList, planSet, planTarget } from "../src/records.ts";
import type { PlanItem } from "../src/records.ts";

const decide: PlanItem = { id: "shape", text: "Choose the storage shape", state: "open" };
const build: PlanItem = { id: "build", text: "Build the reader", state: "planned" };

async function withPlans(run: (niwa: ReturnType<typeof createNiwa>) => Promise<void>): Promise<void> {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path, clock: testClock(1_000_000) });
  try {
    niwa.use(plan());
    await niwa.serve();
    await run(niwa);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
}

test("each set is the next revision, and any revision can be read back", async () => {
  await withPlans(async (niwa) => {
    expect(await niwa.call(planSet, { of: "task-1", goal: "Ship the reader", items: [decide, build] })).toEqual({
      of: "task-1",
      rev: 1,
      revised: true,
    });
    const second = [{ ...decide, state: "done" as const, note: "one table" }, build];
    expect(await niwa.call(planSet, { of: "task-1", items: second })).toEqual({ of: "task-1", rev: 2, revised: true });

    const latest = await niwa.call(planGet, { of: "task-1" });
    expect(latest).toMatchObject({ of: "task-1", rev: 2, revisions: 2, items: second });
    expect(latest.goal).toBeUndefined();
    const first = await niwa.call(planGet, { of: "task-1", rev: 1 });
    expect(first).toMatchObject({ rev: 1, revisions: 2, goal: "Ship the reader", items: [decide, build] });
    expect(latest.at).toBe(1_000_000);
  });
});

test("a set equal to the latest revision writes nothing", async () => {
  await withPlans(async (niwa) => {
    await niwa.call(planSet, { of: "p", goal: "g", items: [build] });
    expect(await niwa.call(planSet, { of: "p", goal: "g", items: [build] })).toEqual({ of: "p", rev: 1, revised: false });
    const written = (await niwa.records.read()).filter((row) => row.type === "plan.revised");
    expect(written).toHaveLength(1);
    // A different goal over the same items is a revision.
    expect(await niwa.call(planSet, { of: "p", goal: "other", items: [build] })).toMatchObject({ rev: 2, revised: true });
  });
});

test("two sets at once are revisions 1 and 2, never the same number twice", async () => {
  await withPlans(async (niwa) => {
    const results = await Promise.all([
      niwa.call(planSet, { of: "race", items: [build] }),
      niwa.call(planSet, { of: "race", items: [decide] }),
    ]);
    expect(results.map((one) => one.rev).sort()).toEqual([1, 2]);
    const written = (await niwa.records.read()).filter((row) => row.type === "plan.revised");
    expect(written.map((row) => (row.data as { rev: number }).rev)).toEqual([1, 2]);
  });
});

test("expect refuses a set made on a revision that is no longer the latest", async () => {
  await withPlans(async (niwa) => {
    await expect(niwa.call(planSet, { of: "p", items: [build], expect: 3 })).rejects.toThrow(/revision 0/);
    await niwa.call(planSet, { of: "p", items: [build], expect: 0 });
    await niwa.call(planSet, { of: "p", items: [decide], expect: 1 });
    await expect(niwa.call(planSet, { of: "p", items: [build, decide], expect: 1 })).rejects.toThrow(/revision 2/);
    expect(await niwa.call(planGet, { of: "p" })).toMatchObject({ rev: 2, items: [decide] });
  });
});

test("a plan that does not exist, or a revision it never had, is refused", async () => {
  await withPlans(async (niwa) => {
    await expect(niwa.call(planGet, { of: "nothing" })).rejects.toThrow(/no plan/);
    await niwa.call(planSet, { of: "p", items: [] });
    await expect(niwa.call(planGet, { of: "p", rev: 2 })).rejects.toThrow(/no revision 2/);
  });
});

test("two items with one id are refused", async () => {
  await withPlans(async (niwa) => {
    await expect(niwa.call(planSet, { of: "p", items: [build, { ...decide, id: "build" }] })).rejects.toThrow(/used twice/);
  });
});

test("list shows each plan at its latest revision, and keeps those with a decision ahead", async () => {
  await withPlans(async (niwa) => {
    await niwa.call(planSet, { of: "a", goal: "A", items: [decide, build] });
    await niwa.call(planSet, { of: "b", items: [build] });
    await niwa.call(planSet, { of: "a", goal: "A", items: [{ ...decide, state: "done" }, build] });
    await niwa.call(planSet, { of: "c", items: [decide, { ...decide, id: "other" }] });

    const all = await niwa.call(planList, {});
    expect(all.plans).toEqual([
      { of: "a", rev: 2, goal: "A", items: 2, open: 0 },
      { of: "b", rev: 1, items: 1, open: 0 },
      { of: "c", rev: 1, items: 2, open: 2 },
    ]);
    const ahead = await niwa.call(planList, { open: true });
    expect(ahead.plans.map((one) => one.of)).toEqual(["c"]);
  });
});

test("the plan survives a restart of the host", async () => {
  const home = await tempHome();
  try {
    const first = createNiwa({ home: home.path });
    first.use(plan());
    await first.serve();
    await first.call(planSet, { of: "p", items: [build] });
    await first.close();

    const second = createNiwa({ home: home.path });
    second.use(plan());
    await second.serve();
    try {
      expect(await second.call(planSet, { of: "p", items: [decide] })).toMatchObject({ rev: 2 });
    } finally {
      await second.close();
    }
  } finally {
    await home.cleanup();
  }
});

/** The actions a plugin registers, read by running its setup against a recording api. */
function actionsOf(source: Plugin): Map<string, Action<any, any, any>> {
  const found = new Map<string, Action<any, any, any>>();
  const api = new Proxy({} as PluginApi, {
    get: (_target, name) => {
      if (name === "action") return (one: Action<any, any, any>) => void found.set(one.name, one);
      if (name === "db") return { migrate: () => undefined, open: false };
      return () => undefined;
    },
  });
  source.setup(api);
  return found;
}

test("setting a plan is a record of niwa's own, and reading is a read", () => {
  const actions = actionsOf(plan());
  const set = actions.get("plan.set");
  expect(set).toMatchObject({ effect: "record", world: "niwa", idempotent: true });
  expect(actions.get("plan.get")).toMatchObject({ effect: "read", world: "niwa" });
  expect(actions.get("plan.list")).toMatchObject({ effect: "read", world: "niwa" });
  expect(set?.target?.({ of: "task-1", items: [] })).toBe("task-1");
});

test("the target of a plan is one a grant can name, whatever the plan is of", () => {
  for (const of of ["task-1", "a b", "feature/x", "star*", "{id}@host:1"]) expect(isCallTarget(planTarget(of))).toBe(true);
  expect(planTarget("feature/x*")).toBe("feature%2Fx%2A");
});

test("a set equal to the latest revision still answers to expect", async () => {
  await withPlans(async (niwa) => {
    await niwa.call(planSet, { of: "p", items: [build] });
    await expect(niwa.call(planSet, { of: "p", items: [build], expect: 90 })).rejects.toThrow(/revision 1, not 90/);
    await expect(niwa.call(planSet, { of: "p", items: [build], expect: 0 })).rejects.toThrow(/revision 1, not 0/);
    expect(await niwa.call(planSet, { of: "p", items: [build], expect: 1 })).toEqual({ of: "p", rev: 1, revised: false });
  });
});

test("a stale write is refused and leaves the plan unchanged", async () => {
  await withPlans(async (niwa) => {
    await niwa.call(planSet, { of: "p", items: [build] });
    const stale = await niwa.call(planSet, { of: "p", items: [decide], expect: 0 }).catch((error: unknown) => error);
    expect(stale).toBeInstanceOf(PlanRefusal);
    expect(stale).toBeInstanceOf(CatchableError);
    expect(stale).toMatchObject({ code: "stale", effectPossible: false });
    expect(effectPossibleAfter(stale)).toBe(false);
    expect(await niwa.records.read({ types: ["plan.revised"] })).toHaveLength(1);
    expect(await niwa.call(planGet, { of: "p" })).toMatchObject({ rev: 1, items: [build] });
    expect(await niwa.call(planGet, { of: "nothing" }).catch((error: unknown) => error)).toMatchObject({ code: "unknown-plan" });
    expect(await niwa.call(planGet, { of: "p", rev: 9 }).catch((error: unknown) => error)).toMatchObject({ code: "unknown-revision" });
  });
});

test("a subject is read the way a grant names it, and text that cannot be encoded is refused", async () => {
  expect(planTarget(" p ")).toBe("p");
  expect(planTarget("  a b ")).toBe("a%20b");
  expect(() => planTarget("bad\ud800")).toThrow(/surrogate/);
  await withPlans(async (niwa) => {
    await expect(niwa.call(planSet, { of: "bad\udc00", items: [] })).rejects.toThrow(/surrogate/);
    await expect(niwa.call(planGet, { of: "\ud800x" })).rejects.toThrow(/surrogate/);
    await niwa.call(planSet, { of: "  spaced  ", items: [build] });
    expect(await niwa.call(planGet, { of: "spaced" })).toMatchObject({ of: "spaced", rev: 1 });
  });
});

/** Invoke plan actions directly against a serving host's SQLite DB with explicit operation IDs to test cut-off replay. */
async function withDirectReplay(
  run: (probe: {
    readonly emitted: Array<{ type: string; data: unknown }>;
    set(operation: string, input: Parameters<typeof planSet.input.parse>[0]): Promise<unknown>;
    get(input: Parameters<typeof planGet.input.parse>[0]): Promise<unknown>;
  }) => Promise<void>,
): Promise<void> {
  await withPlans(async (niwa) => {
    const found = new Map<string, Action<any, any, any>>();
    const emitted: Array<{ type: string; data: unknown }> = [];
    const api = new Proxy({} as PluginApi, {
      get: (_target, name) => {
        if (name === "action") return (one: Action<any, any, any>) => void found.set(one.name, one);
        if (name === "db") return { ...niwa.db, migrate: () => undefined };
        return () => undefined;
      },
    });
    plan().setup(api);
    const call = (name: string, input: unknown, operation: string): Promise<unknown> =>
      Promise.resolve(
        found.get(name)?.run(input, {
          operationId: operation as OperationId,
          caller: { kind: "host" },
          db: {
            ...niwa.db,
            transaction: (fn: (tx: unknown) => unknown) =>
              niwa.db.transaction((inner) =>
                fn(
                  Object.create(inner, {
                    emit: {
                      value: (type: { name: string }, data: unknown) => {
                        emitted.push({ type: type.name, data });
                        return {} as StoredRecord;
                      },
                      enumerable: true,
                    },
                    emitAll: { value: () => [], enumerable: true },
                  }),
                ) as never,
              ),
          },
          emit: async (type: { name: string }, data: unknown) => {
            emitted.push({ type: type.name, data });
            return {} as StoredRecord;
          },
        } as unknown as ActionContext),
      );
    await run({
      emitted,
      set: (operation, input) => call("plan.set", planSet.input.parse(input), operation),
      get: (input) => call("plan.get", planGet.input.parse(input), "op-get"),
    });
  });
}

test("a set made again finds the revision it wrote, after another writer revised the plan", async () => {
  await withDirectReplay(async (probe) => {
    expect(await probe.set("op-a", { of: "p", items: [build] })).toEqual({ of: "p", rev: 1, revised: true });
    // The call is made again at once: it is the same write, not a set that changes nothing.
    expect(await probe.set("op-a", { of: "p", items: [build] })).toEqual({ of: "p", rev: 1, revised: true });
    expect(await probe.set("op-b", { of: "p", items: [decide] })).toEqual({ of: "p", rev: 2, revised: true });
    // Made again after that, with and without the revision it was based on.
    expect(await probe.set("op-a", { of: "p", items: [build] })).toEqual({ of: "p", rev: 1, revised: true });
    expect(await probe.set("op-a", { of: "p", items: [build], expect: 0 })).toEqual({ of: "p", rev: 1, revised: true });
    expect(probe.emitted.filter((row) => row.type === "plan.revised")).toHaveLength(2);
  });
});

test("a revision number is unique per plan and revisions are read by their number", async () => {
  await withPlans(async (niwa) => {
    await niwa.call(planSet, { of: "p", items: [build] });
    await niwa.call(planSet, { of: "p", items: [build, decide] });
    await niwa.call(planSet, { of: "p", items: [decide] });

    // Primary key on (of, rev) rejects duplicate revision rows.
    expect(() =>
      niwa.db.client
        .insert(planRevisionsTable)
        .values({ of: "p", rev: 1, goal: null, itemsJson: JSON.stringify([decide]), at: 1_000_000 })
        .run(),
    ).toThrow();
    expect(niwa.db.client.select().from(plansTable).all()).toHaveLength(1);

    expect(await niwa.call(planGet, { of: "p" })).toMatchObject({ rev: 3, items: [decide], revisions: 3 });
    expect(await niwa.call(planGet, { of: "p", rev: 1 })).toMatchObject({ rev: 1, items: [build] });
    expect(await niwa.call(planGet, { of: "p", rev: 2 })).toMatchObject({ rev: 2, items: [build, decide] });
    await expect(niwa.call(planGet, { of: "p", rev: 9 })).rejects.toThrow(/no revision 9/);
    expect(await niwa.call(planList, {})).toEqual({ plans: [{ of: "p", rev: 3, items: 1, open: 1 }] });
  });
});

test("another plan's records are not read for this one", async () => {
  await withPlans(async (niwa) => {
    await niwa.call(planSet, { of: "a", items: [build] });
    await niwa.call(planSet, { of: "b", items: [decide] });
    expect(await niwa.call(planGet, { of: "a" })).toMatchObject({ rev: 1, revisions: 1, items: [build] });
    await expect(niwa.call(planGet, { of: "c" })).rejects.toThrow(/no plan/);
  });
});

test("with no database open, the actions say so instead of showing no plans", async () => {
  const found = actionsOf(plan());
  const run = (name: string, input: unknown) => Promise.resolve(found.get(name)?.run(input, { operationId: "op" as OperationId } as unknown as ActionContext));
  for (const [name, input] of [
    ["plan.list", {}],
    ["plan.get", { of: "p" }],
    ["plan.set", { of: "p", items: [] }],
  ] as const) {
    const error = await run(name, input).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(NotSent);
    expect(error).toMatchObject({ message: expect.stringContaining("not serving") });
  }
});

test("two writers of the same expected revision cannot both commit", async () => {
  await withPlans(async niwa => {
    const results = await Promise.allSettled([build, decide].map(item =>
      niwa.call(planSet, { of: "shared", expect: 0, items: [item] })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await niwa.call(planGet, { of: "shared" })).toMatchObject({ rev: 1, revisions: 1 });
  });
});

test("an unchanged plan returns its original revision after another writer revises it", async () => {
  await withDirectReplay(async (probe) => {
    await probe.set("create", { of: "p", items: [build] });
    const first = await probe.set("equal", { of: "p", items: [build] });
    await probe.set("change", { of: "p", items: [decide] });
    expect(await probe.set("equal", { of: "p", items: [build] })).toEqual(first);
    expect(await probe.get({ of: "p" })).toMatchObject({ rev: 2 });
  });
});

test("plan.list fixes open=false, sorts newest-first (at DESC, of ASC), previews long goal, and paginates", async () => {
  const home = await tempHome();
  const clock = testClock(1_000_000);
  const niwa = createNiwa({ home: home.path, clock });
  try {
    niwa.use(plan());
    await niwa.serve();

    const longGoal = "G".repeat(300);
    await niwa.call(planSet, { of: "alpha", goal: longGoal, items: [build] });
    await clock.advance(1_000);
    await niwa.call(planSet, { of: "beta", items: [decide] });
    await clock.advance(1_000);
    await niwa.call(planSet, { of: "gamma", items: [{ ...build, state: "done" }] });
    // Same timestamp tie-break: of ASC ("delta" < "zeta")
    await clock.advance(1_000);
    await niwa.call(planSet, { of: "zeta", items: [decide] });
    await niwa.call(planSet, { of: "delta", items: [build] });

    const page1 = await niwa.call(planList, { limit: 3 });
    expect(page1.plans.map((p) => p.of)).toEqual(["delta", "zeta", "gamma"]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await niwa.call(planList, { limit: 3, cursor: page1.nextCursor });
    expect(page2.plans.map((p) => p.of)).toEqual(["beta", "alpha"]);
    expect(page2.hasMore).toBeUndefined();
    expect(page2.nextCursor).toBeUndefined();

    const alpha = page2.plans.find((p) => p.of === "alpha");
    expect(alpha?.goalTruncated).toBe(true);
    expect(Array.from(alpha!.goal!).length).toBeLessThanOrEqual(240);

    // open: true vs open: false vs undefined
    expect((await niwa.call(planList, { open: true })).plans.map((p) => p.of)).toEqual(["zeta", "beta"]);
    expect((await niwa.call(planList, { open: false })).plans.map((p) => p.of)).toEqual(["delta", "gamma", "alpha"]);

    // Reject invalid/mismatched cursor and bad limits.
    await expect(niwa.call(planList, { cursor: page1.nextCursor, open: true })).rejects.toThrow();
    await expect(niwa.call(planList, { cursor: "invalid" })).rejects.toThrow();
    await expect(niwa.call(planList, { limit: 0 })).rejects.toThrow();
    await expect(niwa.call(planList, { limit: 101 })).rejects.toThrow();
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("plan.get pins rev across cursor pages, preserves document order, reports counts, and filters by state", async () => {
  await withPlans(async (niwa) => {
    const longNote = "N".repeat(300);
    const items: PlanItem[] = [
      { id: "i1", text: "First", state: "open", note: longNote },
      { id: "i2", text: "Second", state: "done" },
      { id: "i3", text: "Third", state: "dropped" },
      { id: "i4", text: "Fourth", state: "open" },
      { id: "i5", text: "Fifth", state: "planned" },
    ];
    await niwa.call(planSet, { of: "big", goal: "Big plan", items });

    const page1 = await niwa.call(planGet, { of: "big", limit: 2 });
    expect(page1.rev).toBe(1);
    expect(page1.openCount).toBe(2);
    expect(page1.doneCount).toBe(1);
    expect(page1.droppedCount).toBe(1);
    expect(page1.items.map((i) => i.id)).toEqual(["i1", "i2"]);
    expect(page1.items[0]?.noteTruncated).toBe(true);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    // Write rev 2 while caller is paging rev 1: cursor stays pinned to rev 1!
    await niwa.call(planSet, { of: "big", goal: "Revised", items: [{ id: "only", text: "Replaced", state: "done" }] });

    const page2 = await niwa.call(planGet, { of: "big", limit: 2, cursor: page1.nextCursor });
    expect(page2.rev).toBe(1);
    expect(page2.items.map((i) => i.id)).toEqual(["i3", "i4"]);
    expect(page2.hasMore).toBe(true);

    const page3 = await niwa.call(planGet, { of: "big", limit: 2, cursor: page2.nextCursor });
    expect(page3.rev).toBe(1);
    expect(page3.items.map((i) => i.id)).toEqual(["i5"]);
    expect(page3.hasMore).toBeUndefined();
    expect(page3.nextCursor).toBeUndefined();

    // Explicit rev mismatch with cursor is rejected.
    await expect(niwa.call(planGet, { of: "big", rev: 2, cursor: page1.nextCursor })).rejects.toThrow();

    // state filter + detail: "full"
    const openOnly = await niwa.call(planGet, { of: "big", rev: 1, state: "open", detail: "full" });
    expect(openOnly.items.map((i) => i.id)).toEqual(["i1", "i4"]);
    expect(openOnly.items[0]?.note).toBe(longNote);
    expect(openOnly.items[0]?.noteTruncated).toBeUndefined();
    expect(openOnly.openCount).toBe(2);
    expect(openOnly.doneCount).toBe(1);
    expect(openOnly.droppedCount).toBe(1);

    // Strict limits
    await expect(niwa.call(planGet, { of: "big", limit: 0 })).rejects.toThrow();
    await expect(niwa.call(planGet, { of: "big", limit: 101 })).rejects.toThrow();
  });
});

test("plan plugin declares its summary", () => {
  expect(plan().summary).toBe("Versioned plans, goals, and checklist items");
});
