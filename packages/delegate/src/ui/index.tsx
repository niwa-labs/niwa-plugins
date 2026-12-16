/**
 * Trusted product screen for `@niwa-labs/niwa-delegate` (`delegate.decisions`):
 * standing policy decisions, filtering by area/revoked, detail inspection, and owner revocation.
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
import { Alert, Button, Card, CopyValue, EmptyState } from "@niwa-labs/niwa/ui-kit";

import type { DecisionListItem } from "../records.ts";

interface DelegateParams extends Record<string, unknown> {
  readonly id?: string;
  readonly area?: string;
  readonly includeRevoked?: boolean | string;
}

const KIND_LABELS: Readonly<Record<string, string>> = {
  owner: "Владелец",
  agent: "Агент",
  judge: "Судья области",
};

function DelegateDecisionsScreen({ params }: ScreenComponentProps<DelegateParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [includeRevoked, setIncludeRevoked] = useState(
    params.includeRevoked === true || params.includeRevoked === "true",
  );
  const [items, setItems] = useState<DecisionListItem[]>([]);
  const [selected, setSelected] = useState<DecisionListItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.call<{ items: DecisionListItem[] }>("delegate.decision.list", {
        ...(params.area ? { area: params.area } : {}),
        includeRevoked,
        limit: 50,
      });
      setItems(res.items ?? []);
      if (params.id) {
        const detail = await client.call<{ items: DecisionListItem[] }>("delegate.decision.list", {
          id: params.id,
        });
        setSelected(detail.items?.[0] ?? null);
      } else {
        setSelected(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [client, includeRevoked, params.area, params.id]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("delegate", {
    onEvent: () => {
      void load();
    },
  });

  async function revoke(id: string) {
    setRevoking(true);
    setError(null);
    try {
      await client.call("delegate.revoke", { decision: id });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRevoking(false);
    }
  }

  return (
    <div data-slot="delegate-decisions" className="flex min-w-0 flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Делегированные решения</h2>
        <Button
          size="sm"
          variant={includeRevoked ? "default" : "outline"}
          onClick={() => setIncludeRevoked((v) => !v)}
        >
          {includeRevoked ? "Скрыть отозванные" : "Показать отозванные"}
        </Button>
      </header>

      {error ? <Alert>{error}</Alert> : null}
      {loading && items.length === 0 ? <p className="text-sm text-muted-foreground">Загружаем решения…</p> : null}

      {selected ? (
        <Card>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold">{selected.description}</h3>
              <p className="text-xs text-muted-foreground">
                Область: {selected.area} · {KIND_LABELS[selected.kind] ?? selected.kind}
                {selected.revoked ? " · отозвано" : " · действует"}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <CopyValue value={selected.id} />
              <Button
                size="sm"
                variant="outline"
                onClick={() => nav.navigate(target.entity("request", selected.request))}
              >
                Открыть запрос
              </Button>
              {!selected.revoked ? (
                <Button size="sm" variant="outline" disabled={revoking} onClick={() => void revoke(selected.id)}>
                  Отозвать
                </Button>
              ) : null}
            </div>
          </div>
          {selected.answer ? (
            <pre className="mt-2 overflow-x-auto rounded bg-muted/50 p-2 text-xs">
              {JSON.stringify(selected.answer, null, 2)}
            </pre>
          ) : null}
          {selected.revokedReason ? (
            <p className="mt-1 text-xs text-muted-foreground">Причина отзыва: {selected.revokedReason}</p>
          ) : null}
        </Card>
      ) : null}

      {!loading && items.length === 0 ? (
        <EmptyState title="Решений пока нет">
          <p>Постоянные решения владельца и делегированных судей появятся здесь.</p>
        </EmptyState>
      ) : (
        <ul className="divide-y rounded-lg border bg-card px-3">
          {items.map((item) => (
            <li key={item.id} data-slot="decision-row" className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  className="text-left text-sm font-medium hover:underline"
                  onClick={() => nav.navigate(target.screen("delegate.decisions", { id: item.id }))}
                >
                  {item.description}
                </button>
                <p className="text-xs text-muted-foreground">
                  {item.area} · {KIND_LABELS[item.kind] ?? item.kind}
                  {item.revoked ? " · отозвано" : ""}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <CopyValue value={item.id} />
                {!item.revoked ? (
                  <Button size="sm" variant="outline" disabled={revoking} onClick={() => void revoke(item.id)}>
                    Отозвать
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export const delegateDecisionsScreen = defineScreen<DelegateParams>({
  id: "delegate.decisions",
  title: "Delegated Decisions",
  layouts: ["full", "pane"],
  component: DelegateDecisionsScreen,
});

export const uiModule: UiModuleBundle = {
  id: "delegate",
  screens: {
    "delegate.decisions": delegateDecisionsScreen,
  },
};

export default uiModule;
