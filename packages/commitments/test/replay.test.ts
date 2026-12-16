// A done or a cancel made again under its own operation, after the host stopped before it kept the
// answer, answers what the first call answered; only another operation meets a commitment that ended.

import { afterEach, expect, test } from "bun:test";

import { recordId } from "@niwa-labs/niwa/core";
import type { Action, ActionContext, Address, Caller, OperationId, StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { baseStack, createNiwa, tempHome } from "@niwa-labs/niwa/testing";

import { commitments } from "../src/index.ts";

const rin: Caller = { kind: "client", id: "session:rin", principal: { kind: "session", id: "rin" } } as unknown as Caller;
const bind = (caller: Caller): Address | undefined => (caller.kind === "client" && caller.principal?.kind === "session" ? { kind: "agent", id: String(caller.principal.id) } : undefined);

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** The actions of the plugin run against a real serving host's SQLite DB with explicit operation IDs. */
async function serve() {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(...baseStack().plugins, plugin("agents", () => {}), commitments({ messages: { bind } }));
  await host.serve();
  stops.push(async () => {
    await host.close();
    await home.cleanup();
  });

  const found = new Map<string, Action<any, any, any>>();
  const api = new Proxy({} as PluginApi, {
    get: (_target, name) => {
      if (name === "action") return (one: Action<any, any, any>) => void found.set(one.name, one);
      if (name === "db") return { ...host.db, migrate: () => undefined };
      return () => undefined;
    },
  });
  commitments({ messages: { bind } }).setup(api);

  const call = async (name: string, input: unknown, operation: string): Promise<{ id: string; status: string }> => {
    let ordinal = 0;
    const emitSync = () => {
      ordinal += 1;
      return { id: recordId(`${operation}/emit/${ordinal}`) } as StoredRecord;
    };
    const ctx = {
      operationId: operation as OperationId,
      caller: rin,
      db: {
        ...host.db,
        transaction: (fn: (tx: unknown) => unknown) =>
          host.db.transaction((inner) =>
            fn(
              Object.create(inner, {
                emit: { value: emitSync, enumerable: true },
                emitAll: { value: () => [], enumerable: true },
              }),
            ) as never,
          ),
      },
      emit: async () => emitSync(),
    } as unknown as ActionContext;
    const one = found.get(name);
    if (one === undefined) throw new Error(`no action ${name}`);
    return (await one.run(one.input.parse(input), ctx)) as { id: string; status: string };
  };
  return { call };
}

test("a done made again under its operation answers kept, and another operation finds it ended", async () => {
  const world = await serve();
  const made = await world.call("commitment.make", { text: "Send the notes", to: "rin" }, "op-make");
  expect(await world.call("commitment.done", { id: made.id }, "op-done")).toEqual({ id: made.id, status: "kept" });
  expect(await world.call("commitment.done", { id: made.id }, "op-done")).toEqual({ id: made.id, status: "kept" });
  await expect(world.call("commitment.done", { id: made.id }, "op-other")).rejects.toThrow(/kept/);
  await expect(world.call("commitment.cancel", { id: made.id }, "op-done")).rejects.toThrow(/kept/);
});

test("a cancel made again under its operation answers cancelled, and another operation finds it ended", async () => {
  const world = await serve();
  const made = await world.call("commitment.make", { text: "Send the notes", to: "rin" }, "op-make");
  expect(await world.call("commitment.cancel", { id: made.id }, "op-cancel")).toEqual({ id: made.id, status: "cancelled" });
  expect(await world.call("commitment.cancel", { id: made.id }, "op-cancel")).toEqual({ id: made.id, status: "cancelled" });
  await expect(world.call("commitment.cancel", { id: made.id }, "op-other")).rejects.toThrow(/cancelled/);
  await expect(world.call("commitment.done", { id: made.id }, "op-cancel")).rejects.toThrow(/cancelled/);
});
