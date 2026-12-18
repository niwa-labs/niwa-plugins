import { useCallback, useEffect, useMemo, useState } from "react";
import {
  defineScreen,
  target,
  useNavigation,
  useNiwa,
  useTheme,
  type ScreenComponentProps,
  type UiModuleBundle,
} from "@niwa-labs/niwa/ui";
import {
  GuardButton,
  GuardNotice,
  TooltipProvider,
  useGuardedAction,
} from "@niwa-labs/niwa/ui-kit";
import {
  callSwarm,
  evictMissionMemoryState,
  formatError,
  getViewerPermissions,
  newIdempotencyKey,
  stateKey,
  writeAppState,
  type ViewerPermissions,
} from "./client.ts";
import {
  SWARM_LIST_TOPICS,
  SWARM_MISSION_TOPICS,
  type Ack,
  type LaunchResult,
  type MemberView,
  type MissionRow,
  type MissionSnapshot,
  type Page,
  type StudioTab,
  type SwarmPlanGetResult,
  type SwarmStatusResult,
} from "./contracts.ts";
import { cleanText, formatShortTime, projectLabel } from "./text.ts";
import tokens from "./tokens-inline.ts";
import { useSnapshot } from "./useSnapshot.ts";
import { BoardTab } from "./views/BoardTab.tsx";
import { CoordinatorChat } from "./views/CoordinatorChat.tsx";
import { CriticalPathBar } from "./views/CriticalPathBar.tsx";
import { DecisionsTab } from "./views/DecisionsTab.tsx";
import { Icon } from "./views/Icons.tsx";
import { Launcher } from "./views/Launcher.tsx";
import { Avatar } from "./views/Mascot.tsx";
import { MissionRail } from "./views/MissionRail.tsx";
import { OutcomesTab } from "./views/OutcomesTab.tsx";
import { ReelTab } from "./views/ReelTab.tsx";
import { SwarmStage } from "./views/SwarmStage.tsx";
import { WorkersTab } from "./views/WorkersTab.tsx";

export { callSwarm, assertEnvelopeBudget, EnvelopeLimitError } from "./client.ts";
export { activityReader, snapshotActivity, streamSlots, watchActivity } from "./live-activity.ts";
export { mascot, toolMood, memberMood } from "./mascot.ts";
export { Mascot, Avatar, isHelper } from "./views/Mascot.tsx";
export { SwarmStage } from "./views/SwarmStage.tsx";
export { CriticalPathBar } from "./views/CriticalPathBar.tsx";
export { Launcher } from "./views/Launcher.tsx";
export { OperationWait } from "./views/OperationWait.tsx";
export { default as studioTokens } from "./tokens-inline.ts";

export interface SwarmMissionsParams extends Record<string, unknown> {
  readonly projectId?: string;
  readonly launch?: boolean;
}

export interface SwarmMissionParams extends Record<string, unknown> {
  readonly id: string;
  readonly tab?: string;
  readonly member?: string;
  readonly rev?: string;
}

const VALID_TABS = new Set<StudioTab>(["overview", "workers", "board", "reel", "decisions", "history"]);

function normalizeTab(raw: unknown): StudioTab | null {
  if (typeof raw !== "string") return null;
  if (raw === "outcomes" || raw === "thread") return "overview";
  return VALID_TABS.has(raw as StudioTab) ? (raw as StudioTab) : null;
}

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

const EMPTY_VIEWER: ViewerPermissions = {
  id: "pending",
  owner: false,
  allowed: new Set(),
  can: () => false,
};

function useViewerState(): { readonly viewer: ViewerPermissions; readonly ready: boolean } {
  const client = useNiwa();
  const [viewer, setViewer] = useState<ViewerPermissions>(EMPTY_VIEWER);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let alive = true;
    void getViewerPermissions(client).then((v) => {
      if (!alive) return;
      setViewer(v);
      setReady(true);
    });
    return () => {
      alive = false;
    };
  }, [client]);

  return { viewer, ready };
}

