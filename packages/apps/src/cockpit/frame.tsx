/**
 * `/apps/$appId` embedded app frame page for `@niwa-labs/apps`.
 *
 * Features:
 * - Slim top toolbar: back link, title, version switcher dropdown (`app.activate`),
 *   reload, open in new tab (`/a/<id>/<version>/`), live errors toggle drawer (`app.reported`),
 *   and inline "Message Author" popover (`session.send`) when `app.author` is present.
 * - Full-bleed iframe sized cleanly to the remaining viewport height.
 * - Bidirectional `postMessage` sync matching `@niwa-labs/web/src/bridge.ts` 100%:
 *   theme push (`niwa:theme`), path push/sync (`niwa:path`), cross-entity navigation
 *   (`niwa:open` for `app`, `session`, `run`), handshake (`niwa:ready`), and version sync (`niwa:version`).
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  EntityLink,
  PageLink,
  useAction,
  useCall,
  useCockpit,
  useViewer,
  type PageProps,
} from "@niwa-labs/cockpit-sdk";
import { Badge, Button, Spinner, formatAgo } from "@niwa-labs/ui-kit";

import {
  AppId,
  AppVersion,
  appActivate,
  appGet,
  type AppReportEntry,
  type AppVersionSummary,
} from "../records.ts";
import {
  APP_FRAME_REFRESH_TYPES,
  appCockpitHref,
  appIframeSrc,
  appStandaloneHref,
  detectCockpitTheme,
  parseAppBridgeMessage,
  pathSyncMessage,
  pluralRu,
  recordAppId,
  sanitizeAppPath,
  shortVersion,
  themeSyncMessage,
  type CockpitTheme,
  type ParentToAppMessage,
} from "./protocol.ts";

function targetOriginOf(): string {
  if (typeof window === "undefined") return "*";
  const origin = window.location?.origin;
  return origin && origin !== "null" ? origin : "*";
}

function postToIframe(iframe: HTMLIFrameElement | null, message: ParentToAppMessage): void {
  const target = iframe?.contentWindow;
  if (!target) return;
  try {
    target.postMessage(message, targetOriginOf());
  } catch {
    // Ignore detached iframe postMessage failures.
  }
}

function ReportsDrawer({
  reports,
  totalCount,
  truncated,
  onClose,
}: {
  reports: readonly AppReportEntry[];
  totalCount: number;
  truncated?: true | undefined;
  onClose: () => void;
}) {
  return (
    <section
      data-slot="app-errors-panel"
      aria-label="Ошибки приложения"
      className="border-b bg-background px-4 py-3 text-xs"
      style={{ maxHeight: "16rem", overflowY: "auto" }}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="font-semibold text-foreground">
          Журнал ошибок ({totalCount}
          {truncated ? `, показаны последние ${reports.length}` : ""})
        </span>
        <Button type="button" variant="ghost" size="xs" onClick={onClose}>
          Скрыть
        </Button>
      </div>
      {reports.length === 0 ? (
        <p className="text-muted-foreground">Ошибок времени выполнения не зафиксировано.</p>
      ) : (
        <ul className="divide-y">
          {reports.map((report) => {
            const loc = report.source
              ? `${report.source}${report.line !== undefined ? `:${report.line}${report.col !== undefined ? `:${report.col}` : ""}` : ""}`
              : undefined;
            return (
              <li key={report.id} data-slot="app-error-row" className="flex flex-col gap-1 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={report.kind === "custom" ? "secondary" : "destructive"}>
                    {report.kind}
                  </Badge>
                  <span className="font-mono text-muted-foreground" title={report.version}>
                    {shortVersion(report.version)}
                  </span>
                  {loc ? <span className="font-mono text-muted-foreground">{loc}</span> : null}
                  <time
                    className="ml-auto text-muted-foreground tabular-nums"
                    dateTime={new Date(report.createdAt).toISOString()}
                  >
                    {formatAgo(report.createdAt, undefined, "ru")}
                  </time>
                </div>
                <p className="whitespace-pre-wrap break-words text-foreground">{report.message}</p>
                {report.stack ? (
                  <details>
                    <summary className="text-primary">Стек вызовов</summary>
                    <pre className="mt-1 rounded border bg-card p-2 text-xs text-muted-foreground">
                      {report.stack}
                    </pre>
                  </details>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function MessageAuthorPanel({
  appId,
  author,
  onClose,
}: {
  appId: string;
  author: string;
  onClose: () => void;
}) {
  const { host } = useCockpit();
  const viewer = useViewer();
  const [text, setText] = useState("");
  const [sentNotice, setSentNotice] = useState(false);
  const canSend = viewer.can("session.send");

  const send = useMutation({
    mutationFn: (message: string) => host.call("session.send", { session: author, message }),
    onSuccess: () => {
      setText("");
      setSentNotice(true);
    },
  });

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || send.isPending || !canSend) return;
    setSentNotice(false);
    send.mutate(trimmed);
  };

  return (
    <section
      data-slot="app-author-popover"
      aria-label="Написать автору приложения"
      className="border-b bg-background px-4 py-3 text-xs"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">Сообщение автору</span>
          <EntityLink entity={{ kind: "session", id: author }} short />
          <span className="text-muted-foreground">· приложение {appId}</span>
        </div>
        <Button type="button" variant="ghost" size="xs" onClick={onClose}>
          Закрыть
        </Button>
      </div>

      {!canSend ? (
        <p className="text-muted-foreground">
          У текущей сессии нет прав на отправку сообщений агенту (<code className="font-mono">session.send</code>).
        </p>
      ) : (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <textarea
            aria-label="Текст сообщения автору"
            rows={2}
            placeholder="Опишите, что поправить или добавить в приложении… (⌘/Ctrl+Enter для отправки)"
            value={text}
            onChange={(event) => {
              setText(event.currentTarget.value);
              if (sentNotice) setSentNotice(false);
            }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                submit();
              }
            }}
            style={{
              width: "100%",
              resize: "vertical",
              padding: "0.45rem 0.6rem",
              borderRadius: "6px",
              border: "1px solid var(--input)",
              background: "var(--card)",
              color: "var(--foreground)",
              fontSize: "0.85rem",
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={send.isPending || text.trim() === ""}>
              {send.isPending ? "Отправляю…" : "Отправить автору"}
            </Button>
            {sentNotice ? (
              <span role="status" className="text-xs text-muted-foreground">
                Сообщение отправлено в сессию автора.
              </span>
            ) : null}
            {send.isError ? (
              <span role="alert" className="text-xs text-destructive">
                Не удалось отправить сообщение. {send.error.message}
              </span>
            ) : null}
          </div>
        </form>
      )}
    </section>
  );
}

function versionOptionLabel(ver: AppVersionSummary): string {
  const short = shortVersion(ver.version);
  const parts = [short];
  if (ver.active) parts.push("(активна)");
  if (ver.note) {
    const trimmed = ver.note.trim();
    parts.push("·", trimmed.length > 40 ? `${trimmed.slice(0, 39)}…` : trimmed);
  }
  return parts.join(" ");
}

function ValidAppFrame({
  appId,
  initialPath,
}: {
  appId: AppId;
  initialPath: string | undefined;
}) {
  const { navigator, registry } = useCockpit();
  const viewer = useViewer();
  const queryClient = useQueryClient();

  const frameRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [frameHeight, setFrameHeight] = useState<string>("calc(100dvh - 9.5rem)");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [showErrors, setShowErrors] = useState(false);
  const [showAuthor, setShowAuthor] = useState(false);
  const [theme, setTheme] = useState<CockpitTheme>(() => detectCockpitTheme());

  const detail = useCall(
    appGet,
    {
      id: appId,
      versions: true,
      versionLimit: 30,
      includeReports: true,
      reportLimit: 30,
    },
    {
      refreshOn: {
        types: APP_FRAME_REFRESH_TYPES,
        where: (record) => recordAppId(record.data) === appId,
      },
    },
  );
  const activate = useAction(appActivate);

  const app = detail.data;
  const activeVersion = app?.version ?? app?.head;
  const versions = app?.versions ?? [];
  const reports = app?.reports ?? [];
  const reportsCount = app?.reportsCount ?? reports.length;
  const workflowsCount = app ? Object.keys(app.workflows).length : 0;
  const iframeSrc = activeVersion ? appIframeSrc(appId, activeVersion, initialPath) : undefined;
  const standaloneHref = appStandaloneHref(appId, activeVersion, initialPath);

  // Measure available viewport height below Cockpit's top bar so the iframe fills cleanly.
  useLayoutEffect(() => {
    const node = frameRef.current;
    if (!node || typeof window === "undefined") return;
    const fit = () => {
      const top = node.getBoundingClientRect().top;
      if (top > 0) {
        setFrameHeight(`max(420px, calc(100dvh - ${Math.round(top)}px - 2.5rem))`);
      }
    };
    fit();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(fit) : undefined;
    if (observer && node.parentElement) observer.observe(node.parentElement);
    window.addEventListener("resize", fit);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, []);

  // Watch Cockpit's active theme (`.dark` / `data-theme` / media query) and sync to iframe.
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const syncTheme = () => {
      const next = detectCockpitTheme(document.documentElement, window);
      setTheme(next);
      postToIframe(iframeRef.current, themeSyncMessage(next));
    };
    syncTheme();

    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(syncTheme)
        : undefined;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme"],
    });

    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", syncTheme);

    return () => {
      observer?.disconnect();
      media?.removeEventListener?.("change", syncTheme);
    };
  }, []);

  // Push path updates to the iframe when `?path=...` changes without remounting.
  useEffect(() => {
    if (initialPath === undefined) return;
    postToIframe(iframeRef.current, pathSyncMessage(initialPath));
  }, [initialPath]);

  const handleIframeLoad = useCallback(() => {
    const current = detectCockpitTheme();
    setTheme(current);
    postToIframe(iframeRef.current, themeSyncMessage(current));
    if (initialPath !== undefined) {
      postToIframe(iframeRef.current, pathSyncMessage(initialPath));
    }
  }, [initialPath]);

  // Listen for bridge `postMessage` events from the embedded app iframe.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMessage = (event: MessageEvent) => {
      const origin = window.location?.origin;
      if (origin && origin !== "null" && event.origin && event.origin !== origin) return;
      const frameWindow = iframeRef.current?.contentWindow;
      if (frameWindow && event.source !== frameWindow) return;

      const cmd = parseAppBridgeMessage(event.data, appId, (ref) => registry.entities.href(ref));
      if (cmd === undefined) return;

      switch (cmd.kind) {
        case "ready": {
          const current = detectCockpitTheme();
          setTheme(current);
          postToIframe(iframeRef.current, themeSyncMessage(current));
          if (initialPath !== undefined) {
            postToIframe(iframeRef.current, pathSyncMessage(initialPath));
          }
          break;
        }
        case "path": {
          const current = initialPath ?? "/";
          if (cmd.path !== current) {
            navigator.navigate(appCockpitHref(appId, cmd.path));
          }
          break;
        }
        case "open":
        case "openHref": {
          navigator.navigate(cmd.href);
          break;
        }
        case "version": {
          void queryClient.invalidateQueries({ queryKey: ["niwa", "call", "app.get"] });
          break;
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [appId, initialPath, navigator, queryClient, registry]);

  const handleVersionChange = (nextVersionRaw: string) => {
    const parsed = AppVersion.safeParse(nextVersionRaw);
    if (!parsed.success || parsed.data === activeVersion || activate.isPending) return;
    activate.mutate(
      { id: appId, version: parsed.data },
      {
        onSuccess: () => {
          void queryClient.invalidateQueries({ queryKey: ["niwa", "call"] });
        },
      },
    );
  };

  const canActivate = viewer.can("app.activate");

  return (
    <div
      ref={frameRef}
      data-slot="app-frame-page"
      data-app-id={appId}
      data-theme={theme}
      style={{
        display: "flex",
        flexDirection: "column",
        height: frameHeight,
        minHeight: "420px",
        minWidth: 0,
        border: "1px solid var(--border)",
        borderRadius: "8px",
        overflow: "hidden",
        background: "var(--card)",
      }}
    >
      <header
        data-slot="app-toolbar"
        className="flex min-w-0 flex-wrap items-center gap-2 border-b bg-card px-3 py-2 text-sm"
      >
        <PageLink to="/apps" className="shrink-0 text-xs text-muted-foreground hover:underline">
          ← Приложения
        </PageLink>
        <span aria-hidden="true" className="text-muted-foreground">
          /
        </span>
        <div className="flex min-w-0 items-center gap-1.5">
          {app?.icon ? (
            <span aria-hidden="true" className="shrink-0">
              {app.icon}
            </span>
          ) : null}
          <h1 className="min-w-0 truncate text-sm font-semibold text-foreground" title={appId}>
            {app?.title ?? appId}
          </h1>
        </div>

        {versions.length > 0 && activeVersion ? (
          <select
            aria-label="Версия приложения"
            value={activeVersion}
            disabled={!canActivate || activate.isPending}
            onChange={(event) => handleVersionChange(event.currentTarget.value)}
            style={{
              background: "var(--background)",
              color: "var(--foreground)",
              border: "1px solid var(--input)",
              borderRadius: "5px",
              padding: "0.2rem 0.45rem",
              fontSize: "0.75rem",
              fontFamily: "var(--font-mono)",
              maxWidth: "15rem",
            }}
          >
            {versions.map((ver) => (
              <option key={ver.version} value={ver.version}>
                {versionOptionLabel(ver)}
              </option>
            ))}
          </select>
        ) : activeVersion ? (
          <Badge variant="outline" className="font-mono" title={activeVersion}>
            {shortVersion(activeVersion)}
          </Badge>
        ) : null}

        {workflowsCount > 0 ? (
          <Badge
            variant="secondary"
            title={Object.entries(app?.workflows ?? {})
              .map(([name, wfId]) => `${name} → ${wfId}`)
              .join("\n")}
          >
            {pluralRu(workflowsCount, "сценарий", "сценария", "сценариев")}
          </Badge>
        ) : null}

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!iframeSrc}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            Перезагрузить
          </Button>
          <a
            href={standaloneHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center rounded-md border px-2 py-1 text-xs text-foreground"
          >
            Новая вкладка ↗
          </a>
          <Button
            type="button"
            variant={reportsCount > 0 ? "destructive" : "outline"}
            size="xs"
            aria-expanded={showErrors}
            onClick={() => {
              setShowErrors((open) => !open);
              setShowAuthor(false);
            }}
          >
            Ошибки: {reportsCount}
          </Button>
          {app?.author ? (
            <Button
              type="button"
              variant={showAuthor ? "default" : "outline"}
              size="xs"
              aria-expanded={showAuthor}
              onClick={() => {
                setShowAuthor((open) => !open);
                setShowErrors(false);
              }}
            >
              Написать автору
            </Button>
          ) : null}
        </div>
      </header>

      {activate.isError ? (
        <div role="alert" className="border-b bg-destructive/10 px-4 py-2 text-xs text-destructive">
          Не удалось переключить версию. {activate.error.message}
        </div>
      ) : null}

      {showErrors ? (
        <ReportsDrawer
          reports={reports}
          totalCount={reportsCount}
          truncated={app?.reportsTruncated}
          onClose={() => setShowErrors(false)}
        />
      ) : null}

      {showAuthor && app?.author ? (
        <MessageAuthorPanel
          appId={appId}
          author={app.author}
          onClose={() => setShowAuthor(false)}
        />
      ) : null}

      {detail.isPending ? (
        <div className="flex flex-1 items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
          <Spinner />
          <span>Загружаем приложение…</span>
        </div>
      ) : detail.isError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p role="alert" className="text-sm text-destructive">
            Не удалось открыть приложение «{appId}». {detail.error.message}
          </p>
          <PageLink to="/apps" className="text-sm hover:underline">
            ← Вернуться к списку приложений
          </PageLink>
        </div>
      ) : !app || app.removed || !iframeSrc ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-sm text-muted-foreground">
            У приложения «{app?.title ?? appId}» нет активной версии.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {versions[0] && canActivate ? (
              <Button
                type="button"
                size="sm"
                disabled={activate.isPending}
                onClick={() => handleVersionChange(versions[0]!.version)}
              >
                Активировать версию {shortVersion(versions[0]!.version)}
              </Button>
            ) : null}
            <PageLink to="/apps" className="text-sm hover:underline">
              ← К списку приложений
            </PageLink>
          </div>
        </div>
      ) : (
        <iframe
          ref={iframeRef}
          key={`${iframeSrc}#${reloadNonce}`}
          data-slot="app-iframe"
          src={iframeSrc}
          title={app.title}
          onLoad={handleIframeLoad}
          style={{
            flex: 1,
            border: 0,
            width: "100%",
            height: "100%",
            minHeight: 0,
            display: "block",
            background: "var(--background)",
          }}
        />
      )}
    </div>
  );
}

/** `/apps/$appId` route component. */
export function FramePage({ params, search }: PageProps<"/apps/$appId">) {
  const parsed = AppId.safeParse(params.appId);
  const currentPath = sanitizeAppPath(search.path);

  if (!parsed.success) {
    return (
      <div data-slot="app-frame-invalid" className="desk-page">
        <p role="alert" className="text-sm text-destructive">
          Некорректный идентификатор приложения: «{params.appId}».
        </p>
        <PageLink to="/apps" className="text-sm hover:underline">
          ← К списку приложений
        </PageLink>
      </div>
    );
  }

  return <ValidAppFrame appId={parsed.data} initialPath={currentPath} />;
}
