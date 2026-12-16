import { useCallback, useEffect, useMemo, useState } from "react";
import {
  GuardButton,
  GuardNotice,
  TooltipProvider,
  useGuardedAction,
} from "@niwa-labs/niwa/ui-kit";
import "./preview.ts";
import {
  call,
  evictMissionMemoryState,
  formatError,
  getHost,
  getViewer,
  missionHash,
  navigateStudio,
  newIdempotencyKey,
  readAppState,
  stateKey,
  writeAppState,
  type BridgeViewer,
  type StudioTab,
} from "./bridge.ts";
import {
  SWARM_LIST_EVENTS,
  SWARM_MISSION_EVENTS,
  type Ack,
  type LaunchResult,
  type MissionRow,
  type MemberView,
  type SwarmStatusResult,
  type MissionSnapshot,
  type Page,
  type SwarmPlanGetResult,
} from "./contracts.ts";
import { cleanText, formatShortTime, projectLabel } from "./text.ts";
import tokens from "./tokens-inline.ts";
import { useSnapshot, useStudioRoute } from "./useSnapshot.ts";
import { BoardTab } from "./views/BoardTab.tsx";
import { CoordinatorChat } from "./views/CoordinatorChat.tsx";
import { CriticalPathBar } from "./views/CriticalPathBar.tsx";
import { DecisionsTab } from "./views/DecisionsTab.tsx";
import { Icon } from "./views/Icons.tsx";
import { Launcher } from "./views/Launcher.tsx";
import { MissionRail } from "./views/MissionRail.tsx";
import { OutcomesTab } from "./views/OutcomesTab.tsx";
import { ReelTab } from "./views/ReelTab.tsx";
import { SwarmStage } from "./views/SwarmStage.tsx";
import { WorkersTab } from "./views/WorkersTab.tsx";

const MISSION_STATE_LABEL: Readonly<Record<string, { label: string; tone?: string }>> = {
  creating: { label: "Создаётся", tone: "cyan" },
  running: { label: "Активен", tone: "cyan" },
  paused: { label: "Пауза", tone: "amber" },
  draining: { label: "Завершается", tone: "amber" },
  completed: { label: "Завершён", tone: "mint" },
  closing: { label: "Закрывается", tone: "coral" },
  cancelled: { label: "Отменён", tone: "coral" },
  failed: { label: "Сбой", tone: "coral" },
};

