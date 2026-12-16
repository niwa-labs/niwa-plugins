/**
 * Trusted product screen for `@niwa-labs/niwa-plan` (`plan.active`):
 * active plans ordered open-first, progress bar, revision diff against `rev - 1`, and version switcher.
 */

import { useCallback, useEffect, useState } from "react";
import {
  defineScreen,
  target,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
  type UiModuleBundle,
} from "@niwa-labs/niwa/ui";
import { Alert, Button, CopyValue, EmptyState, StateRing } from "@niwa-labs/niwa/ui-kit";

import type { PlanItem, PlanSummary, PlanView } from "../records.ts";
import {
  ITEM_LABEL,
  ITEM_RING,
  changeText,
  changesBetween,
  plansInOrder,
  progressOf,
  revisionOf,
  type ItemChange,
} from "./revisions.ts";

interface PlanScreenParams extends Record<string, unknown> {
  readonly of?: string;
  readonly rev?: number | string;
}

function ItemRow({ change }: { change: ItemChange }) {
  const { item } = change;
  return (
    <li
      data-slot="plan-item"
      data-change={change.kind}
      data-state={item.state}
      className="flex min-w-0 items-start gap-3 py-2"
    >
      <StateRing state={ITEM_RING[item.state]} label={ITEM_LABEL[item.state]} />
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className={change.kind === "removed" ? "text-sm line-through" : "text-sm"}>{item.text}</span>
        <span className="text-xs text-muted-foreground">{ITEM_LABEL[item.state]}</span>
        {item.note ? <span className="text-xs text-muted-foreground">{item.note}</span> : null}
        {change.kind !== "same" ? (
          <span className="text-xs text-muted-foreground">
            {change.kind === "changed"
              ? changeText(change)
              : change.kind === "added"
                ? "Добавлен в этой версии"
                : "Удалён в этой версии"}
          </span>
        ) : null}
      </div>
    </li>
  );
}

