/**
 * Trusted product screen for `@niwa-labs/niwa-commitments` (`commitments.due`):
 * open commitments ordered by nearest deadline, mark done / cancel actions, and history.
 */

import { useCallback, useEffect, useState } from "react";
import {
  defineScreen,
  useLive,
  useNiwa,
  type ScreenComponentProps,
  type UiModuleBundle,
  type ViewerSummary,
} from "@niwa-labs/niwa/ui";
import { Alert, Button, CopyValue, EmptyState, StateRing } from "@niwa-labs/niwa/ui-kit";

import type { CommitmentItem } from "../actions.ts";
import { RING, STATUS_LABEL, canCancel, cancellable, commitmentsByStatus } from "./cards.ts";

interface CommitmentsParams extends Record<string, unknown> {
  readonly id?: string;
}

function CommitmentCard({
  commitment,
  viewer,
  highlighted,
  onChanged,
}: {
  commitment: CommitmentItem;
  viewer: ViewerSummary | null;
  highlighted?: boolean;
  onChanged: () => void;
}) {
  const client = useNiwa();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function markDone() {
    setBusy(true);
    setErr(null);
    try {
      await client.call("commitment.done", { id: commitment.id });
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function cancelCommitment() {
    setBusy(true);
    setErr(null);
    try {
      await client.call("commitment.cancel", { id: commitment.id });
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const allowDone = commitment.status === "open" || commitment.status === "due";
  const allowCancel = viewer !== null && canCancel(commitment, viewer);

  return (
    <li
      data-slot="commitment-card"
      data-status={commitment.status}
      data-highlighted={highlighted ? "true" : undefined}
      className="min-w-0"
      style={{
        display: "grid",
        gridTemplateColumns: "auto minmax(0, 1fr)",
        alignItems: "start",
        gap: "0.3rem 0.75rem",
        paddingBlock: "0.9rem",
      }}
    >
      <StateRing state={RING[commitment.status]} label={STATUS_LABEL[commitment.status]} />
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-medium">{commitment.description}</p>
          <p className="mt-1 flex flex-wrap gap-2 text-xs text-muted-foreground">
            <span>{STATUS_LABEL[commitment.status]}</span>
            <span>Получатель: {commitment.to}</span>
            {commitment.due === undefined ? (
              <span>Без срока</span>
            ) : (
              <time dateTime={new Date(commitment.due).toISOString()}>
                До {new Date(commitment.due).toLocaleString("ru")}
              </time>
            )}
            {commitment.party === "owner" ? <span>От имени владельца</span> : null}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {allowDone ? (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void markDone()}>
              Выполнено
            </Button>
          ) : null}
          {allowCancel ? (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void cancelCommitment()}>
              Отменить
            </Button>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" style={{ gridColumn: 2 }}>
        <span>
          Автор:{" "}
          {commitment.by.kind === "owner"
            ? "владелец"
            : ["harness" in commitment.by ? commitment.by.harness : undefined, "id" in commitment.by ? commitment.by.id : undefined]
                .filter(Boolean)
                .join("/") || commitment.by.kind}
        </span>
        <CopyValue value={commitment.id} />
        {err ? <span role="alert" className="text-destructive">{err}</span> : null}
      </div>
    </li>
  );
}

function CommitmentsScreen({ params }: ScreenComponentProps<CommitmentsParams>) {
  const client = useNiwa();
  const [viewer, setViewer] = useState<ViewerSummary | null>(null);
  const [activeItems, setActiveItems] = useState<CommitmentItem[]>([]);
  const [historyItems, setHistoryItems] = useState<CommitmentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [v, active, all] = await Promise.all([
        client.viewer().catch(() => null),
        client.call<{ items: CommitmentItem[] }>("commitment.list", { activeOnly: true, limit: 100 }),
        client.call<{ items: CommitmentItem[] }>("commitment.list", { activeOnly: false, limit: 100 }),
      ]);
      setViewer(v);
      setActiveItems(commitmentsByStatus(active.items ?? []).open);
      setHistoryItems((all.items ?? []).filter((item) => !cancellable(item.status)));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("commitments", {
    onEvent: () => {
      void load();
    },
  });

  return (
    <div data-slot="commitments-due" className="flex min-w-0 flex-col gap-4">
      <h2 className="text-base font-semibold">Обязательства</h2>
      {error ? <Alert>{error}</Alert> : null}
      {loading && activeItems.length === 0 ? (
        <p className="text-sm text-muted-foreground">Загружаем обязательства…</p>
      ) : (
        <>
          <section className="flex min-w-0 flex-col gap-2">
            <h3 className="text-sm font-semibold">Открытые ({activeItems.length})</h3>
            {activeItems.length === 0 ? (
              <EmptyState title="Открытых обязательств нет">
                <p>Обещания и задачи со сроком появятся здесь.</p>
              </EmptyState>
            ) : (
              <ul data-slot="commitments" className="divide-y rounded-lg border bg-card px-3">
                {activeItems.map((c) => (
                  <CommitmentCard
                    key={c.id}
                    commitment={c}
                    viewer={viewer}
                    highlighted={params.id === c.id}
                    onChanged={() => void load()}
                  />
                ))}
              </ul>
            )}
          </section>

          {historyItems.length > 0 ? (
            <details className="flex min-w-0 flex-col gap-2">
              <summary className="cursor-pointer text-sm font-medium">
                Завершённые обязательства ({historyItems.length})
              </summary>
              <ul className="divide-y rounded-lg border bg-card px-3">
                {historyItems.map((c) => (
                  <CommitmentCard
                    key={c.id}
                    commitment={c}
                    viewer={viewer}
                    highlighted={params.id === c.id}
                    onChanged={() => void load()}
                  />
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}
    </div>
  );
}

export const commitmentsDueScreen = defineScreen<CommitmentsParams>({
  id: "commitments.due",
  title: "Commitments",
  layouts: ["full", "pane"],
  component: CommitmentsScreen,
});

export const uiModule: UiModuleBundle = {
  id: "commitments",
  screens: {
    "commitments.due": commitmentsDueScreen,
  },
};

export default uiModule;
