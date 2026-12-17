import { action, DeniedError, type ActionDb, type Caller } from "@niwa-labs/niwa/core";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { timerSleepRequest, TimerSlept } from "@niwa-labs/niwa/timer/records";
import { Linked, Delivery, type Duty, type Scope, initiativeDelegate, initiativeRefresh } from "./records.ts";
import { get, check, submit, type Episode } from "./duty.ts";
import { read, id } from "./store.ts";

export interface Handoff {
  authorize(scope: Scope, duty: Duty): boolean;
  call(scope: Scope, op: "submit" | "get", duty: Duty, signal?: AbortSignal): Promise<Delivery>;
  intervalMs?: number;
}
export function installLinks(
  api: PluginApi,
  transport: Handoff,
  scope: (c: Caller, a: string, input: unknown) => Scope,
  notify: boolean,
  permit: (s: Scope, key: string, op: "delegate" | "refresh" | "read") => boolean,
) {
  api.declare(Linked);
  const interval = transport.intervalMs ?? 900000;
  if (!Number.isSafeInteger(interval) || interval < 1000) throw new Error("Invalid reconciliation interval");
  const terminal = (d: Delivery) => d.status === "done" || d.status === "cancelled";
  async function sync(db: ActionDb, s: Scope, item: Delivery, op: "get" | "submit", signal?: AbortSignal) {
    if (terminal(item)) return item;
    const { key, subject, expected, dueAt } = item;
    const duty = { key, subject, expected, ...(dueAt === undefined ? {} : { dueAt }) };
    let result: Delivery;
    try {
      if (!transport.authorize(s, duty)) throw new DeniedError("Handoff revoked");
      result = Delivery.parse(await transport.call(s, op, duty, signal));
      if (
        result.key !== key ||
        result.subject !== subject ||
        result.expected !== expected ||
        result.dueAt !== dueAt ||
        (result.status === "done" && !result.receipt)
      )
        throw new Error("Unverified remote result");
    } catch (error) {
      if (!(error instanceof DeniedError)) console.error("initiative: remote delivery lookup failed. Check the handoff transport and receipt.");
      return db.transaction((tx) => check(tx, s, { key, status: "unknown" }, notify, true));
    }
    if (!permit(s, key, "read") || !permit(s, key, op === "submit" ? "delegate" : "refresh") ||
        !transport.authorize(s, duty)) throw new DeniedError("Handoff revoked");
    return db.transaction((tx) => check(tx, s, { key, status: result.status, receipt: result.receipt }, notify, true));
  }
  api.action(
    action(initiativeDelegate, {
      world: "local",
      effect: "write",
      recovery: "do-not-repeat",
      run: async (d, ctx) => {
        const s = scope(ctx.caller, initiativeDelegate.name, d);
        if (!permit(s, d.key, "delegate") || !permit(s, d.key, "read") || !transport.authorize(s, d))
          throw new DeniedError("Handoff not authorized");
        // Reserve before crossing the transport boundary. A crash here leaves a get-only link.
        const { prior, item } = ctx.db.transaction((tx) => ({
          prior: read<Episode>(tx, id(s, "duty", d.key)),
          item: submit(tx, s, d, true),
        }));
        return prior ? item : sync(ctx.db, s, item, "submit", ctx.signal);
      },
    }),
  );
  api.action(
    action(initiativeRefresh, {
      world: "local",
      effect: "write",
      recovery: "repeat",
      run: async ({ key }, ctx) => {
        const s = scope(ctx.caller, initiativeRefresh.name, { key });
        if (!permit(s, key, "refresh") || !permit(s, key, "read")) throw new DeniedError("Handoff not authorized");
        const row = ctx.db.transaction((tx) => get(tx, s, key));
        if (!row.remote) throw new Error("Not a remote link");
        return sync(ctx.db, s, row.item, "get", ctx.signal);
      },
    }),
  );
  const prefix = "initiative-poll:";
  api.on(Linked, { id: "first-poll" }, async (d, ctx, row) => {
    if (d.status !== "pending") return;
    const first = ctx.db.transaction((tx) => read<Episode>(tx, id(d, "duty", d.key)));
    if (!first?.remote || terminal(first.item)) return;
    await ctx.call(timerSleepRequest, { at: row.at + interval, key: prefix + id(d, "duty", d.key) + ":0" });
  });
  api.on(TimerSlept, { id: "poll" }, async ({ key }, ctx) => {
    if (!key.startsWith(prefix)) return;
    const end = key.lastIndexOf(":"),
      token = key.slice(prefix.length, end),
      n = Number(key.slice(end + 1));
    if (!Number.isSafeInteger(n) || n < 0) return;
    const row = ctx.db.transaction((tx) => read<Episode>(tx, token));
    if (!row?.remote || terminal(row.item) || !permit(row.scope, row.item.key, "refresh") ||
      !permit(row.scope, row.item.key, "read")) return;
    const result = await sync(ctx.db, row.scope, row.item, "get");
    if (
      !terminal(result) &&
      transport.authorize(row.scope, {
        key: row.item.key,
        subject: row.item.subject,
        expected: row.item.expected,
        dueAt: row.item.dueAt,
      })
    )
      await ctx.call(timerSleepRequest, { at: ctx.now() + interval, key: prefix + token + ":" + (n + 1) });
  });
}
