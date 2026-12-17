import { record } from "@niwa-labs/niwa/core";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { TimerSlept, timerSleepRequest } from "@niwa-labs/niwa/timer/records";
import { z } from "zod";
import { Changed, Check, type Duty, type Scope } from "./records.ts";
import { check, type Episode } from "./duty.ts";
import { id, read, save } from "./store.ts";

const Recheck = record("initiative.receipt-scheduled", z.strictObject({ key: z.string(), at: z.int() }), {
  providerOnly: "initiative",
});
type Options = {
  inspect?: (scope: Scope, item: Duty) => Promise<string | undefined>;
  verify?: (scope: Scope, item: Duty, receipt: string) => boolean;
  recheckMs?: number;
};

export function installDeadlines(
  api: PluginApi, options: Options, visible: (scope: Scope, row: Episode) => boolean, notify: boolean,
) {
  const interval = z.int().min(1_000).max(86_400_000).parse(options.recheckMs ?? 900_000);
  api.declare(Recheck);
  api.on(Changed, { id: "schedule" }, async (d, ctx) => {
    if (d.status === "pending" && d.dueAt !== undefined)
      await ctx.call(timerSleepRequest, { key: id(d, "duty", d.key), at: d.dueAt });
  });
  api.on(Recheck, { id: "schedule-receipt" }, async (next, ctx) => {
    await ctx.call(timerSleepRequest, next);
  });
  api.on(TimerSlept, { id: "deadline" }, async ({ key }, ctx) => {
    const match = /^(initiative:[a-f0-9]{64})(?:\/receipt\/(\d+))?$/.exec(key);
    if (!match) return;
    const token = match[1]!;
    const row = read<Episode>(ctx.db.client, token);
    if (!row?.item || row.remote || row.item.dueAt === undefined || row.item.dueAt > ctx.now() ||
        !["pending","waiting","attention"].includes(row.item.status) || !visible(row.scope, row) ||
        token !== id(row.scope,"duty",row.item.key)) return;
    const { item, scope } = row;
    const reservation = id(scope, "inspection", item.key);
    const scheduled = read<string>(ctx.db.client, reservation);
    if (scheduled !== (match[2] ? key : undefined) || (match[2] && (!options.inspect || Number(match[2]) > ctx.now()))) return;
    const terms: Duty = { key: item.key, subject: item.subject, expected: item.expected, dueAt: item.dueAt };
    let result: Check = { key: item.key, status: "attention" };
    if (options.inspect) {
      try {
        const receipt = await options.inspect(scope, terms);
        if (receipt !== undefined) {
          result = Check.parse({ key: item.key, status: "done", receipt });
          if (options.verify && !options.verify(scope, terms, receipt)) result = { key: item.key, status: "unknown" };
        }
      } catch {
        console.error("initiative: receipt lookup failed. Check the verifier and its access to the delivery source.");
        result = { key: item.key, status: "unknown" };
      }
    }
    ctx.db.transaction((tx) => {
      // A newer reservation, revocation, cancellation or independent verified receipt wins.
      if (read<string>(tx, reservation) !== scheduled || !visible(scope, row)) return;
      const updated = check(tx, scope, result, notify);
      if (!options.inspect || updated.status !== "attention") return;
      const at = ctx.now() + interval;
      const next = token + "/receipt/" + at;
      const event = tx.emit(Recheck, { key: next, at });
      save(tx, scope, "inspection", item.key, next, event.seq);
    });
  });
}
