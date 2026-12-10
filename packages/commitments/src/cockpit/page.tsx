/** The commitments of the host, one card each: what was promised, by when, where it stands, and a cancel. */

import { useState } from "react";

import { useAction, useCall, useHost, useViewer } from "@niwa-labs/cockpit-sdk";
import { Button, CopyValue, StateRing } from "@niwa-labs/ui-kit";

import { commitmentCancel, commitmentList, type CommitmentItem } from "../actions.ts";
import { RING, STATUS_LABEL, canCancel, cancellable, commitmentsByStatus } from "./cards.ts";

const REFRESH = { refreshOn: { types: ["commitment.*"] } };

function CommitmentCard({ commitment }: { commitment: CommitmentItem }) {
  const cancel = useAction(commitmentCancel);
  const viewer = useViewer();
  return (
    <li data-slot="commitment-card" data-status={commitment.status} className="min-w-0" style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", alignItems: "start", gap: "0.3rem 0.75rem", paddingBlock: "0.6rem" }}>
      <StateRing state={RING[commitment.status]} label={STATUS_LABEL[commitment.status]} />
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-medium">{commitment.description}</p>
          <p className="desk-tools mt-1 text-xs text-muted-foreground">
            <span>{STATUS_LABEL[commitment.status]}</span>
            <span>Получатель {commitment.to}</span>
            {commitment.due === undefined ? <span>Без срока</span> : <time dateTime={new Date(commitment.due).toISOString()}>До {new Date(commitment.due).toLocaleString("ru")}</time>}
            {commitment.party === "owner" ? <span>От имени владельца</span> : null}
          </p>
        </div>
        {canCancel(commitment, viewer) ? (
          <Button variant="outline" size="sm" disabled={cancel.isPending} onClick={() => cancel.mutate({ id: commitment.id })}>
            Отменить
          </Button>
        ) : null}
      </div>
      <div className="desk-tools min-w-0 text-xs text-muted-foreground" style={{ gridColumn: 2 }}>
        <span>Автор {commitment.by.kind === "owner" ? "владелец" : [("harness" in commitment.by ? commitment.by.harness : undefined), ("id" in commitment.by ? commitment.by.id : undefined)].filter(Boolean).join("/") || commitment.by.kind}</span>
        <CopyValue value={commitment.id} />
        {cancel.isError ? <span role="alert" className="text-destructive">{cancel.error.message}</span> : null}
      </div>
    </li>
  );
}

function mergePages(first: readonly CommitmentItem[], extra: readonly CommitmentItem[]): CommitmentItem[] {
  const seen = new Set(first.map((item) => item.id));
  return [...first, ...extra.filter((item) => !seen.has(item.id))];
}

export function CommitmentsPage() {
  const host = useHost();
  const activeQuery = useCall(commitmentList, { activeOnly: true, limit: 100 }, REFRESH);
  const historyQuery = useCall(commitmentList, { activeOnly: false, limit: 100 }, REFRESH);
  const [extraActive, setExtraActive] = useState<{ items: CommitmentItem[]; nextCursor?: string }>({ items: [] });
  const [extraHistory, setExtraHistory] = useState<{ items: CommitmentItem[]; nextCursor?: string }>({ items: [] });
  const [loadingActive, setLoadingActive] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const activeItems = mergePages(activeQuery.data?.items ?? [], extraActive.items);
  const activeNextCursor = extraActive.items.length > 0 ? extraActive.nextCursor : activeQuery.data?.nextCursor;
  const { open } = commitmentsByStatus(activeItems);

  const historyRaw = mergePages(historyQuery.data?.items ?? [], extraHistory.items);
  const historyNextCursor = extraHistory.items.length > 0 ? extraHistory.nextCursor : historyQuery.data?.nextCursor;
  const history = historyRaw.filter((item) => !cancellable(item.status));

  const loadMoreActive = async (): Promise<void> => {
    if (activeNextCursor === undefined || loadingActive) return;
    setLoadingActive(true);
    try {
      const page = await host.call(commitmentList, { activeOnly: true, limit: 100, cursor: activeNextCursor });
      setExtraActive((prev) => ({ items: [...prev.items, ...page.items], nextCursor: page.nextCursor }));
    } finally {
      setLoadingActive(false);
    }
  };

  const loadMoreHistory = async (): Promise<void> => {
    if (historyNextCursor === undefined || loadingHistory) return;
    setLoadingHistory(true);
    try {
      const page = await host.call(commitmentList, { activeOnly: false, limit: 100, cursor: historyNextCursor });
      setExtraHistory((prev) => ({ items: [...prev.items, ...page.items], nextCursor: page.nextCursor }));
    } finally {
      setLoadingHistory(false);
    }
  };

  const list = (items: CommitmentItem[]) => (
    <ul data-slot="commitments" className="divide-y rounded-lg border bg-card px-3">
      {items.map((commitment) => <CommitmentCard key={commitment.id} commitment={commitment} />)}
    </ul>
  );
  return (
    <div className="desk-page">
      {activeQuery.isPending ? (
        <p className="text-sm text-muted-foreground">Загружаем обязательства…</p>
      ) : activeQuery.isError ? (
        <p role="alert" className="text-sm text-destructive">Не удалось загрузить обязательства. {activeQuery.error.message}</p>
      ) : (
        <>
          <section className="flex min-w-0 flex-col gap-2">
            <h3 className="text-sm font-semibold">Открытые обязательства</h3>
            {open.length ? list(open) : <p className="text-sm text-muted-foreground">Открытых обязательств нет.</p>}
            {activeNextCursor !== undefined ? (
              <div>
                <Button variant="outline" size="sm" disabled={loadingActive} onClick={() => void loadMoreActive()}>
                  {loadingActive ? "Загружаем…" : "Показать ещё"}
                </Button>
              </div>
            ) : null}
          </section>
          {historyQuery.isError ? (
            <p role="alert" className="text-xs text-destructive">Не удалось загрузить завершённые обязательства. {historyQuery.error.message}</p>
          ) : history.length > 0 || historyNextCursor !== undefined ? (
            <details className="flex min-w-0 flex-col gap-2">
              <summary className="cursor-pointer text-sm font-medium">Завершённые обязательства ({history.length}{historyNextCursor !== undefined ? "+" : ""})</summary>
              {history.length ? list(history) : null}
              {historyNextCursor !== undefined ? (
                <div className="pt-2">
                  <Button variant="outline" size="sm" disabled={loadingHistory} onClick={() => void loadMoreHistory()}>
                    {loadingHistory ? "Загружаем…" : "Показать ещё"}
                  </Button>
                </div>
              ) : null}
            </details>
          ) : null}
        </>
      )}
    </div>
  );
}