function PlanActiveScreen({ params }: ScreenComponentProps<PlanScreenParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [plans, setPlans] = useState<PlanSummary[]>([]);
  const [detail, setDetail] = useState<PlanView | null>(null);
  const [prevItems, setPrevItems] = useState<PlanItem[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await client.call<{ plans: PlanSummary[] }>("plan.list", { limit: 100 });
      const ordered = plansInOrder(list.plans ?? []);
      setPlans(ordered);

      const selectedOf = params.of ?? ordered[0]?.of;
      if (!selectedOf) {
        setDetail(null);
        setPrevItems(null);
        return;
      }

      const latest = await client.call<PlanView>("plan.get", { of: selectedOf, detail: "full", limit: 100 });
      const requestedRev = revisionOf(params.rev, latest.revisions) ?? latest.rev;
      const shown =
        requestedRev === latest.rev
          ? latest
          : await client.call<PlanView>("plan.get", { of: selectedOf, rev: requestedRev, detail: "full", limit: 100 });
      setDetail(shown);

      if (shown.rev > 1) {
        const earlier = await client.call<PlanView>("plan.get", {
          of: selectedOf,
          rev: shown.rev - 1,
          detail: "full",
          limit: 100,
        });
        setPrevItems(earlier.items);
      } else {
        setPrevItems(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [client, params.of, params.rev]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("plan", {
    onEvent: () => {
      void load();
    },
  });

  const selectedOf = params.of ?? plans[0]?.of;
  const progress = detail ? progressOf(detail.items) : null;
  const changes: ItemChange[] = detail
    ? prevItems !== null
      ? changesBetween(prevItems, detail.items)
      : detail.items.map((item) => ({ kind: "same", item }))
    : [];

  return (
    <div data-slot="plan-active" className="flex min-w-0 flex-col gap-4">
      <h2 className="text-base font-semibold">Планы</h2>
      {error ? <Alert>{error}</Alert> : null}
      {loading && plans.length === 0 ? (
        <p className="text-sm text-muted-foreground">Загружаем планы…</p>
      ) : plans.length === 0 ? (
        <EmptyState title="Планов пока нет">
          <p>Составьте план, чтобы отслеживать этапы и версии.</p>
        </EmptyState>
      ) : (
        <div className="flex min-w-0 flex-wrap gap-4">
          <nav aria-label="Список планов" className="flex min-w-0 flex-col gap-2" style={{ flex: "1 1 12rem" }}>
            <ul data-slot="plans" className="divide-y overflow-hidden rounded-lg border bg-card">
              {plans.map((p) => {
                const selected = p.of === selectedOf;
                return (
                  <li key={p.of} data-slot="plan-row" data-selected={selected}>
                    <button
                      type="button"
                      className={
                        selected
                          ? "block w-full bg-accent px-3 py-3 text-left"
                          : "block w-full px-3 py-3 text-left hover:bg-muted"
                      }
                      onClick={() => nav.navigate(target.screen("plan.active", { of: p.of }))}
                    >
                      <span className="block break-words text-sm font-medium">{p.goal || p.of}</span>
                      <span className="mt-0.5 flex flex-wrap gap-2 text-xs text-muted-foreground">
                        <span>Пунктов: {p.items}</span>
                        {p.open > 0 ? <span>Ждут решения: {p.open}</span> : null}
                        <span>v{p.rev}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

          {detail && progress ? (
            <article data-slot="plan-page" className="flex min-w-0 flex-col gap-3" style={{ flex: "3 1 24rem" }}>
              <header className="flex min-w-0 flex-col gap-1">
                <h3 className="break-words text-base font-semibold">{detail.goal || "План"}</h3>
                <div className="text-xs">
                  <CopyValue value={detail.of} />
                </div>
                <p className="text-xs text-muted-foreground">
                  Выполнено {progress.done} из {progress.total}
                  {progress.counts.open > 0 ? ` · Ждут решения ${String(progress.counts.open)}` : ""}
                  {progress.counts.dropped > 0 ? ` · Снято ${String(progress.counts.dropped)}` : ""}
                </p>
                {progress.total > 0 ? (
                  <div
                    role="progressbar"
                    aria-label="Ход выполнения плана"
                    aria-valuenow={progress.done}
                    aria-valuemin={0}
                    aria-valuemax={progress.total}
                    style={{
                      height: "0.4rem",
                      width: "min(100%, 16rem)",
                      background: "var(--muted)",
                      borderRadius: "0.25rem",
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        height: "100%",
                        width: `${(progress.done / progress.total) * 100}%`,
                        background: "var(--state-done)",
                      }}
                    />
                  </div>
                ) : null}
              </header>

              {changes.length === 0 ? (
                <p className="text-sm text-muted-foreground">В этой версии пока нет пунктов.</p>
              ) : (
                <ul data-slot="plan-items" className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
                  {changes.map((c) => (
                    <ItemRow key={`${c.kind}/${c.item.id}`} change={c} />
                  ))}
                </ul>
              )}

              <details data-slot="plan-revisions" className="space-y-1 text-xs">
                <summary className="cursor-pointer font-medium">
                  Версия {detail.rev} из {detail.revisions} · {new Date(detail.at).toLocaleString("ru")}
                </summary>
                <nav aria-label="Версии плана" className="flex flex-wrap items-center gap-1 pt-1">
                  {Array.from({ length: detail.revisions }, (_, idx) => idx + 1).map((num) => (
                    <Button
                      key={num}
                      size="sm"
                      variant={num === detail.rev ? "default" : "outline"}
                      onClick={() => nav.navigate(target.screen("plan.active", { of: detail.of, rev: num }))}
                    >
                      v{num}
                    </Button>
                  ))}
                </nav>
              </details>
            </article>
          ) : null}
        </div>
      )}
    </div>
  );
}

export const planActiveScreen = defineScreen<PlanScreenParams>({
  id: "plan.active",
  title: "Plans",
  layouts: ["full", "pane"],
  component: PlanActiveScreen,
});

export const uiModule: UiModuleBundle = {
  id: "plan",
  screens: {
    "plan.active": planActiveScreen,
  },
};

export default uiModule;