function HistoryView({ mission, rev }: { readonly mission: string; readonly rev: string | null }) {
  const [plan, setPlan] = useState<SwarmPlanGetResult | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    setError("");
    const parsedRev = rev ? Number(rev) : undefined;
    call<SwarmPlanGetResult>("swarm.plan.get", {
      mission,
      ...(parsedRev && Number.isSafeInteger(parsedRev) ? { rev: parsedRev } : {}),
    }).then(
      (res) => {
        if (alive) setPlan(res);
      },
      (err) => {
        if (alive) setError(formatError(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [mission, rev]);

  if (error) {
    return (
      <div className="ss-banner" data-tone="coral" role="alert">
        <span>{cleanText(error)}</span>
      </div>
    );
  }
  if (!plan) {
    return (
      <div className="ss-card">
        <p className="ss-header-sub">Загружаю ревизию графа плана…</p>
      </div>
    );
  }

  return (
    <div className="ss-card">
      <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
        <strong>План миссии · ревизия r{plan.planRev}</strong>
        <span className="ss-badge ss-num">
          {plan.threads.length} веток · {plan.nodes.length} узлов
        </span>
      </div>
      <p className="ss-header-sub">{cleanText(plan.goal.title, 140)}</p>
      <div style={{ display: "grid", gap: "8px" }}>
        {plan.nodes.map((node) => (
          <div key={node.id} className="ss-banner">
            <div>
              <strong>{cleanText(node.title, 72)}</strong>
              {" · "}
              <span className="ss-mono">{node.state}</span>
            </div>
            <span className="ss-num" style={{ color: "var(--ss-fg-muted)" }}>
              {node.owner ? `@${node.owner}` : "—"} · оценка {node.estimate ?? "?"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function MissionHeader({
  snapshot,
  stale,
  syncedAt,
  canControl,
  onOpenRailDrawer,
  onReload,
}: {
  readonly snapshot: MissionSnapshot;
  readonly stale: boolean;
  readonly syncedAt: number;
  readonly canControl: boolean;
  readonly onOpenRailDrawer: () => void;
  readonly onReload: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState("");

  const isRunning = snapshot.state === "running" || snapshot.state === "creating";
  const isPaused = snapshot.state === "paused";
  const isTerminal =
    snapshot.state === "completed" ||
    snapshot.state === "cancelled" ||
    snapshot.state === "failed";

  async function togglePause() {
    if (busy || !canControl) return;
    setBusy(true);
    setErrMsg("");
    try {
      const action = isPaused ? "swarm.resume" : "swarm.pause";
      await call<Ack>(action, {
        mission: snapshot.mission,
        key: newIdempotencyKey(isPaused ? "resume" : "pause"),
        expectedRev: snapshot.rev,
        reason: isPaused ? "Возобновлено владельцем в Swarm Studio" : "Приостановлено владельцем в Swarm Studio",
      });
      onReload();
    } catch (err) {
      setErrMsg(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  const cancelGuard = useGuardedAction({
    disabled: !canControl || isTerminal || busy,
    onConfirm: () => {
      void (async () => {
        setBusy(true);
        setErrMsg("");
        try {
          await call<Ack>("swarm.cancel", {
            mission: snapshot.mission,
            key: newIdempotencyKey("cancel"),
            expectedRev: snapshot.rev,
            reason: "Отменено владельцем в Swarm Studio",
          });
          onReload();
        } catch (err) {
          setErrMsg(formatError(err));
        } finally {
          setBusy(false);
        }
      })();
    },
  });

  const badge = MISSION_STATE_LABEL[snapshot.state] ?? { label: snapshot.state };

  return (
    <header className="ss-header">
      <div className="ss-header-title-block">
        <div className="ss-header-title-row">
          <button
            type="button"
            className="ss-btn ss-rail-drawer-trigger"
            aria-label="Открыть список свормов"
            onClick={onOpenRailDrawer}
          >
            <Icon name="menu" size={15} />
            <span>Свормы</span>
          </button>

          <h1>{cleanText(snapshot.title, 96, "Сворм")}</h1>
          <span className="ss-badge" data-tone={badge.tone}>
            {badge.label}
          </span>
          <span className="ss-badge">
            <Icon name="repo" size={12} />
            <span>{projectLabel(snapshot.project.label)}</span>
          </span>
          {snapshot.phase.total > 0 && (
            <span className="ss-badge ss-num">
              фаза {snapshot.phase.index} из {snapshot.phase.total} · {cleanText(snapshot.phase.title, 28)}
            </span>
          )}
        </div>

        {(snapshot.goal.line || snapshot.line) && (
          <p className="ss-header-sub">{cleanText(snapshot.goal.line ?? snapshot.line, 180)}</p>
        )}

        {errMsg && (
          <div className="ss-banner" data-tone="coral" role="alert" style={{ padding: "5px 10px", fontSize: "12px" }}>
            <span>{cleanText(errMsg, 160)}</span>
          </div>
        )}
        <GuardNotice
          guard={cancelGuard}
          consequence="Остановить этот сворм, отменить его очередь и освободить владения (другие свормы не затронуты)."
          pending="Отмена сворма"
          tone="destructive"
        />
      </div>

      <div className="ss-header-actions">
        <span className="ss-header-sub ss-num" style={{ fontSize: "12px" }}>
          {stale ? "Есть расхождение" : syncedAt ? `Обновлено ${formatShortTime(syncedAt)}` : "Синхронизация…"}
        </span>

        {canControl && (isRunning || isPaused) && (
          <button
            type="button"
            className="ss-btn"
            disabled={busy}
            onClick={() => void togglePause()}
          >
            <Icon name={isPaused ? "play" : "pause"} size={14} />
            <span>{isPaused ? "Возобновить" : "Пауза"}</span>
          </button>
        )}

        {canControl && !isTerminal && (
          <GuardButton
            guard={cancelGuard}
            icon={<Icon name="stop" size={14} />}
            label="Отменить сворм"
            tone="destructive"
          />
        )}

        <button
          type="button"
          className="ss-btn"
          data-variant="ghost"
          aria-label="Обновить данные сворма"
          title="Обновить"
          onClick={onReload}
        >
          <Icon name="refresh" size={14} />
        </button>
      </div>
    </header>
  );
}

export default function App() {
  const route = useStudioRoute();
  const [viewer, setViewer] = useState<BridgeViewer>({
    id: "pending",
    owner: false,
    actions: new Set(),
    can: () => false,
  });
  const [viewerReady, setViewerReady] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">(() => getHost()?.ui?.theme ?? "dark");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [launcherOpen, setLauncherOpen] = useState(false);

  // Additional paginated missions appended beyond page 1.
  const [extraMissions, setExtraMissions] = useState<readonly MissionRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);

  // Sync viewer permissions and host theme.
  useEffect(() => {
    let alive = true;
    void getViewer().then((v) => {
      if (!alive) return;
      setViewer(v);
      setViewerReady(true);
    });
    const bridge = getHost();
    const stopTheme = bridge?.ui?.onTheme?.((next) => setTheme(next));
    return () => {
      alive = false;
      stopTheme?.();
    };
  }, []);

  const viewerId = viewer.id;
  const canLaunch = viewer.owner || viewer.can("swarm.launch");
  const canControl = viewer.owner || viewer.can("swarm.pause") || viewer.can("swarm.steer");
  const canPost = viewer.owner || viewer.can("swarm.post");
  const canAnswer = viewer.owner || viewer.can("request.answer");
  const canOpenPools = viewer.owner || viewer.can("session.pool.summary");

  // Lightweight persistent list subscription for the Multi-Swarm Left Rail.
  const listSnap = useSnapshot<Page<MissionRow>>({
    scopeKey: `list:${viewerId}`,
    enabled: viewerReady,
    events: SWARM_LIST_EVENTS,
    load: async () => {
      const page = await call<Page<MissionRow>>("swarm.list", { limit: 32 });
      setNextCursor(page.next);
      setExtraMissions([]);
      return page;
    },
  });

  const allMissions = useMemo(() => {
    const first = listSnap.data?.items ?? [];
    if (extraMissions.length === 0) return first;
    const seen = new Set(first.map((m) => m.mission));
    return [...first, ...extraMissions.filter((m) => !seen.has(m.mission))];
  }, [listSnap.data, extraMissions]);

  // Restore last selected mission on bare `#/` if missions exist.
  useEffect(() => {
    if (!viewerReady || route.missionId || allMissions.length === 0) return;
    let alive = true;
    void readAppState<string>(stateKey(viewerId, "lastMission")).then((saved) => {
      if (!alive || route.missionId) return;
      const target =
        (saved && allMissions.find((m) => m.mission === saved)) ??
        allMissions.find((m) => m.state === "running") ??
        allMissions[0];
      if (target) {
        navigateStudio(missionHash(target.mission, "overview"));
      }
    });
    return () => {
      alive = false;
    };
  }, [viewerReady, route.missionId, allMissions, viewerId]);

  // Remember selected mission per viewer.
  useEffect(() => {
    if (viewerReady && route.missionId) {
      void writeAppState(stateKey(viewerId, "lastMission"), route.missionId);
    }
  }, [viewerReady, viewerId, route.missionId]);

  const handleRevoked = useCallback(() => {
    if (route.missionId) {
      evictMissionMemoryState(viewerId, route.missionId);
    }
    navigateStudio("/");
    listSnap.reload();
  }, [viewerId, route.missionId, listSnap.reload]);

  const missionFilter = useMemo(
    () => (route.missionId ? { mission: route.missionId } : undefined),
    [route.missionId],
  );

  // Heavy snapshot subscription ONLY for the currently selected mission.
  const missionSnap = useSnapshot<MissionSnapshot>({
    scopeKey: `mission:${viewerId}:${route.missionId ?? "none"}`,
    enabled: viewerReady && Boolean(route.missionId),
    events: SWARM_MISSION_EVENTS,
    filter: missionFilter,
    getWatermark: (snap) => snap.journalSeq,
    onRevoked: handleRevoked,
    load: () => call<MissionSnapshot>("swarm.snapshot", { mission: route.missionId! }),
  });

  async function loadMoreMissions() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await call<Page<MissionRow>>("swarm.list", {
        cursor: nextCursor,
        limit: 32,
      });
      setExtraMissions((prev) => [...prev, ...(page.items ?? [])]);
      setNextCursor(page.next);
    } catch {
      /* Next reload will recover cleanly. */
    } finally {
      setLoadingMore(false);
    }
  }

  function handleSelectMission(row: MissionRow) {
    // 1-click switch to the mission's open_board hash route without touching other swarms.
    const hashPart = row.open_board.includes("#")
      ? row.open_board.slice(row.open_board.indexOf("#") + 1)
      : missionHash(row.mission, "overview");
    navigateStudio(hashPart);
  }

  function handleLaunched(result: LaunchResult) {
    setLauncherOpen(false);
    listSnap.reload();
    const hashPart = result.open_board.includes("#")
      ? result.open_board.slice(result.open_board.indexOf("#") + 1)
      : missionHash(result.mission, "overview");
    navigateStudio(hashPart);
  }

  function jumpToTab(tab: StudioTab, subId?: string | null, seq?: number | null) {
    if (!route.missionId) return;
    navigateStudio(missionHash(route.missionId, tab, subId, seq));
  }

  const snap = missionSnap.data?.mission === route.missionId ? missionSnap.data : undefined;
  const [roster, setRoster] = useState<{mission: string; members: readonly MemberView[]; error?: string}>();
  const mission = snap?.mission;
  useEffect(() => {
    if (!mission) {
      setRoster(undefined);
      return;
    }
    let alive = true;
    call<SwarmStatusResult>("swarm.status", { mission, limit: 100 }).then(
      result => {
        if (alive) setRoster({ mission, members: result.roster.items });
      },
      error => {
        if (alive) setRoster({ mission, members: [], error: formatError(error) });
      },
    );
    return () => { alive = false; };
  }, [mission, snap?.sectionRevs.roster, snap?.rev, missionSnap.syncedAt]);
  const currentRoster = roster?.mission === mission ? roster : undefined;
  const members = currentRoster?.members ?? [];
  const openDecisionCount = useMemo(() => {
    if (!snap) return 0;
    const seen = new Set<string>();
    for (const d of snap.decisionsPreview) {
      if (d.state === "open") seen.add(d.request ?? d.id);
    }
    for (const a of snap.attentionPreview) {
      if (a.priority === "decision") seen.add(a.requestId ?? a.id);
    }
    return seen.size;
  }, [snap]);

  return (
    <TooltipProvider>
      <div className="swarm-studio" data-theme={theme}>
        <style>{tokens}</style>

        {/* Prominent 248-288px Multi-Swarm Left Rail */}
        <MissionRail
          members={members}
          missions={allMissions}
          selectedMissionId={route.missionId}
          loading={listSnap.loading}
          hasMore={Boolean(nextCursor)}
          loadingMore={loadingMore}
          drawerOpen={drawerOpen}
          canLaunch={canLaunch}
          onSelect={handleSelectMission}
          onNewSwarm={() => setLauncherOpen(true)}
          onLoadMore={() => void loadMoreMissions()}
          onCloseDrawer={() => setDrawerOpen(false)}
        />

        {/* Main Workspace */}
        <main className="ss-main">
          {!route.missionId ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "16px", paddingBottom: "24px" }}>
              <div className="ss-header">
                <div className="ss-header-title-row">
                  <button
                    type="button"
                    className="ss-btn ss-rail-drawer-trigger"
                    onClick={() => setDrawerOpen(true)}
                  >
                    <Icon name="menu" size={15} />
                    <span>Свормы</span>
                  </button>
                  <h1>Swarm Studio</h1>
                </div>
                <span className="ss-header-sub">
                  Выберите сворм слева или запустите новую независимую миссию.
                </span>
              </div>

              {listSnap.error && (
                <div className="ss-banner" data-tone="coral" role="alert">
                  <span>{cleanText(listSnap.error)}</span>
                  <button type="button" className="ss-btn" onClick={listSnap.reload}>
                    Повторить
                  </button>
                </div>
              )}

              <Launcher
                viewerId={viewerId}
                mode="page"
                canLaunch={canLaunch}
                onLaunched={handleLaunched}
              />
            </div>
          ) : missionSnap.loading && !snap ? (
            <div className="ss-card">
              <p className="ss-header-sub">Загружаю состояние сворма…</p>
            </div>
          ) : missionSnap.error && !snap ? (
            <div className="ss-banner" data-tone="coral" role="alert">
              <span>{cleanText(missionSnap.error)}</span>
              <button type="button" className="ss-btn" onClick={missionSnap.reload}>
                Повторить
              </button>
            </div>
          ) : snap ? (
            <>
              <MissionHeader
                snapshot={snap}
                stale={missionSnap.stale}
                syncedAt={missionSnap.syncedAt}
                canControl={canControl}
                onOpenRailDrawer={() => setDrawerOpen(true)}
                onReload={missionSnap.reload}
              />

              {missionSnap.stale && (
                <div className="ss-banner" data-tone="amber" role="status">
                  <span>Связь прерывалась или появились новые данные. Показан последний снимок.</span>
                  <button type="button" className="ss-btn" onClick={missionSnap.reload}>
                    Обновить
                  </button>
                </div>
              )}

              {/* Kimi-Style Critical-Path Progress Bar */}
              <CriticalPathBar
                missionState={snap.state}
                metrics={snap.metrics}
                stale={missionSnap.stale}
                onFocusMember={(member) => jumpToTab("workers", member)}
                onFocusNode={(nodeId) => {
                  const lane = snap.metrics.lanes.find((l) => l.nodeId === nodeId);
                  jumpToTab("overview", lane?.threadId ?? null);
                }}
              />

              {currentRoster?.error && (
                <div className="ss-banner" role="alert" data-tone="coral">
                  {cleanText(currentRoster.error)}
                  <button className="ss-btn" type="button" onClick={missionSnap.reload}>Повторить</button>
                </div>
              )}
              {route.tab === "overview" && members.length > 0 && (
                <SwarmStage key={`stage:${snap.mission}`} snapshot={snap} members={members}
                  canOpenPools={canOpenPools} inspect={name => jumpToTab("workers", name)} />
              )}

              {/* Primary Mission Tabs */}
              <div className="ss-tabbar">
                <div className="ss-tabs" role="tablist" aria-label="Разделы сворма">
                  {(
                    [
                      ["overview", "Итоги", "outcomes", snap.threadsPreview.length],
                      ["workers", "Воркеры", "users", snap.activeWorkers],
                      ["board", "Доска", "board", snap.boardSeq],
                      ["reel", "Скриншоты", "image", 0],
                      ["decisions", "Решения", "decision", openDecisionCount],
                    ] as const
                  ).map(([tabKey, label, icon, count]) => (
                    <button
                      key={tabKey}
                      type="button"
                      role="tab"
                      className="ss-tab"
                      aria-selected={route.tab === tabKey}
                      onClick={() => jumpToTab(tabKey)}
                    >
                      <Icon name={icon} size={14} />
                      <span>{label}</span>
                      {count > 0 && (
                        <span
                          className="ss-badge ss-num"
                          data-tone={tabKey === "decisions" ? "coral" : undefined}
                          style={{ padding: "0 6px", fontSize: "11px" }}
                        >
                          {count}
                        </span>
                      )}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className="ss-btn"
                  data-variant="ghost"
                  onClick={() => jumpToTab("history", String(snap.metrics.planRev))}
                >
                  <Icon name="history" size={14} />
                  <span className="ss-num">План r{snap.metrics.planRev}</span>
                </button>
              </div>

              {/* Active Tab Panel — keyed by missionId so switching discards stale tab state */}
              <div style={{ flex: 1, paddingBottom: "16px" }}>
                {route.tab === "overview" && (
                  <OutcomesTab
                    key={snap.mission}
                    mission={snap.mission}
                    snapshot={snap}
                    selectedThreadId={route.subId}
                    canLand={viewer.owner}
                    onSelectThread={(threadId) => jumpToTab("overview", threadId)}
                    onJumpSeq={(seq) => jumpToTab("board", "main", seq)}
                    onReload={missionSnap.reload}
                  />
                )}

                {route.tab === "workers" && (
                  <WorkersTab
                    members={members}
                    loading={!currentRoster}
                    key={snap.mission}
                    mission={snap.mission}
                    snapshot={snap}
                    selectedMemberName={route.subId}
                    canControl={canControl}
                    canOpenPools={canOpenPools}
                    onSelectMember={(name) => jumpToTab("workers", name)}
                    onReload={missionSnap.reload}
                  />
                )}

                {route.tab === "board" && (
                  <BoardTab
                    members={members}
                    key={snap.mission}
                    viewerId={viewerId}
                    mission={snap.mission}
                    snapshot={snap}
                    activeChannel={route.subId ?? "main"}
                    highlightSeq={route.seq}
                    canPost={canPost}
                    onSelectChannel={(chan) => jumpToTab("board", chan)}
                    onJumpSeq={(seq) => jumpToTab("board", route.subId ?? "main", seq)}
                    onReload={missionSnap.reload}
                  />
                )}

                {route.tab === "reel" && (
                  <ReelTab
                    key={snap.mission}
                    mission={snap.mission}
                    snapshot={snap}
                    selectedCaptureId={route.subId}
                    onSelectCapture={(capId) => jumpToTab("reel", capId)}
                    onJumpSeq={(seq) => jumpToTab("board", "main", seq)}
                  />
                )}

                {route.tab === "decisions" && (
                  <DecisionsTab
                    key={snap.mission}
                    mission={snap.mission}
                    snapshot={snap}
                    canAnswer={canAnswer}
                    onJumpSeq={(seq) => jumpToTab("board", "main", seq)}
                    onReload={missionSnap.reload}
                  />
                )}

                {route.tab === "history" && (
                  <HistoryView key={snap.mission} mission={snap.mission} rev={route.subId} />
                )}
              </div>

              {/* Sticky Docked Coordinator Chat under every selected Swarm view */}
              <CoordinatorChat
                members={members}
                key={snap.mission}
                viewerId={viewerId}
                mission={snap.mission}
                snapshot={snap}
                canPost={canPost}
                canLiveSteer={viewer.owner}
                onJumpBoardSeq={(seq) => jumpToTab("board", "main", seq)}
                onPosted={() => {
                  missionSnap.reload();
                  listSnap.reload();
                }}
              />
            </>
          ) : null}
        </main>

        {/* 1-Click Zero-Form Launcher Modal Sheet (+ Новый сворм) */}
        {launcherOpen && (
          <Launcher
            viewerId={viewerId}
            mode="sheet"
            canLaunch={canLaunch}
            onLaunched={handleLaunched}
            onCancel={() => setLauncherOpen(false)}
          />
        )}
      </div>
    </TooltipProvider>
  );
}
