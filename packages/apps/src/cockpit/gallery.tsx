/**
 * `/apps` gallery page for `@niwa-labs/apps`.
 *
 * Lists published apps with live updates on `app.*` records, All/Pinned filtering,
 * search, inline version history with one-click rollback (`app.activate`), and
 * inline remove confirmation with optional `purge`.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { EntityLink, PageLink, useAction, useCall, useHost, useViewer } from "@niwa-labs/cockpit-sdk";
import { Badge, Button, Input, Spinner, formatAgo } from "@niwa-labs/ui-kit";

import {
  appActivate,
  appGet,
  appList,
  appRemove,
  type AppId,
  type AppSummary,
  type AppVersion,
} from "../records.ts";
import {
  APP_LIST_REFRESH_TYPES,
  appCockpitHref,
  filterApps,
  formatBytes,
  pluralRu,
  recordAppId,
  shortVersion,
  type GalleryFilter,
} from "./protocol.ts";

const GALLERY_REFRESH = { refreshOn: { types: APP_LIST_REFRESH_TYPES } };
const PAGE_LIMIT = 100;

function AppVersionsPanel({ appId }: { appId: AppId }) {
  const viewer = useViewer();
  const queryClient = useQueryClient();
  const detail = useCall(
    appGet,
    { id: appId, versions: true, versionLimit: 20 },
    {
      refreshOn: {
        types: ["app.published", "app.activated"],
        where: (record) => recordAppId(record.data) === appId,
      },
    },
  );
  const activate = useAction(appActivate);
  const canActivate = viewer.can("app.activate");

  const handleActivate = (version: AppVersion) => {
    activate.mutate(
      { id: appId, version },
      {
        onSuccess: () => {
          void queryClient.invalidateQueries({ queryKey: ["niwa", "call"] });
        },
      },
    );
  };

  const versions = detail.data?.versions ?? [];

  return (
    <div
      data-slot="app-versions-panel"
      className="flex min-w-0 flex-col gap-2 rounded-md border bg-background p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-foreground">История версий</span>
        {detail.data?.versionsTruncated ? (
          <span className="text-muted-foreground">Показаны последние {versions.length}</span>
        ) : null}
      </div>
      {detail.isPending ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Spinner />
          <span>Загружаем версии…</span>
        </div>
      ) : detail.isError ? (
        <p role="alert" className="text-destructive">
          Не удалось загрузить версии. {detail.error.message}
        </p>
      ) : versions.length === 0 ? (
        <p className="text-muted-foreground">Сохранённых версий нет.</p>
      ) : (
        <ul className="divide-y">
          {versions.map((ver) => {
            const wfCount = Object.keys(ver.workflows).length;
            return (
              <li
                key={ver.version}
                data-slot="app-version-row"
                data-active={ver.active}
                className="flex min-w-0 flex-wrap items-start justify-between gap-2 py-2"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-mono font-medium text-foreground" title={ver.version}>
                      {shortVersion(ver.version)}
                    </span>
                    {ver.active ? <Badge variant="default">Активна</Badge> : null}
                    {wfCount > 0 ? (
                      <Badge variant="secondary">{pluralRu(wfCount, "сценарий", "сценария", "сценариев")}</Badge>
                    ) : null}
                    <span className="text-muted-foreground">
                      {pluralRu(ver.fileCount, "файл", "файла", "файлов")} · {formatBytes(ver.totalBytes)}
                    </span>
                    <time
                      className="text-muted-foreground tabular-nums"
                      dateTime={new Date(ver.createdAt).toISOString()}
                    >
                      {formatAgo(ver.createdAt, undefined, "ru")}
                    </time>
                  </div>
                  {ver.note ? <p className="text-muted-foreground break-words">{ver.note}</p> : null}
                  {ver.author ? (
                    <div className="flex items-center gap-1 text-muted-foreground">
                      <span>Автор:</span>
                      <EntityLink entity={{ kind: "session", id: ver.author }} short />
                    </div>
                  ) : null}
                </div>
                {!ver.active && canActivate ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={activate.isPending}
                    onClick={() => handleActivate(ver.version)}
                  >
                    {activate.isPending && activate.variables?.version === ver.version
                      ? "Переключаю…"
                      : "Активировать"}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {activate.isError ? (
        <p role="alert" className="text-destructive">
          Не удалось активировать версию. {activate.error.message}
        </p>
      ) : null}
    </div>
  );
}

function AppRemoveConfirm({
  app,
  onCancel,
}: {
  app: AppSummary;
  onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const remove = useAction(appRemove);
  const [purge, setPurge] = useState(false);

  const handleConfirm = () => {
    remove.mutate(
      { id: app.id, ...(purge ? { purge: true } : {}) },
      {
        onSuccess: () => {
          void queryClient.invalidateQueries({ queryKey: ["niwa", "call"] });
          onCancel();
        },
      },
    );
  };

  return (
    <div
      data-slot="app-remove-confirm"
      className="flex min-w-0 flex-col gap-2 rounded-md border bg-background p-3 text-xs"
    >
      <p className="font-medium text-foreground">
        Удалить приложение «{app.title}» из активных?
      </p>
      <label
        style={{
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          gap: "0.5rem",
          cursor: "pointer",
        }}
      >
        <input
          type="checkbox"
          checked={purge}
          onChange={(event) => setPurge(event.currentTarget.checked)}
        />
        <span>Также удалить файлы бандла и состояние kv (app:{app.id})</span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="destructive"
          size="xs"
          disabled={remove.isPending}
          onClick={handleConfirm}
        >
          {remove.isPending ? "Удаляю…" : purge ? "Удалить навсегда" : "Удалить"}
        </Button>
        <Button type="button" variant="outline" size="xs" disabled={remove.isPending} onClick={onCancel}>
          Отмена
        </Button>
      </div>
      {remove.isError ? (
        <p role="alert" className="text-destructive">
          Не удалось удалить приложение. {remove.error.message}
        </p>
      ) : null}
    </div>
  );
}

// A stable geometric mark keeps apps without a supplied icon distinguishable.
const marks = [
  "m2 8 10-5 10 5-10 5z M2 12l10 5 10-5 M2 16l10 5 10-5",
  "M4 20V9l8-5 8 5v11l-8-5z M12 4v11",
  "M4 12h16 M12 4v16 M6 6l12 12M6 18 18 6",
  "M3 9V4h5 M16 4h5v5 M3 15v5h5 M16 20h5v-5 M8 12h8 M12 8v8",
  "M3 12 12 3l9 9-9 9z M8 12l4-4 4 4-4 4z",
];

function AppMark({ app }: { app: AppSummary }) {
  const hash = Array.from(app.id).reduce((n, ch) => Math.imul(n ^ ch.charCodeAt(0), 16777619), 2166136261);
  const index = (hash >>> 0) % marks.length;
  return (
    <span aria-hidden="true" className="desk-app-mark">
      {app.icon || (
        <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round">
          <path d={marks[index]} />
        </svg>
      )}
    </span>
  );
}

function AppCard({ app }: { app: AppSummary }) {
  const viewer = useViewer();
  const [showVersions, setShowVersions] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const activeVersion = app.version ?? app.head;
  const href = appCockpitHref(app.id);

  return (
    <article
      data-slot="app-card"
      data-app-id={app.id}
      data-pinned={app.pinned}
      className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4 text-card-foreground"
    >
      <header className="flex min-w-0 items-start justify-between gap-2">
        <AppMark app={app} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <PageLink
              to={href}
              className="min-w-0 wrap-anywhere text-base font-semibold text-foreground hover:underline"
            >
              {app.title}
            </PageLink>
          </div>
          {app.title !== app.id ? (
            <span className="font-mono text-xs text-muted-foreground">{app.id}</span>
          ) : null}
        </div>
        {app.pinned ? <Badge>Закреплено</Badge> : null}
      </header>

      {app.description ? (
        <p className="text-sm text-muted-foreground break-words">{app.description}</p>
      ) : null}

      <div style={{ marginTop: "auto" }} className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {activeVersion ? (
          <Badge variant="outline" className="font-mono" title={activeVersion}>
            {shortVersion(activeVersion)}
          </Badge>
        ) : null}
        {app.workflowsCount > 0 ? (
          <Badge variant="secondary">
            {pluralRu(app.workflowsCount, "сценарий", "сценария", "сценариев")}
          </Badge>
        ) : null}
        {app.reportsCount > 0 ? (
          <Badge variant="destructive">
            {pluralRu(app.reportsCount, "ошибка", "ошибки", "ошибок")}
          </Badge>
        ) : null}
        {app.author ? <EntityLink entity={{ kind: "session", id: app.author }} short /> : null}
        <time
          className="ml-auto tabular-nums"
          dateTime={new Date(app.updatedAt).toISOString()}
          title={new Date(app.updatedAt).toLocaleString("ru")}
        >
          {formatAgo(app.updatedAt, undefined, "ru")}
        </time>
      </div>

      <div className="desk-app-actions">
        <PageLink
          to={href}
          className="desk-primary inline-flex items-center rounded-md px-2.5 py-1 text-xs"
        >
          Открыть
        </PageLink>
        <a
          href={app.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center rounded-md border px-2.5 py-1 text-xs text-foreground"
          title="Открыть в новой вкладке"
          aria-label="Открыть в новой вкладке"
        >
          ↗
        </a>
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-expanded={showVersions}
          onClick={() => {
            setShowVersions((open) => !open);
            setConfirmRemove(false);
          }}
        >
          {app.versionsCount > 1 ? `Версии (${app.versionsCount})` : "Версии"}
        </Button>
        {viewer.can("app.remove") ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="ml-auto text-muted-foreground hover:text-destructive"
            aria-label={"Удалить приложение «" + app.title + "»"}
            title="Удалить приложение"
            aria-expanded={confirmRemove}
            onClick={() => {
              setConfirmRemove((open) => !open);
              setShowVersions(false);
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 6h18M9 6V3h6v3m-10 0 1 15h12l1-15m-9 4v7m4-7v7" />
            </svg>
          </Button>
        ) : null}
      </div>

      {showVersions ? <AppVersionsPanel appId={app.id} /> : null}
      {confirmRemove ? <AppRemoveConfirm app={app} onCancel={() => setConfirmRemove(false)} /> : null}
    </article>
  );
}

/** `/apps` page displaying published Niwa Apps. */
export function GalleryPage() {
  const host = useHost();
  const listed = useCall(appList, { limit: PAGE_LIMIT }, GALLERY_REFRESH);
  const [filter, setFilter] = useState<GalleryFilter>("all");
  const [query, setQuery] = useState("");
  const [extra, setExtra] = useState<{ apps: AppSummary[]; nextCursor?: string }>({ apps: [] });
  const [loadingMore, setLoadingMore] = useState(false);

  const firstPage = listed.data?.apps ?? [];
  const seen = new Set(firstPage.map((app) => app.id));
  const combined = [...firstPage, ...extra.apps.filter((app) => !seen.has(app.id))];
  const nextCursor = extra.apps.length > 0 ? extra.nextCursor : listed.data?.nextCursor;

  const pinnedCount = combined.filter((app) => app.pinned).length;
  const visible = filterApps(combined, filter, query);

  const loadMore = async (): Promise<void> => {
    if (nextCursor === undefined || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await host.call(appList, { limit: PAGE_LIMIT, cursor: nextCursor });
      setExtra((prev) => ({ apps: [...prev.apps, ...page.apps], nextCursor: page.nextCursor }));
    } finally {
      setLoadingMore(false);
    }
  };

  if (listed.isPending) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        <span>Загружаем приложения…</span>
      </div>
    );
  }

  if (listed.isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        Не удалось загрузить приложения. {listed.error.message}
      </p>
    );
  }

  if (combined.length === 0) {
    return (
      <section
        data-slot="apps-empty"
        className="desk-empty"
      >
        <h2 className="text-base font-semibold">Приложений пока нет</h2>
        <p className="text-sm text-muted-foreground">
          Любой подключённый агент может опубликовать интерактивное приложение вызовом{" "}
          <code className="font-mono">app.publish</code>. Вы также можете опубликовать бандл вручную
          через команду «Опубликовать приложение» выше.
        </p>
      </section>
    );
  }

  return (
    <div data-slot="apps-gallery-page" className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <div className="flex items-center gap-2" role="group" aria-label="Фильтр приложений">
          <Button
            type="button"
            variant={filter === "all" ? "default" : "outline"}
            size="sm"
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
          >
            Все ({combined.length})
          </Button>
          <Button
            type="button"
            variant={filter === "pinned" ? "default" : "outline"}
            size="sm"
            aria-pressed={filter === "pinned"}
            onClick={() => setFilter("pinned")}
          >
            Закреплённые ({pinnedCount})
          </Button>
        </div>

        {combined.length > 1 ? (
          <div className="nw-search">
            <Input
              type="search"
              aria-label="Поиск приложений"
              placeholder="Название, ID или автор"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          </div>
        ) : null}
      </div>

      {visible.length === 0 ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-card p-4 text-sm text-muted-foreground">
          <span>
            {filter === "pinned" && query.trim() === ""
              ? "Закреплённых приложений нет."
              : "Подходящих приложений не найдено."}
          </span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => {
              setFilter("all");
              setQuery("");
            }}
          >
            Сбросить фильтры
          </Button>
        </div>
      ) : (
        <div
          data-slot="apps-gallery"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(min(320px, 100%), 1fr))",
            gap: "0.85rem",
          }}
        >
          {visible.map((app) => (
            <AppCard key={app.id} app={app} />
          ))}
        </div>
      )}

      {nextCursor !== undefined ? (
        <div>
          <Button type="button" variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore ? "Загружаем…" : "Показать ещё"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
