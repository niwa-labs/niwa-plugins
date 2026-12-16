/**
 * Trusted `UI_MODULE` bundle for `@niwa-labs/niwa-apps` built strictly on `@niwa-labs/niwa/ui`
 * and `@niwa-labs/niwa/ui-kit` (zero legacy `@niwa-labs/cockpit-sdk`).
 *
 * Screens:
 * - `apps.gallery`: published Niwa Apps gallery with All/Pinned filter, search, version rollback, and removal.
 * - `apps.view`: owns `app` entity; renders thin trusted toolbar (versions, permissions/approval, errors drawer,
 *   explicit `<DiscussDraft>` for messaging the author) + sandboxed App Host `/a/<id>/?embed=1`.
 * - `apps.record`: record renderer for `app.published`, `app.activated`, `app.approved`, `app.reported`.
 */

import { useCallback, useEffect, useState } from "react";

import {
  DiscussDraft,
  defineScreen,
  target,
  useAction,
  useLive,
  useNavigation,
  useNiwa,
  type DiscussDraftInput,
  type ScreenComponentProps,
  type UiModuleBundle,
} from "@niwa-labs/niwa/ui";
import { Badge, Button, Input, Spinner, formatAgo } from "@niwa-labs/niwa/ui-kit";

import type { AppDetail, AppListOutput, AppSummary } from "../records.ts";

const APP_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const APP_VERSION_RE = /^[0-9a-f]{64}$/;

function shortDigest(digest: string | undefined): string {
  return digest ? digest.slice(0, 8) : "—";
}

function pluralRu(count: number, one: string, few: string, many: string): string {
  const mod100 = Math.abs(count) % 100;
  const mod10 = mod100 % 10;
  const word = mod100 >= 11 && mod100 <= 19 ? many : mod10 === 1 ? one : mod10 >= 2 && mod10 <= 4 ? few : many;
  return `${String(count)} ${word}`;
}

