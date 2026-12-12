/**
 * Shell & home contributions for `@niwa-labs/apps`:
 * - `AppAutoOpenListener` (`shell.status`): listens for fresh `app.opened` records emitted
 *   after mount (never replaying historical backlog) and navigates Cockpit to `/apps/<id>[?path=...]`.
 * - `PinnedAppsTile` (`home.tile`): quick-launch grid of pinned (or recent) apps on the Home screen.
 */

import { useEffect } from "react";

import {
  PageLink,
  useCall,
  useCockpit,
  type CockpitNavigator,
  type HostClient,
  type HomeTileProps,
  type NavShortcut,
  type RecordFeed,
  type StoredRecord,
} from "@niwa-labs/cockpit-sdk";
import { Badge, PageSection } from "@niwa-labs/ui-kit";

import { appList } from "../records.ts";
import {
  APP_LIST_REFRESH_TYPES,
  appCockpitHref,
  parseAppOpenedTarget,
  selectHomeApps,
  shortVersion,
} from "./protocol.ts";

const HOME_TILE_REFRESH = { refreshOn: { types: APP_LIST_REFRESH_TYPES } };
const MAX_HOME_APPS = 8;

/**
 * Subscribe to live `app.opened` records after mount (never replaying historical backlog)
 * and navigate Cockpit to `/apps/<id>[?path=...]`. Returns an unsubscribe cleanup function.
 */
export function attachAppAutoOpen(deps: {
  readonly host: Pick<HostClient, "info">;
  readonly records: Pick<RecordFeed, "store">;
  readonly navigator: Pick<CockpitNavigator, "navigate">;
}): () => void {
  const { host, records, navigator } = deps;
  let active = true;
  const mountSeq = records.store.getState().seq;
  let baselineSeq: number | undefined;
  let lastHandledSeq = mountSeq;
  const pending: StoredRecord[] = [];
  const controller = new AbortController();

  const handleFresh = (record: StoredRecord): void => {
    if (record.seq <= lastHandledSeq) return;
    const target = parseAppOpenedTarget(record);
    lastHandledSeq = record.seq;
    if (target !== undefined) navigator.navigate(target);
  };

  const settleBaseline = (headSeq: number | undefined): void => {
    if (!active || baselineSeq !== undefined) return;
    baselineSeq =
      typeof headSeq === "number" && Number.isSafeInteger(headSeq) && headSeq >= 0
        ? Math.max(mountSeq, headSeq)
        : mountSeq;
    lastHandledSeq = Math.max(lastHandledSeq, baselineSeq);
    // If multiple fresh `app.opened` records arrived during bootstrap, navigate to the newest one.
    const fresh = pending.filter((record) => record.seq > baselineSeq!);
    pending.length = 0;
    const latest = fresh.at(-1);
    if (latest !== undefined) handleFresh(latest);
  };

  const unsubscribe = records.store.subscribe((state, previous) => {
    if (!active || state.seq === previous.seq) return;
    const freshOpened: StoredRecord[] = [];
    for (let i = state.records.length - 1; i >= 0 && state.records[i]!.seq > previous.seq; i -= 1) {
      const rec = state.records[i]!;
      if (rec.seq <= mountSeq) break;
      if (rec.type === "app.opened") freshOpened.push(rec);
    }
    if (freshOpened.length === 0) return;
    freshOpened.reverse();

    if (baselineSeq === undefined) {
      pending.push(...freshOpened);
      return;
    }
    const latest = freshOpened.at(-1);
    if (latest !== undefined && latest.seq > baselineSeq) {
      handleFresh(latest);
    }
  });

  void host
    .info({ signal: controller.signal })
    .then((info) => {
      const seq = typeof info.seq === "number" ? info.seq : undefined;
      settleBaseline(seq);
    })
    .catch(() => {
      settleBaseline(undefined);
    });

  return () => {
    active = false;
    controller.abort();
    unsubscribe();
  };
}

/**
 * Invisible `shell.status` contributor that follows live `app.opened` records and navigates
 * the open Cockpit window to the requested app.
 */
export function AppAutoOpenListener() {
  const { host, records, navigator } = useCockpit();

  useEffect(() => attachAppAutoOpen({ host, records, navigator }), [host, records, navigator]);

  return null;
}

/** Only public links cross into the shell. The gallery owns paging and the full list. */
export function PinnedShortcuts({ onChange }: { onChange: (links: readonly NavShortcut[]) => void }) {
  const { data } = useCall(appList, { pinnedOnly: true, limit: 6 }, HOME_TILE_REFRESH);
  useEffect(() => {
    onChange((data?.apps ?? []).map(app => ({ path: appCockpitHref(app.id), label: app.title })));
    return () => onChange([]);
  }, [data, onChange]);
  return null;
}

/** Home sidebar quick-launch tile (`home.tile`) showing pinned (or recent) apps. */
export function PinnedAppsTile(_props: HomeTileProps) {
  const listed = useCall(appList, { limit: 100 }, HOME_TILE_REFRESH);
  const allApps = listed.data?.apps ?? [];

  if (listed.isPending || listed.isError || allApps.length === 0) return null;

  const { pinnedOnly, items } = selectHomeApps(allApps, MAX_HOME_APPS);
  const heading = pinnedOnly ? "Закреплённые приложения" : "Приложения";

  return (
    <PageSection
      title={heading}
      actions={
        <PageLink to="/apps" className="text-xs">
          Все ({allApps.length}) →
        </PageLink>
      }
    >
      <div
        data-slot="pinned-apps-tile"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(10.5rem, 1fr))",
          gap: "0.5rem",
        }}
      >
        {items.map((app) => {
          const ver = shortVersion(app.version ?? app.head);
          return (
            <PageLink
              key={app.id}
              to={appCockpitHref(app.id)}
              className="flex min-w-0 flex-col gap-1 rounded-lg border bg-card p-3 text-card-foreground"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                {app.icon ? (
                  <span aria-hidden="true" className="shrink-0 text-sm">
                    {app.icon}
                  </span>
                ) : null}
                <span className="min-w-0 truncate text-sm font-medium text-foreground">{app.title}</span>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                {ver ? <span className="font-mono">{ver}</span> : null}
                {app.reportsCount > 0 ? (
                  <Badge variant="destructive" className="ml-auto">
                    {app.reportsCount}
                  </Badge>
                ) : null}
              </div>
            </PageLink>
          );
        })}
      </div>
    </PageSection>
  );
}
