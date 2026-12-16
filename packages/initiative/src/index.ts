import { installLinks, type Handoff } from "./links.ts";
import { action, actionName, type Address, DeniedError, type Caller, type StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import { TimerSlept, timerSleepRequest } from "@niwa-labs/niwa/timer/records";
import {
  Scope,
  Duty,
  Check,
  Fact,
  Changed,
  Attention,
  Observed,
  Reflected,
  Finding,
  Proposal,
  Key,
  initiativeInbox,
  initiativeSubmit,
  initiativeGet,
  initiativeCheck,
  initiativeView,
  initiativeDecide,
} from "./records.ts";
import { check, get, submit, type Episode } from "./duty.ts";
import { connections, observe, type Hypothesis } from "./observation.ts";
import { reflect, decide, type Reflection, type Rule } from "./reflection.ts";
import { migration, id, read, list } from "./store.ts";
export * from "./records.ts";
export * from "./apps.ts";

export type Signal = Scope &
  ({ duty: Duty; rule?: string; fact?: Fact } | { check: Check; onlyIfPresent?: boolean } | { fact: Fact });
import { allowed, installObserver, insights, acceptIdea, type Observer } from "./observer.ts";
export * from "./observer.ts";
export interface InitiativeOptions {
  observer?: Observer;
  resolve(caller: Caller, action: string): Scope | undefined;
  address?: (caller: Caller, scope: Scope) => Address | undefined;
  sources?: readonly { type: string; map(row: StoredRecord): Signal | undefined }[];
  rules?: readonly Rule[];
  modules?: Partial<Record<"duty" | "observation" | "reflection" | "attention", boolean>>;
  handoff?: Handoff;
  /** Read-only lookup in the host's authoritative receipt store. Reauthorize at lookup time. */
  inspect?: (scope: Scope, item: Duty) => Promise<string | undefined>;
  verify?: (scope: Scope, item: Duty, receipt: string) => boolean;
}
export function initiative(options: InitiativeOptions) {
  const enabled = (key: keyof NonNullable<InitiativeOptions["modules"]>) => options.modules?.[key] !== false;
  const scope = (caller: Caller, name: string) => {
    const s = options.resolve(caller, name);
    if (!s) throw new DeniedError("Initiative access denied");
    return Scope.parse(s);
  };
  const rules = new Map(options.rules?.map((r) => [Key.parse(r.key), r]));
  if (rules.size !== (options.rules?.length ?? 0)) throw new Error("Duplicate initiative rule");
  const write = { recovery: "repeat" as const, effect: "record" as const, world: "niwa" as const };
  const query = { ...write, effect: "read" as const };
  return plugin("initiative", (api) => {
    api.db.migrate([migration]);
    api.declare(Changed, Attention, Observed, Reflected);
    const observer = enabled("observation") ? options.observer : undefined;
    const collect =
      observer && installObserver(api, observer, enabled("attention"), enabled("reflection") && enabled("duty"));
    const visible = (s: Scope, row: Episode) =>
      !row.sources || (!!observer && row.sources.every((src) => allowed(observer, s, src)));
    const reconcile = (tx: import("./store.ts").Tx, s: Scope, c: Check) => {
      if (!visible(s, get(tx, s, c.key))) throw new DeniedError("Source unavailable");
      if (c.status === "done" && options.verify && !options.verify(s, get(tx, s, c.key).item, c.receipt ?? ""))
        throw new Error("Receipt rejected");
      return check(tx, s, c, enabled("attention"));
    };
    api.action(
      action(initiativeInbox, {
        ...query,
        run: async (input, ctx) => {
          const s = scope(ctx.caller, initiativeInbox.name);
          const caller = ctx.caller;
          if (caller.kind !== "client" || !caller.principal) throw new DeniedError("Viewer required");
          const to = options.address
            ? options.address(caller, s)
            : caller.principal.kind === "owner"
              ? { kind: "owner" as const }
              : undefined;
          if (!to) throw new DeniedError("No inbox binding");
          const page = await ctx.step(actionName("request.open"), { ...input, to, limit: 40 }, { as: caller.principal });
          return initiativeInbox.output.parse(page);
        },
      }),
    );
    api.action(
      action(initiativeView, {
        ...query,
        run: (_, ctx) => {
          const s = scope(ctx.caller, initiativeView.name);
          return ctx.db.transaction((tx) => {
            const episodes = enabled("duty") ? list<Episode>(tx, s, "duty").filter((e) => visible(s, e)) : [];
            const observations = enabled("observation")
              ? list<Hypothesis>(tx, s, "observation").filter(
                  (h) => !observer || h.sources.every((source) => allowed(observer, s, { source, topic: h.topic })),
                )
              : [];
            const extra = observer ? insights(tx, s, observer) : { findings: [], proposals: [] };
            return {
              items: episodes.map((e) => ({ ...e.item, updatedAt: e.updatedAt })),
              uncertain: episodes.filter((e) => e.uncertain).map((e) => e.item.key),
              delegated: episodes.filter((e) => e.remote).map((e) => e.item.key),
              connections: connections(observations),
              findings: [
                ...extra.findings,
                ...observations.filter((f) => !f.closed && (f.impact || f.sources.length > 1)).map((f) => Finding.parse(f)),
              ],
              proposals: enabled("reflection")
                ? [
                    ...extra.proposals,
                    ...list<Reflection>(tx, s, "rule")
                      .filter((r) => r.state === "proposed" && rules.get(r.rule)?.authorize(s))
                      .map((r) => Proposal.parse(r)),
                  ]
                : [],
            };
          });
        },
      }),
    );
    if (enabled("duty")) {
      if (options.handoff) installLinks(api, options.handoff, scope, enabled("attention"));
      api.action(
        action(initiativeSubmit, {
          ...write,
          run: (d, ctx) =>
            ctx.db.transaction((tx) => {
              const s = scope(ctx.caller, initiativeSubmit.name),
                existing = read<Episode>(tx, id(s, "duty", d.key));
              if (existing && !visible(s, existing)) throw new DeniedError("Source unavailable");
              return submit(tx, s, d);
            }),
        }),
      );
      api.action(
        action(initiativeGet, {
          ...query,
          run: ({ key }, ctx) =>
            ctx.db.transaction((tx) => {
              const s = scope(ctx.caller, initiativeGet.name),
                row = get(tx, s, key);
              if (!visible(s, row)) throw new DeniedError("Source unavailable");
              return row.item;
            }),
        }),
      );
      api.action(
        action(initiativeCheck, {
          ...write,
          run: (c, ctx) => ctx.db.transaction((tx) => reconcile(tx, scope(ctx.caller, initiativeCheck.name), c)),
        }),
      );
      api.on(Changed, { id: "schedule" }, async (d, ctx) => {
        if (d.status === "pending" && d.dueAt !== undefined)
          await ctx.call(timerSleepRequest, { key: id(d, "duty", d.key), at: d.dueAt });
      });
      api.on(TimerSlept, { id: "deadline" }, async ({ key }, ctx) => {
        if (!key.startsWith("initiative:")) return;
        const row = ctx.db.transaction((tx) => read<Episode>(tx, key));
        if (
          row?.remote ||
          row?.item?.dueAt === undefined ||
          row.item.dueAt > ctx.now() ||
          !["pending", "waiting"].includes(row.item.status)
        )
          return;
        const { item, scope: owner } = row;
        let result: Check = { key: item.key, status: "attention" };
        if (options.inspect) {
          try {
            const receipt = await options.inspect(owner, item);
            if (receipt !== undefined) {
              result = Check.parse({ key: item.key, status: "done", receipt });
              if (options.verify && !options.verify(owner, item, receipt)) result = { key: item.key, status: "unknown" };
            }
          } catch {
            result = { key: item.key, status: "unknown" };
          }
        }
        // A later receipt or cancellation wins even if inspection was in flight.
        ctx.db.transaction((tx) => check(tx, owner, result, enabled("attention")));
      });
      if (enabled("reflection"))
        api.action(
          action(initiativeDecide, {
            ...write,
            run: ({ rule, allow }, ctx) => {
              const s = scope(ctx.caller, initiativeDecide.name),
                r = rules.get(rule);
              if (!r && observer) return ctx.db.transaction((tx) => acceptIdea(tx, s, observer, rule, allow));
              if (!r) throw new Error("Unknown rule");
              return ctx.db.transaction((tx) => decide(tx, s, r, allow));
            },
          }),
        );
    }
    const sources = options.sources ?? [];
    if (sources.length > 32 || new Set(sources.map((src) => src.type)).size !== sources.length)
      throw new Error("Provide at most 32 distinct trusted initiative sources");
    const types = sources.map((src) => {
      const type = api.recordType(src.type);
      if (!type || src.type.startsWith("initiative.")) throw new Error("Invalid initiative source " + src.type);
      return type;
    });
    // Preserve journal order across creation, evidence and closure, including restart.
    const [first, ...rest] = types;
    if (first)
      api.on([first, ...rest], { id: "signals", from: "now" }, (_, ctx, row) => {
        const src = sources.find((source) => source.type === row.type);
        if (!src) return;
        const signal = src.map(row);
        if (!signal) return;
        const s = Scope.parse(signal);
        ctx.db.transaction((tx) => {
          if ("fact" in signal && signal.fact) {
            const f = Fact.parse(signal.fact);
            if (observer && !allowed(observer, s, { source: src.type, topic: f.topic })) return;
            if (enabled("observation")) {
              observe(tx, s, f, row.seq, src.type, enabled("attention"));
              collect?.(tx, s, f, src.type, row.seq, ctx.now());
            }
          }
          if (enabled("duty")) {
            if ("check" in signal) {
              if (signal.onlyIfPresent && !read(tx, id(s, "duty", signal.check.key))) return;
              reconcile(tx, s, Check.parse(signal.check));
            } else if ("duty" in signal) {
              const duty = Duty.parse(signal.duty);
              if (signal.rule !== undefined) {
                const rule = rules.get(signal.rule);
                if (!enabled("reflection") || !rule || !reflect(tx, s, rule, row, duty)) return;
              }
              submit(tx, s, duty);
            }
          }
        });
      });
  });
}
