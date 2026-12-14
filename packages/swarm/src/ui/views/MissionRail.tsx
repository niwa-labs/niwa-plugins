import { Avatar } from "./Mascot.tsx";
import { useMemo } from "react";
import type { MemberView, MissionRow } from "../contracts.ts";
import { groupMissions, type GroupedMissions } from "../state-utils.ts";
import { cleanText, projectLabel } from "../text.ts";
import { Icon } from "./Icons.tsx";

export { groupMissions, type GroupedMissions };

export interface MissionRailProps {
  readonly members: readonly MemberView[];
  readonly missions: readonly MissionRow[];
  readonly selectedMissionId: string | null;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly drawerOpen: boolean;
  readonly canLaunch: boolean;
  readonly onSelect: (row: MissionRow) => void;
  readonly onNewSwarm: () => void;
  readonly onLoadMore: () => void;
  readonly onCloseDrawer: () => void;
}

function MissionListItem({
  members,
  row,
  selected,
  onSelect,
}: {
  readonly members: readonly MemberView[];
  readonly row: MissionRow;
  readonly selected: boolean;
  readonly onSelect: (row: MissionRow) => void;
}) {
  const fraction = row.progress?.fraction;
  const pct =
    typeof fraction === "number" && Number.isFinite(fraction)
      ? Math.max(0, Math.min(100, Math.round(fraction * 100)))
      : null;
  const isTerminalCancelled = row.state === "cancelled" || row.state === "failed";
  const label = cleanText(row.title, 72, "Сворм без названия");
  const proj = projectLabel(row.project?.label || row.project?.id, "Проект");

  return (
    <li>
      <button
        type="button"
        className="ss-mission-item"
        aria-current={selected ? "page" : undefined}
        aria-label={`${label}, проект ${proj}, активных воркеров: ${row.activeWorkers}${row.attention ? ", требует внимания" : ""}`}
        onClick={() => onSelect(row)}
      >
        <div className="ss-mission-top">
          <span className="ss-state-dot" data-state={row.state} aria-hidden="true" />
          <span className="ss-mission-title">{label}</span>
          {row.attention && (
            <span
              className="ss-attn-dot"
              role="img"
              aria-label="Требует внимания"
              title="Требует внимания"
            />
          )}
        </div>
        {selected && row.state === "running" && (
          <span className="ss-cast">
            {members
              .filter((m) => m.state === "working")
              .slice(0, 6)
              .map((m) => (
                <Avatar key={m.id} mission={row.mission} member={m} size={32} />
              ))}
          </span>
        )}
        <div className="ss-mission-meta">
          <span className="ss-project-pill" title={proj}>
            <Icon name="repo" size={11} />
            <span>{proj}</span>
          </span>
          <span className="ss-num" title="Активные воркеры">
            {row.activeWorkers} акт.
            {pct !== null && !isTerminalCancelled
              ? ` · ${pct}%`
              : pct === null && row.state === "running"
                ? " · план"
                : ""}
          </span>
        </div>
        <div
          className="ss-mini-bar"
          role="progressbar"
          aria-label="Прогресс критического пути"
          aria-valuenow={pct ?? undefined}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          {isTerminalCancelled ? (
            <div className="ss-mini-bar-fill" style={{ width: "0%" }} />
          ) : pct === null ? (
            <div className="ss-mini-bar-indeterminate" />
          ) : (
            <div className="ss-mini-bar-fill" style={{ width: `${pct}%` }} />
          )}
        </div>
      </button>
    </li>
  );
}

function RailGroup({
  members,
  title,
  items,
  selectedMissionId,
  onSelect,
}: {
  readonly members: readonly MemberView[];
  readonly title: string;
  readonly items: readonly MissionRow[];
  readonly selectedMissionId: string | null;
  readonly onSelect: (row: MissionRow) => void;
}) {
  if (items.length === 0) return null;
  return (
    <section aria-label={title}>
      <div className="ss-rail-group-title">
        <span>{title}</span>
        <span className="ss-num">{items.length}</span>
      </div>
      <ul className="ss-rail-list">
        {items.map((row) => (
          <MissionListItem
            members={members}
            key={row.mission}
            row={row}
            selected={row.mission === selectedMissionId}
            onSelect={onSelect}
          />
        ))}
      </ul>
    </section>
  );
}

export function MissionRail({
  members,
  missions,
  selectedMissionId,
  loading,
  hasMore,
  loadingMore,
  drawerOpen,
  canLaunch,
  onSelect,
  onNewSwarm,
  onLoadMore,
  onCloseDrawer,
}: MissionRailProps) {
  const groups = useMemo(() => groupMissions(missions), [missions]);

  return (
    <>
      <div
        className="ss-drawer-backdrop"
        data-open={drawerOpen ? "true" : "false"}
        aria-hidden={!drawerOpen}
        onClick={onCloseDrawer}
      />
      <aside className="ss-rail" data-open={drawerOpen ? "true" : "false"} aria-label="Свормы">
        <div className="ss-rail-head">
          <div className="ss-brand">
            <span className="ss-brand-mark" aria-hidden="true">
              <Icon name="swarm" size={16} />
            </span>
            <span>Свормы</span>
          </div>
          {drawerOpen && (
            <button
              type="button"
              className="ss-btn"
              data-variant="ghost"
              aria-label="Закрыть список свормов"
              onClick={onCloseDrawer}
            >
              <Icon name="cross" size={15} />
            </button>
          )}
        </div>

        <button
          type="button"
          className="ss-new-btn"
          disabled={!canLaunch}
          title={canLaunch ? "Запустить новый независимый сворм" : "Нет прав на запуск нового сворма"}
          onClick={() => {
            onCloseDrawer();
            onNewSwarm();
          }}
        >
          <Icon name="plus" size={16} />
          <span>Новый сворм</span>
        </button>

        <div className="ss-rail-scroll">
          {loading && missions.length === 0 ? (
            <p className="ss-header-sub" style={{ padding: "8px 6px" }}>
              Загружаю список свормов…
            </p>
          ) : missions.length === 0 ? (
            <p className="ss-header-sub" style={{ padding: "8px 6px" }}>
              Пока нет миссий. Нажмите «+ Новый сворм», чтобы запустить первую.
            </p>
          ) : (
            <>
              <RailGroup
                members={members}
                title="Активные"
                items={groups.active}
                selectedMissionId={selectedMissionId}
                onSelect={(r) => {
                  onCloseDrawer();
                  onSelect(r);
                }}
              />
              <RailGroup
                members={members}
                title="Пауза"
                items={groups.paused}
                selectedMissionId={selectedMissionId}
                onSelect={(r) => {
                  onCloseDrawer();
                  onSelect(r);
                }}
              />
              <RailGroup
                members={members}
                title="Недавние"
                items={groups.recent}
                selectedMissionId={selectedMissionId}
                onSelect={(r) => {
                  onCloseDrawer();
                  onSelect(r);
                }}
              />
            </>
          )}

          {hasMore && (
            <button type="button" className="ss-btn" disabled={loadingMore} onClick={onLoadMore}>
              {loadingMore ? "Загружаю…" : "Показать ещё"}
            </button>
          )}
        </div>
      </aside>
    </>
  );
}