function GalleryScreen(_props: ScreenComponentProps<{ filter?: "all" | "pinned"; q?: string }>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [filter, setFilter] = useState<"all" | "pinned">("all");
  const [query, setQuery] = useState("");
  const [apps, setApps] = useState<readonly AppSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [purge, setPurge] = useState(false);

  const removeAction = useAction<{ id: string; purge?: boolean }, unknown>("app.remove");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.call<AppListOutput>("app.list", { limit: 100 });
      setApps(res.apps ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("apps.rows", {
    onEvent: () => {
      void load();
    },
  });

  const q = query.trim().toLowerCase();
  const visible = apps.filter((app) => {
    if (filter === "pinned" && !app.pinned) return false;
    if (q !== "") {
      const hay = `${app.title} ${app.id} ${app.description ?? ""} ${app.author ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const pinnedCount = apps.filter((a) => a.pinned).length;

  if (loading && apps.length === 0) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Spinner />
        <span>Загружаем приложения…</span>
      </div>
    );
  }

  if (error !== null) {
    return (
      <div role="alert" className="p-4 text-sm text-destructive">
        Не удалось загрузить приложения: {error}
      </div>
    );
  }

  return (
    <section data-slot="apps-gallery-screen" className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant={filter === "all" ? "default" : "outline"}
          onClick={() => setFilter("all")}
        >
          Все ({apps.length})
        </Button>
        <Button
          type="button"
          size="sm"
          variant={filter === "pinned" ? "default" : "outline"}
          onClick={() => setFilter("pinned")}
        >
          Закреплённые ({pinnedCount})
        </Button>
        {apps.length > 1 ? (
          <Input
            type="search"
            aria-label="Поиск приложений"
            placeholder="Название, ID или автор"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            className="max-w-xs"
          />
        ) : null}
      </div>

      {visible.length === 0 ? (
        <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground">
          {apps.length === 0
            ? "Приложений пока нет. Опубликуйте одиночный HTML или бандл через app.publish."
            : "Подходящих приложений не найдено."}
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(min(320px, 100%), 1fr))",
            gap: "0.85rem",
          }}
        >
          {visible.map((app) => (
            <article
              key={app.id}
              data-slot="app-card"
              data-app-id={app.id}
              className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4 text-card-foreground"
            >
              <header className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <button
                    type="button"
                    className="text-left text-base font-semibold text-foreground hover:underline"
                    onClick={() => nav.navigate(target.app(app.id))}
                  >
                    {app.title}
                  </button>
                  {app.title !== app.id ? (
                    <div className="font-mono text-xs text-muted-foreground">{app.id}</div>
                  ) : null}
                </div>
                {app.pinned ? <Badge>Закреплено</Badge> : null}
              </header>

              {app.description ? <p className="text-sm text-muted-foreground">{app.description}</p> : null}

              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <Badge variant="outline" className="font-mono">
                  gen {app.generation} · {shortDigest(app.version ?? app.head)}
                </Badge>
                {app.workflowsCount > 0 ? (
                  <Badge variant="secondary">
                    {pluralRu(app.workflowsCount, "сценарий", "сценария", "сценариев")}
                  </Badge>
                ) : null}
                {(app.pendingApprovalCount ?? 0) > 0 ? (
                  <Badge variant="destructive">Ждёт одобрения</Badge>
                ) : null}
                {app.reportsCount > 0 ? (
                  <Badge variant="destructive">
                    {pluralRu(app.reportsCount, "ошибка", "ошибки", "ошибок")}
                  </Badge>
                ) : null}
                <time className="ml-auto tabular-nums">{formatAgo(app.updatedAt, undefined, "ru")}</time>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="xs" onClick={() => nav.navigate(target.app(app.id))}>
                  Открыть
                </Button>
                <a
                  href={app.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center rounded-md border px-2 py-1 text-xs text-foreground hover:underline"
                >
                  Отдельно ↗
                </a>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="ml-auto text-muted-foreground hover:text-destructive"
                  onClick={() => {
                    setConfirmRemoveId(confirmRemoveId === app.id ? null : app.id);
                    setPurge(false);
                  }}
                >
                  Удалить
                </Button>
              </div>

              {confirmRemoveId === app.id ? (
                <div className="flex flex-col gap-2 rounded-md border bg-background p-3 text-xs">
                  <p>Удалить «{app.title}» из активных?</p>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={purge}
                      onChange={(e) => setPurge(e.currentTarget.checked)}
                    />
                    <span>Очистить файлы и KV (app:{app.id})</span>
                  </label>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="destructive"
                      disabled={removeAction.pending}
                      onClick={() => {
                        void removeAction.call({ id: app.id, ...(purge ? { purge: true } : {}) }).then(() => {
                          setConfirmRemoveId(null);
                          void load();
                        });
                      }}
                    >
                      {purge ? "Удалить навсегда" : "Удалить"}
                    </Button>
                    <Button type="button" size="xs" variant="outline" onClick={() => setConfirmRemoveId(null)}>
                      Отмена
                    </Button>
                  </div>
                </div>
              ) : null}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function AppViewScreen({ params }: ScreenComponentProps<{ id: string; digest?: string; section?: string; path?: string }>) {
  const client = useNiwa();
  const nav = useNavigation();
  const validId = typeof params.id === "string" && APP_ID_RE.test(params.id) ? params.id : null;

  const [detail, setDetail] = useState<AppDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showErrors, setShowErrors] = useState(params.section === "errors");
  const [discussOpen, setDiscussOpen] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  const activateAction = useAction<{ id: string; version: string }, unknown>("app.activate");
  const approveAction = useAction<{ id: string; version: string; approve?: boolean }, unknown>("app.approve");

  const load = useCallback(async () => {
    if (validId === null) return;
    setLoading(true);
    setError(null);
    try {
      const res = await client.call<AppDetail>("app.get", {
        id: validId,
        versions: true,
        versionLimit: 30,
        includeReports: true,
        reportLimit: 30,
      });
      setDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, validId]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("apps.rows", {
    onEvent: () => {
      void load();
    },
  });

  // Receive trusted navigation/discuss events from the embedded standalone host page.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; target?: string } | null;
      if (data?.type === "niwa:app-navigate" && typeof data.target === "string") {
        nav.navigate(data.target);
      } else if (data?.type === "niwa:app-discuss") {
        setDiscussOpen(true);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [nav]);

  if (validId === null) {
    return (
      <div role="alert" className="p-4 text-sm text-destructive">
        Некорректный идентификатор приложения: «{params.id}».
      </div>
    );
  }

  if (loading && detail === null) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Spinner />
        <span>Загружаем приложение…</span>
      </div>
    );
  }

  if (error !== null || detail === null) {
    return (
      <div role="alert" className="flex flex-col gap-2 p-4 text-sm text-destructive">
        <p>Не удалось открыть приложение «{params.id}»: {error ?? "не найдено"}</p>
        <Button type="button" size="xs" variant="outline" onClick={() => nav.navigate(target.screen("apps.gallery"))}>
          ← К списку приложений
        </Button>
      </div>
    );
  }

  const pinnedDigest = params.digest && APP_VERSION_RE.test(params.digest) ? params.digest : undefined;
  const activeVersion = detail.version ?? detail.head;
  const hostSrc = pinnedDigest
    ? `/a/${encodeURIComponent(detail.id)}/${pinnedDigest}/?embed=1`
    : `/a/${encodeURIComponent(detail.id)}/?embed=1`;
  const standaloneHref = pinnedDigest
    ? `/a/${encodeURIComponent(detail.id)}/${pinnedDigest}/`
    : detail.url;

  const pendingReleases = (detail.versions ?? []).filter((v) => v.approvalStatus === "pendingApproval");
  const draft: DiscussDraftInput = {
    target: target.app(detail.id),
    refs: [{ kind: "app", id: detail.id, ...(activeVersion ? { digest: activeVersion } : {}) }],
    text: `Приложение ${detail.title} (${detail.id}, gen ${String(detail.generation)})`,
    ...(detail.author ? { recipient: { kind: "session", id: detail.author } } : {}),
  };

  return (
    <section
      data-slot="apps-view-screen"
      className="flex min-h-[480px] flex-1 flex-col overflow-hidden rounded-lg border bg-card"
    >
      <header className="flex flex-wrap items-center gap-2 border-b bg-card px-3 py-2 text-sm">
        <Button type="button" size="xs" variant="ghost" onClick={() => nav.navigate(target.screen("apps.gallery"))}>
          ← Приложения
        </Button>
        <strong className="truncate">{detail.title}</strong>
        <Badge variant="outline" className="font-mono">
          gen {detail.generation} · {shortDigest(pinnedDigest ?? activeVersion)}
        </Badge>
        {pinnedDigest ? <Badge variant="secondary">Только чтение</Badge> : null}
        {detail.policy.fullAccessPlugins.length > 0 ? (
          <Badge variant="secondary">Полный доступ: {detail.policy.fullAccessPlugins.join(", ")}</Badge>
        ) : null}

        {(detail.versions?.length ?? 0) > 1 && activeVersion ? (
          <select
            aria-label="Переключить версию"
            value={activeVersion}
            disabled={activateAction.pending}
            onChange={(e) => {
              const next = e.currentTarget.value;
              if (next !== activeVersion) {
                void activateAction.call({ id: detail.id, version: next }).then(() => {
                  setReloadNonce((n) => n + 1);
                  void load();
                });
              }
            }}
            className="rounded border bg-background px-2 py-0.5 font-mono text-xs"
          >
            {(detail.versions ?? [])
              .filter((v) => v.approvalStatus === "approved")
              .map((ver) => (
                <option key={ver.version} value={ver.version}>
                  {shortDigest(ver.version)} {ver.active ? "(активна)" : ""}
                </option>
              ))}
          </select>
        ) : null}

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Button type="button" size="xs" variant="outline" onClick={() => setReloadNonce((n) => n + 1)}>
            Обновить
          </Button>
          <a
            href={standaloneHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center rounded-md border px-2 py-1 text-xs text-foreground"
          >
            Отдельная вкладка ↗
          </a>
          <Button
            type="button"
            size="xs"
            variant={detail.reportsCount > 0 ? "destructive" : "outline"}
            onClick={() => setShowErrors((open) => !open)}
          >
            Ошибки: {detail.reportsCount}
          </Button>
          <Button type="button" size="xs" variant="outline" onClick={() => setDiscussOpen(true)}>
            Обсудить
          </Button>
        </div>
      </header>

      {pendingReleases.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-accent px-3 py-2 text-xs">
          <span>
            Выпуск <code className="font-mono">{shortDigest(pendingReleases[0]!.version)}</code> запрашивает
            дополнительные права вне списка <code>fullAccessPlugins</code>.
          </span>
          <div className="flex gap-1.5">
            <Button
              type="button"
              size="xs"
              disabled={approveAction.pending}
              onClick={() => {
                void approveAction.call({ id: detail.id, version: pendingReleases[0]!.version, approve: true }).then(() => {
                  setReloadNonce((n) => n + 1);
                  void load();
                });
              }}
            >
              Одобрить и активировать
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={approveAction.pending}
              onClick={() => {
                void approveAction.call({ id: detail.id, version: pendingReleases[0]!.version, approve: false }).then(() => {
                  void load();
                });
              }}
            >
              Отклонить
            </Button>
          </div>
        </div>
      ) : null}

      {showErrors ? (
        <div className="max-h-56 overflow-y-auto border-b bg-background px-4 py-3 text-xs">
          <div className="mb-2 flex items-center justify-between">
            <strong>Отчёты об ошибках ({detail.reportsCount})</strong>
            <Button type="button" size="xs" variant="ghost" onClick={() => setShowErrors(false)}>
              Скрыть
            </Button>
          </div>
          {(detail.reports ?? []).length === 0 ? (
            <p className="text-muted-foreground">Ошибок не зафиксировано.</p>
          ) : (
            <ul className="divide-y">
              {(detail.reports ?? []).map((rep) => (
                <li key={rep.id} className="py-2">
                  <div className="flex items-center gap-2">
                    <Badge variant="destructive">{rep.code ?? rep.kind}</Badge>
                    <span className="font-mono text-muted-foreground">{shortDigest(rep.version)}</span>
                    {rep.occurrences > 1 ? <Badge variant="outline">×{rep.occurrences}</Badge> : null}
                    <time className="ml-auto text-muted-foreground">{formatAgo(rep.lastSeenAt, undefined, "ru")}</time>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap break-words">{rep.message}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {discussOpen ? (
        <div className="border-b bg-background p-3">
          <DiscussDraft
            draft={draft}
            open={discussOpen}
            onClose={() => setDiscussOpen(false)}
            onSend={async (submitted) => {
              if (submitted.recipient?.kind === "session" && submitted.recipient.id && submitted.text) {
                await client.sessions.send(submitted.recipient.id, submitted.text);
              }
              setDiscussOpen(false);
            }}
          />
        </div>
      ) : null}

      {detail.removed || !activeVersion ? (
        <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
          У приложения «{detail.title}» нет активной версии.
        </div>
      ) : (
        <iframe
          key={`${hostSrc}#${String(reloadNonce)}`}
          data-slot="apps-host-embed"
          src={hostSrc}
          title={detail.title}
          style={{ flex: 1, width: "100%", height: "100%", minHeight: "420px", border: 0, display: "block" }}
        />
      )}
    </section>
  );
}

function AppRecordScreen({ params }: ScreenComponentProps<{ type?: string; id?: string }>) {
  const nav = useNavigation();
  return (
    <div className="flex items-center justify-between gap-2 rounded border bg-card px-3 py-2 text-xs">
      <span>
        Событие <code className="font-mono">{params.type ?? "app"}</code>
        {params.id ? ` · ${params.id}` : ""}
      </span>
      {params.id ? (
        <Button type="button" size="xs" variant="outline" onClick={() => nav.navigate(target.app(params.id!))}>
          Открыть
        </Button>
      ) : null}
    </div>
  );
}

const bundle: UiModuleBundle = {
  id: "apps",
  screens: {
    "apps.gallery": defineScreen({
      id: "apps.gallery",
      title: "Приложения",
      layouts: ["full", "pane"],
      component: GalleryScreen,
    }),
    "apps.view": defineScreen({
      id: "apps.view",
      title: "Приложение",
      layouts: ["full", "pane", "card"],
      component: AppViewScreen,
    }),
    "apps.record": defineScreen({
      id: "apps.record",
      title: "Событие приложения",
      layouts: ["card", "pane"],
      component: AppRecordScreen,
    }),
  },
};

export default bundle;
