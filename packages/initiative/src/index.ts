import { installGeneration } from "./generation.ts";
import type { GenerationOptions } from "./generator.ts";
import { installLinks, type Handoff } from "./links.ts";
import { action, actionName, type Address, DeniedError, type Caller, type StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import { installDeadlines } from "./deadline.ts";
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
import { migration, id, read, list, type Reader } from "./store.ts";
export * from "./records.ts";
export * from "./apps.ts";
export * from "./generator.ts";

export type Signal = Scope &
  ({ duty: Duty; rule?: string; fact?: Fact } | { check: Check; onlyIfPresent?: boolean } | { fact: Fact });
import { allowed, installObserver, insights, acceptIdea, type Observer } from "./observer.ts";
export * from "./observer.ts";
export type DutyOperation = "submit" | "check" | "read" | "delegate" | "refresh" | "signal";
export interface InitiativeOptions {
  observer?: Observer;
  generation?: GenerationOptions;
  resolve(caller: Caller, action: string, input?: unknown): Scope | undefined;
  address?: (caller: Caller, scope: Scope) => Address | undefined;
  sources?: readonly { type: string; map(row: StoredRecord): Signal | undefined }[];
  /** Reserve host-owned delivery keys and reauthorize reads independently of observer evidence. */
  authorizeDuty?: (scope: Scope, key: string, operation: DutyOperation) => boolean;
  rules?: readonly Rule[];
  modules?: Partial<Record<"duty" | "observation" | "reflection" | "attention", boolean>>;
  handoff?: Handoff;
  /** Read-only lookup in the host's authoritative receipt store. Reauthorize at lookup time. */
  inspect?: (scope: Scope, item: Duty) => Promise<string | undefined>;
  /** Delay between read-only receipt checks after an unresolved deadline. */
  recheckMs?: number;
  verify?: (scope: Scope, item: Duty, receipt: string) => boolean;
}
export function initiative(options: InitiativeOptions) {
  const enabled = (key: keyof NonNullable<InitiativeOptions["modules"]>) => options.modules?.[key] !== false;
  const scope = (caller: Caller, name: string, input?: unknown) => {
    const s = options.resolve(caller, name, input);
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
    const permit = (s: Scope, key: string, op: DutyOperation) =>
      !options.authorizeDuty || options.authorizeDuty(s, key, op) === true;
    const requireDuty = (s: Scope, key: string, op: DutyOperation) => {
      if (!permit(s, key, op)) throw new DeniedError("Delivery unavailable");
    };
    const collect =
      observer && installObserver(api, observer, enabled("attention"), enabled("reflection") && enabled("duty"), !!options.generation);
    const visible = (s: Scope, row: Episode) =>
      permit(s, row.item.key, "read") &&
      (!row.sources || (!!observer && row.sources.every((src) => allowed(observer, s, src))));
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
          const s = scope(ctx.caller, initiativeInbox.name, input);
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
    const projection = (tx: Reader, s: Scope) => {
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
    };
    const generation = options.generation && installGeneration(
      api, options.generation, scope, enabled("attention"), [
        ...(enabled("duty") ? [{
          id: "deliveries", title: "Поручения и подтверждённые результаты",
          fields: ["key", "subject", "expected", "status", "dueAt", "updatedAt", "receipt"],
          read: (s: Scope) => projection(api.db.client, s).items.map((item) => ({
            key: item.key, subject: item.subject, expected: item.expected, status: item.status,
            dueAt: item.dueAt ?? null, updatedAt: item.updatedAt ?? null, receipt: item.receipt ?? null,
          })),
        }] : []),
        ...(enabled("observation") ? [{
          id: "findings", title: "Наблюдения и подтверждённые связи",
          fields: ["topic", "conclusion", "impact", "evidenceCount"],
          read: (s: Scope) => projection(api.db.client, s).findings.map((item) => ({
            topic: item.topic, conclusion: item.conclusion ?? null, impact: "impact" in item ? item.impact ?? null : null,
            evidenceCount: item.evidence.length,
          })),
        }] : []),
      ],
      (s, basis) => !!observer && basis.every((source) => allowed(observer, s, source)),
    );
    api.action(
      action(initiativeView, {
        ...query,
        snapshotRead: true,
        run: async (input, ctx) => {
          const s = scope(ctx.caller, initiativeView.name, input);
          const generations = generation && await generation.view(ctx.db, s);
          const view = projection(ctx.db.client, s);
          return generations ? { ...view, generations } : view;
        },
      }),
    );
    if (enabled("duty")) {
      if (options.handoff) installLinks(api, options.handoff, scope, enabled("attention"), permit);
      api.action(
        action(initiativeSubmit, {
          ...write,
          run: (d, ctx) =>
            ctx.db.transaction((tx) => {
              const s = scope(ctx.caller, initiativeSubmit.name, d),
                existing = read<Episode>(tx, id(s, "duty", d.key));
              requireDuty(s, d.key, "submit");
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
              const s = scope(ctx.caller, initiativeGet.name, { key }),
                row = get(tx, s, key);
              if (!visible(s, row)) throw new DeniedError("Source unavailable");
              return row.item;
            }),
        }),
      );
      api.action(
        action(initiativeCheck, {
          ...write,
          run: (c, ctx) => ctx.db.transaction((tx) => {
            const s = scope(ctx.caller, initiativeCheck.name, c);
            requireDuty(s, c.key, "check");
            return reconcile(tx, s, c);
          }),
        }),
      );
      installDeadlines(api, options, visible, enabled("attention"));
      if (enabled("reflection"))
        api.action(
          action(initiativeDecide, {
            ...write,
            run: ({ rule, allow }, ctx) => {
              const s = scope(ctx.caller, initiativeDecide.name, { rule, allow }),
                r = rules.get(rule);
              if (!r && observer)
                return ctx.db.transaction((tx) =>
                  acceptIdea(tx, s, observer, rule, allow, generation?.fromProposal, (owner, key) => permit(owner, key, "submit")),
                );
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
              if (!permit(s, signal.check.key, "signal")) return;
              if (signal.onlyIfPresent && !read(tx, id(s, "duty", signal.check.key))) return;
              reconcile(tx, s, Check.parse(signal.check));
            } else if ("duty" in signal) {
              const duty = Duty.parse(signal.duty);
              if (!permit(s, duty.key, "signal")) return;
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