function HistoryView({ mission, rev }: { readonly mission: string; readonly rev: string | null }) {
  const client = useNiwa();
  const [plan, setPlan] = useState<SwarmPlanGetResult | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    setError("");
    const parsedRev = rev ? Number(rev) : undefined;
    callSwarm<SwarmPlanGetResult>(client, "swarm.plan.get", {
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
  }, [client, mission, rev]);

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
  showRailTrigger,
  onOpenRailDrawer,
  onBackToList,
  onReload,
}: {
  readonly snapshot: MissionSnapshot;
  readonly stale: boolean;
  readonly syncedAt: number;
  readonly canControl: boolean;
  readonly showRailTrigger: boolean;
  readonly onOpenRailDrawer?: () => void;
  readonly onBackToList?: () => void;
  readonly onReload: () => void;
}) {
  const client = useNiwa();
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState("");

  const isRunning = snapshot.state === "running" || snapshot.state === "creating";
  const isPaused = snapshot.state === "paused";
  const isResumable = isPaused || snapshot.state === "failed";
  const isTerminal =
    snapshot.state === "completed" ||
    snapshot.state === "cancelled" ||
    snapshot.state === "failed";

  async function togglePause() {
    if (busy || !canControl) return;
    setBusy(true);
    setErrMsg("");
    try {
      const action = isResumable ? "swarm.resume" : "swarm.pause";
      await callSwarm<Ack>(client, action, {
        mission: snapshot.mission,
        key: newIdempotencyKey(isResumable ? "resume" : "pause"),
        expectedRev: snapshot.rev,
        reason: isResumable
          ? "Возобновлено владельцем в Swarm Studio"
          : "Приостановлено владельцем в Swarm Studio",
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
          await callSwarm<Ack>(client, "swarm.cancel", {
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
          {showRailTrigger && onOpenRailDrawer && (
            <button
              type="button"
              className="ss-btn ss-rail-drawer-trigger"
              aria-label="Открыть список свормов"
              onClick={onOpenRailDrawer}
            >
              <Icon name="menu" size={15} />
              <span>Свормы</span>
            </button>
          )}
          {!showRailTrigger && onBackToList && (
            <button
              type="button"
              className="ss-btn"
              data-variant="ghost"
              aria-label="Ко всем свормам"
              onClick={onBackToList}
            >
              <Icon name="swarm" size={14} />
              <span>Все свормы</span>
            </button>
          )}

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

        {canControl && (isRunning || isResumable) && (
          <button type="button" className="ss-btn" disabled={busy} onClick={() => void togglePause()}>
            <Icon name={isResumable ? "play" : "pause"} size={14} />
            <span>{isResumable ? "Возобновить" : "Пауза"}</span>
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

function MissionEntityCard({
  snapshot,
  members,
  onOpen,
}: {
  readonly snapshot: MissionSnapshot;
  readonly members: readonly MemberView[];
  readonly onOpen: () => void;
}) {
  const badge = MISSION_STATE_LABEL[snapshot.state] ?? { label: snapshot.state };
  const pct =
    typeof snapshot.progress.fraction === "number" && Number.isFinite(snapshot.progress.fraction)
      ? Math.max(0, Math.min(100, Math.round(snapshot.progress.fraction * 100)))
      : null;
  const bottleneck = snapshot.metrics.bottlenecks[0] ?? snapshot.progress.bottleneck ?? null;
  const working = members.filter((m) => m.state === "working").slice(0, 5);

  return (
    <button
      type="button"
      className="ss-entity-card"
      onClick={onOpen}
      aria-label={`Открыть сворм ${cleanText(snapshot.title, 72)}`}
    >
      <div className="ss-header-title-row" style={{ justifyContent: "space-between", width: "100%" }}>
        <div className="ss-header-title-row" style={{ gap: "7px" }}>
          <span className="ss-state-dot" data-state={snapshot.state} aria-hidden="true" />
          <strong style={{ fontSize: "15px" }}>{cleanText(snapshot.title, 72, "Сворм")}</strong>
          <span className="ss-badge" data-tone={badge.tone}>
            {badge.label}
          </span>
        </div>
        {snapshot.attention && (
          <span className="ss-badge ss-num" data-tone="coral">
            {snapshot.attentionCount} вним.
          </span>
        )}
      </div>

      <div className="ss-header-title-row" style={{ justifyContent: "space-between", width: "100%", fontSize: "12px", color: "var(--ss-fg-muted)" }}>
        <span className="ss-project-pill">
          <Icon name="repo" size={11} />
          <span>{projectLabel(snapshot.project.label)}</span>
        </span>
        <span className="ss-num">
          {snapshot.activeWorkers} акт. · {snapshot.metrics.acceptedNodes}/{snapshot.metrics.requiredNodes} узлов
          {pct !== null ? ` · ${pct}%` : ""}
        </span>
      </div>

      {working.length > 0 && (
        <span className="ss-cast">
          {working.map((m) => (
            <Avatar key={m.id} mission={snapshot.mission} member={m} size={32} />
          ))}
        </span>
      )}

      <div
        className="ss-mini-bar"
        role="progressbar"
        aria-label="Прогресс критического пути"
        aria-valuenow={pct ?? undefined}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {pct === null ? (
          <div className="ss-mini-bar-indeterminate" />
        ) : (
          <div className="ss-mini-bar-fill" style={{ width: `${pct}%` }} />
        )}
      </div>

      {bottleneck && (
        <span className="ss-header-sub" style={{ fontSize: "12px" }}>
          Узкое место: {bottleneck.member ? `@${bottleneck.member}` : cleanText(bottleneck.title, 42)}
        </span>
      )}
    </button>
  );
}

function useMissionList(viewerId: string, enabled: boolean, projectId?: string) {
  const client = useNiwa();
  const [extraMissions, setExtraMissions] = useState<readonly MissionRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);

  const listSnap = useSnapshot<Page<MissionRow>>({
    scopeKey: `list:${viewerId}:${projectId ?? "*"}`,
    enabled,
    topics: SWARM_LIST_TOPICS,
    load: async () => {
      const page = await callSwarm<Page<MissionRow>>(client, "swarm.list", {
        limit: 32,
        ...(projectId ? { projectId } : {}),
      });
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

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await callSwarm<Page<MissionRow>>(client, "swarm.list", {
        cursor: nextCursor,
        limit: 32,
        ...(projectId ? { projectId } : {}),
      });
      setExtraMissions((prev) => [...prev, ...(page.items ?? [])]);
      setNextCursor(page.next);
    } catch {
      /* Next reload will recover cleanly. */
    } finally {
      setLoadingMore(false);
    }
  }

  return {
    listSnap,
    allMissions,
    hasMore: Boolean(nextCursor),
    loadingMore,
    loadMore,
  };
}

function SwarmMissionsView({ params, layout }: ScreenComponentProps<SwarmMissionsParams>) {
  const nav = useNavigation();
  const theme = useTheme();
  const { viewer, ready: viewerReady } = useViewerState();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [launcherOpen, setLauncherOpen] = useState(Boolean(params.launch));

  const projectId = typeof params.projectId === "string" && params.projectId.length > 0 ? params.projectId : undefined;
  const canLaunch = viewer.owner || viewer.can("swarm.launch");
  const { listSnap, allMissions, hasMore, loadingMore, loadMore } = useMissionList(
    viewer.id,
    viewerReady,
    projectId,
  );

  function openMission(missionId: string) {
    nav.navigate(target.entity("mission", missionId));
  }

  function handleLaunched(result: LaunchResult) {
    setLauncherOpen(false);
    listSnap.reload();
    openMission(result.mission);
  }

  const isPane = layout === "pane";

  return (
    <TooltipProvider>
      <div className="swarm-studio" data-theme={theme.resolved} data-layout={layout}>
        <style>{tokens}</style>

        {!isPane && (
          <MissionRail
            members={[]}
            missions={allMissions}
            selectedMissionId={null}
            loading={listSnap.loading}
            hasMore={hasMore}
            loadingMore={loadingMore}
            drawerOpen={drawerOpen}
            canLaunch={canLaunch}
            onSelect={(row) => openMission(row.mission)}
            onNewSwarm={() => setLauncherOpen(true)}
            onLoadMore={() => void loadMore()}
            onCloseDrawer={() => setDrawerOpen(false)}
          />
        )}

        <main className="ss-main">
          <div style={{ display: "flex", flexDirection: "column", gap: "16px", paddingBottom: "24px" }}>
            <div className="ss-header">
              <div className="ss-header-title-row">
                {!isPane && (
                  <button
                    type="button"
                    className="ss-btn ss-rail-drawer-trigger"
                    onClick={() => setDrawerOpen(true)}
                  >
                    <Icon name="menu" size={15} />
                    <span>Свормы</span>
                  </button>
                )}
                <h1>Swarm Studio</h1>
                <span className="ss-badge ss-num">{allMissions.length}</span>
              </div>
              <div className="ss-header-actions">
                <button
                  type="button"
                  className="ss-btn"
                  data-variant="primary"
                  disabled={!canLaunch}
                  onClick={() => setLauncherOpen(true)}
                >
                  <Icon name="plus" size={14} />
                  <span>Новый сворм</span>
                </button>
                <button
                  type="button"
                  className="ss-btn"
                  data-variant="ghost"
                  aria-label="Обновить список свормов"
                  onClick={listSnap.reload}
                >
                  <Icon name="refresh" size={14} />
                </button>
              </div>
            </div>

            {listSnap.error && (
              <div className="ss-banner" data-tone="coral" role="alert">
                <span>{cleanText(listSnap.error)}</span>
                <button type="button" className="ss-btn" onClick={listSnap.reload}>
                  Повторить
                </button>
              </div>
            )}

            {isPane && allMissions.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                {allMissions.map((row) => (
                  <button
                    key={row.mission}
                    type="button"
                    className="ss-entity-card"
                    onClick={() => openMission(row.mission)}
                  >
                    <div className="ss-header-title-row" style={{ justifyContent: "space-between", width: "100%" }}>
                      <div className="ss-header-title-row" style={{ gap: "7px" }}>
                        <span className="ss-state-dot" data-state={row.state} aria-hidden="true" />
                        <strong>{cleanText(row.title, 72, "Сворм")}</strong>
                      </div>
                      <span className="ss-num" style={{ fontSize: "12px", color: "var(--ss-fg-muted)" }}>
                        {row.activeWorkers} акт.
                      </span>
                    </div>
                    <div className="ss-mission-meta">
                      <span className="ss-project-pill">
                        <Icon name="repo" size={11} />
                        <span>{projectLabel(row.project.label)}</span>
                      </span>
                      {row.attention && (
                        <span className="ss-badge" data-tone="coral">
                          {row.attentionCount} вним.
                        </span>
                      )}
                    </div>
                  </button>
                ))}
              </div>
            )}

            <Launcher
              viewerId={viewer.id}
              mode="page"
              canLaunch={canLaunch}
              onLaunched={handleLaunched}
            />
          </div>
        </main>

        {launcherOpen && (
          <Launcher
            viewerId={viewer.id}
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

function SwarmMissionView({ params, layout, target: routeTarget }: ScreenComponentProps<SwarmMissionParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const theme = useTheme();
  const { viewer, ready: viewerReady } = useViewerState();
  const missionId = String(params.id ?? "");

  const derivedInitialTab = (): StudioTab => {
    const fromParam = normalizeTab(params.tab);
    if (fromParam) return fromParam;
    if (routeTarget?.type === "entity") {
      const fromSection = normalizeTab(routeTarget.section);
      if (fromSection) return fromSection;
    }
    if (params.member) return "workers";
    if (params.rev) return "history";
    return "overview";
  };

  const [tab, setTab] = useState<StudioTab>(derivedInitialTab);
  const [subId, setSubId] = useState<string | null>(() => {
    if (typeof params.member === "string" && params.member) return params.member;
    if (typeof params.rev === "string" && params.rev) return params.rev;
    return null;
  });
  const [highlightSeq, setHighlightSeq] = useState<number | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [launcherOpen, setLauncherOpen] = useState(false);

  // Sync local tab/sub-selection when screen params or entity section change.
  useEffect(() => {
    const nextTab = derivedInitialTab();
    setTab(nextTab);
    if (typeof params.member === "string" && params.member) {
      setSubId(params.member);
    } else if (typeof params.rev === "string" && params.rev) {
      setSubId(params.rev);
    } else {
      setSubId(nextTab === "board" ? "main" : null);
    }
    setHighlightSeq(null);
  }, [missionId, params.tab, params.member, params.rev, routeTarget?.type === "entity" ? routeTarget.section : undefined]);

  const viewerId = viewer.id;
  const canLaunch = viewer.owner || viewer.can("swarm.launch");
  const canControl = viewer.owner || viewer.can("swarm.pause") || viewer.can("swarm.steer");
  const canPost = viewer.owner || viewer.can("swarm.post");
  const canAnswer = viewer.owner || viewer.can("request.answer");
  const canOpenPools = viewer.owner || viewer.can("session.pool.summary");

  const isFull = layout === "full";
  const isCard = layout === "card";

  // Multi-swarm rail list only loaded in full layout.
  const { listSnap, allMissions, hasMore, loadingMore, loadMore } = useMissionList(
    viewerId,
    viewerReady && isFull,
  );

  // Remember selected mission per viewer.
  useEffect(() => {
    if (viewerReady && missionId && isFull) {
      void writeAppState(client, stateKey(viewerId, "lastMission"), missionId);
    }
  }, [client, viewerReady, viewerId, missionId, isFull]);

  const handleRevoked = useCallback(() => {
    if (missionId) evictMissionMemoryState(viewerId, missionId);
    nav.navigate(target.screen("swarm.missions"));
  }, [viewerId, missionId, nav]);

  const missionSnap = useSnapshot<MissionSnapshot>({
    scopeKey: `mission:${viewerId}:${missionId}`,
    enabled: viewerReady && Boolean(missionId),
    topics: SWARM_MISSION_TOPICS,
    missionId,
    onRevoked: handleRevoked,
    load: () => callSwarm<MissionSnapshot>(client, "swarm.snapshot", { mission: missionId, detail: "full" }),
  });

  const snap = missionSnap.data?.mission === missionId ? missionSnap.data : undefined;
  const [roster, setRoster] = useState<{ mission: string; members: readonly MemberView[]; error?: string }>();
  const activeMission = snap?.mission;

  useEffect(() => {
    if (!activeMission) {
      setRoster(undefined);
      return;
    }
    let alive = true;
    callSwarm<SwarmStatusResult>(client, "swarm.status", { mission: activeMission, limit: 100 }).then(
      (result) => {
        if (alive) setRoster({ mission: activeMission, members: result.roster.items });
      },
      (error) => {
        if (alive) setRoster({ mission: activeMission, members: [], error: formatError(error) });
      },
    );
    return () => {
      alive = false;
    };
  }, [client, activeMission, snap?.sectionRevs.roster, snap?.rev, missionSnap.syncedAt]);

  const currentRoster = roster?.mission === activeMission ? roster : undefined;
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

  function jumpToTab(nextTab: StudioTab, nextSubId?: string | null, nextSeq?: number | null) {
    setTab(nextTab);
    setSubId(nextSubId ?? (nextTab === "board" ? "main" : null));
    setHighlightSeq(nextSeq ?? null);
  }

  function handleSelectMission(row: MissionRow) {
    nav.navigate(target.entity("mission", row.mission));
  }

  function handleLaunched(result: LaunchResult) {
    setLauncherOpen(false);
    listSnap.reload();
    nav.navigate(target.entity("mission", result.mission));
  }

  if (isCard) {
    return (
      <TooltipProvider>
        <div className="swarm-studio" data-theme={theme.resolved} data-layout="card">
          <style>{tokens}</style>
          {missionSnap.loading && !snap ? (
            <div className="ss-card">
              <p className="ss-header-sub">Загружаю сворм…</p>
            </div>
          ) : missionSnap.error && !snap ? (
            <div className="ss-banner" data-tone="coral" role="alert">
              <span>{cleanText(missionSnap.error)}</span>
            </div>
          ) : snap ? (
            <MissionEntityCard
              snapshot={snap}
              members={members}
              onOpen={() => nav.navigate(target.entity("mission", snap.mission))}
            />
          ) : null}
        </div>
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider>
      <div className="swarm-studio" data-theme={theme.resolved} data-layout={layout}>
        <style>{tokens}</style>

        {isFull && (
          <MissionRail
            members={members}
            missions={allMissions}
            selectedMissionId={missionId}
            loading={listSnap.loading}
            hasMore={hasMore}
            loadingMore={loadingMore}
            drawerOpen={drawerOpen}
            canLaunch={canLaunch}
            onSelect={handleSelectMission}
            onNewSwarm={() => setLauncherOpen(true)}
            onLoadMore={() => void loadMore()}
            onCloseDrawer={() => setDrawerOpen(false)}
          />
        )}

        <main className="ss-main">
          {missionSnap.loading && !snap ? (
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
                showRailTrigger={isFull}
                onOpenRailDrawer={() => setDrawerOpen(true)}
                onBackToList={() => nav.navigate(target.screen("swarm.missions"))}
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
                  <button className="ss-btn" type="button" onClick={missionSnap.reload}>
                    Повторить
                  </button>
                </div>
              )}

              {tab === "overview" && members.length > 0 && (
                <SwarmStage
                  key={`stage:${snap.mission}`}
                  snapshot={snap}
                  members={members}
                  canOpenPools={canOpenPools}
                  inspect={(name) => jumpToTab("workers", name)}
                />
              )}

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
                      aria-selected={tab === tabKey}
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

              <div style={{ flex: 1, paddingBottom: "16px" }}>
                {tab === "overview" && (
                  <OutcomesTab
                    key={snap.mission}
                    mission={snap.mission}
                    snapshot={snap}
                    selectedThreadId={subId}
                    canLand={viewer.owner}
                    onSelectThread={(threadId) => jumpToTab("overview", threadId)}
                    onJumpSeq={(seq) => jumpToTab("board", "main", seq)}
                    onReload={missionSnap.reload}
                  />
                )}

                {tab === "workers" && (
                  <WorkersTab
                    members={members}
                    loading={!currentRoster}
                    key={snap.mission}
                    mission={snap.mission}
                    snapshot={snap}
                    selectedMemberName={subId}
                    canControl={canControl}
                    canOpenPools={canOpenPools}
                    onSelectMember={(name) => jumpToTab("workers", name)}
                    onReload={missionSnap.reload}
                  />
                )}

                {tab === "board" && (
                  <BoardTab
                    members={members}
                    key={snap.mission}
                    viewerId={viewerId}
                    mission={snap.mission}
                    snapshot={snap}
                    activeChannel={subId ?? "main"}
                    highlightSeq={highlightSeq}
                    canPost={canPost}
                    onSelectChannel={(chan) => jumpToTab("board", chan)}
                    onJumpSeq={(seq) => jumpToTab("board", subId ?? "main", seq)}
                    onReload={missionSnap.reload}
                  />
                )}

                {tab === "reel" && (
                  <ReelTab
                    key={snap.mission}
                    mission={snap.mission}
                    snapshot={snap}
                    selectedCaptureId={subId}
                    onSelectCapture={(capId) => jumpToTab("reel", capId)}
                    onJumpSeq={(seq) => jumpToTab("board", "main", seq)}
                  />
                )}

                {tab === "decisions" && (
                  <DecisionsTab
                    key={snap.mission}
                    mission={snap.mission}
                    snapshot={snap}
                    canAnswer={canAnswer}
                    onJumpSeq={(seq) => jumpToTab("board", "main", seq)}
                    onReload={missionSnap.reload}
                  />
                )}

                {tab === "history" && (
                  <HistoryView key={snap.mission} mission={snap.mission} rev={subId} />
                )}
              </div>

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
                  if (isFull) listSnap.reload();
                }}
              />
            </>
          ) : null}
        </main>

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

export const SwarmMissionsScreen = defineScreen<SwarmMissionsParams>({
  id: "swarm.missions",
  title: "Свормы",
  layouts: ["full", "pane"],
  component: SwarmMissionsView,
});

export const SwarmMissionScreen = defineScreen<SwarmMissionParams>({
  id: "swarm.mission",
  title: "Сворм",
  layouts: ["full", "pane", "card"],
  component: SwarmMissionView,
});

export const screens = {
  "swarm.missions": SwarmMissionsScreen,
  "swarm.mission": SwarmMissionScreen,
} as const;

export const uiModule: UiModuleBundle = {
  id: "swarm",
  screens,
};

export default uiModule;
