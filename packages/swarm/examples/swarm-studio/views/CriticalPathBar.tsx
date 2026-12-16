import { useMemo, useState } from "react";
import {
  ExecutionTrack,
  PhasePlan,
  type ExecutionPhase,
  type PhasePlanPhase,
  type WorkState,
} from "@niwa-labs/niwa/ui-kit";
import type {
  LaneMetric,
  MetricsSnapshot,
  MissionState,
  StageBar,
} from "../contracts.ts";
import { cleanText, formatDurationMs, formatShortTime } from "../text.ts";
import { Icon } from "./Icons.tsx";

export interface CriticalPathBarProps {
  readonly missionState: MissionState;
  readonly metrics: MetricsSnapshot;
  readonly stale: boolean;
  readonly onFocusNode?: (nodeId: string) => void;
  readonly onFocusMember?: (member: string) => void;
}

const COVERAGE_LABELS: Readonly<Record<MetricsSnapshot["coverage"], string>> = {
  exact: "Точный подсчёт раундов",
  "turn-fallback": "Единица: ходы модели (fallback)",
  "lower-bound": "Нижняя оценка (неполное покрытие)",
  none: "Нет данных телеметрии",
};

function mapStageWorkState(state: StageBar["state"]): WorkState {
  switch (state) {
    case "done":
      return "done";
    case "active":
      return "running";
    case "waiting":
      return "waiting";
    case "pending":
      return "pending";
  }
}

function mapNodeWorkState(state: LaneMetric["state"], waiting: boolean): WorkState {
  if (waiting) return "waiting";
  switch (state) {
    case "accepted":
      return "done";
    case "running":
    case "claimed":
    case "submitted":
      return "running";
    case "blocked":
      return "waiting";
    case "rejected":
      return "failed";
    case "superseded":
    case "dropped":
      return "skipped";
    default:
      return "pending";
  }
}

function formatPrimaryStepUnit(metrics: MetricsSnapshot): string {
  const c = Math.round(metrics.criticalSteps * 10) / 10;
  if (metrics.unit === "planning") return "Планирование";
  if (metrics.unit === "turns") return `${c} критических ходов`;
  if (metrics.unit === "lower-bound") return `≥${c} критических шагов`;
  return `${c} критических шагов`;
}

export function CriticalPathBar({
  missionState,
  metrics,
  stale,
  onFocusNode,
  onFocusMember,
}: CriticalPathBarProps) {
  const [expanded, setExpanded] = useState(false);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const isTerminalAborted = missionState === "cancelled" || missionState === "failed";
  const pct =
    !isTerminalAborted && typeof metrics.forecastFraction === "number" && Number.isFinite(metrics.forecastFraction)
      ? Math.max(0, Math.min(100, Math.round(metrics.forecastFraction * 100)))
      : null;

  const primaryBottleneck = metrics.bottlenecks[0] ?? null;
  const tiedBottlenecks = metrics.bottlenecks.slice(1);

  // Build segments for the Kimi-style CSS/SVG critical-path bar.
  const barSegments = useMemo(() => {
    if (metrics.isBarrierStructured && metrics.stages.length > 0) {
      const totalBaseline = metrics.stages.reduce(
        (acc, s) => acc + Math.max(1, s.baselineSpan || s.completedSpan + s.remainingSpan),
        0,
      );
      return metrics.stages.flatMap((stage) => {
        const span = Math.max(1, stage.baselineSpan || stage.completedSpan + stage.remainingSpan);
        const completed = Math.min(span, Math.max(0, stage.completedSpan));
        const rem = Math.max(0, span - completed);
        const out: {
          key: string;
          label: string;
          kind: "actual" | "active" | "forecast" | "waiting" | "synthesis";
          pctWidth: number;
          tooltip: string;
        }[] = [];
        if (completed > 0) {
          out.push({
            key: `${stage.phase}:done`,
            label: stage.title,
            kind: stage.state === "done" ? "actual" : "active",
            pctWidth: (completed / totalBaseline) * 100,
            tooltip: `${stage.title}: выполнено ${completed} из ${span}`,
          });
        }
        if (rem > 0) {
          out.push({
            key: `${stage.phase}:rem`,
            label: stage.title,
            kind: stage.waiting ? "waiting" : "forecast",
            pctWidth: (rem / totalBaseline) * 100,
            tooltip: `${stage.title}: осталось ${rem} (${stage.waiting ? "ожидание" : "прогноз"})`,
          });
        }
        return out;
      });
    }

    // Arbitrary overlapping DAG: single honest aggregate progress bar (no additive width distortion).
    const doneWidth = pct ?? 0;
    const hasWaiting = metrics.lanes.some((l) => l.waiting && l.onCriticalPath);
    const hasBlocked = metrics.lanes.some((l) => l.state === "blocked" && l.onCriticalPath);
    const segments: {
      key: string;
      label: string;
      kind: "actual" | "active" | "forecast" | "waiting" | "blocked";
      pctWidth: number;
      tooltip: string;
    }[] = [];
    if (doneWidth > 0) {
      segments.push({
        key: "agg:done",
        label: "Выполнено на критическом пути",
        kind: doneWidth >= 100 ? "actual" : "active",
        pctWidth: doneWidth,
        tooltip: `Выполнено по прогнозу: ${doneWidth}%`,
      });
    }
    const remWidth = Math.max(0, 100 - doneWidth);
    if (remWidth > 0) {
      segments.push({
        key: "agg:rem",
        label: hasBlocked ? "Заблокировано" : hasWaiting ? "Ожидание" : "Прогноз остатка",
        kind: hasBlocked ? "blocked" : hasWaiting ? "waiting" : "forecast",
        pctWidth: remWidth,
        tooltip:
          pct === null
            ? "Оценки плана ещё не зафиксированы (планирование)"
            : `Остаток по критическому пути: ${remWidth}%`,
      });
    }
    return segments;
  }, [metrics, pct]);

  // Build ui-kit ExecutionTrack & PhasePlan projections for expandable detail panel.
  const executionPhases: ExecutionPhase[] = useMemo(() => {
    return metrics.stages.map((stage) => ({
      id: stage.phase,
      title: cleanText(stage.title, 40),
      detail: `${stage.completedSpan}/${stage.baselineSpan}`,
      state: mapStageWorkState(stage.state),
      activity: stage.waiting ? "timer" : stage.state === "active" ? "working" : undefined,
      steps: metrics.lanes
        .filter((l) => l.threadId === stage.phase || l.nodeId.startsWith(stage.phase))
        .slice(0, 8)
        .map((lane) => ({
          id: lane.nodeId,
          title: cleanText(lane.title, 60),
          kind: "agent" as const,
          state: mapNodeWorkState(lane.state, lane.waiting),
          detail: lane.member ? `@${lane.member}` : undefined,
          start: lane.earliestStart,
          end: lane.earliestFinish,
        })),
    }));
  }, [metrics.stages, metrics.lanes]);

  const planPhases: PhasePlanPhase[] = useMemo(() => {
    return metrics.stages.map((stage) => {
      const stageNodes = metrics.lanes.filter(
        (l) => l.onCriticalPath || l.threadId === stage.phase,
      );
      return {
        id: stage.phase,
        title: cleanText(stage.title, 48),
        state: mapStageWorkState(stage.state),
        meta: `${stage.completedSpan}/${stage.baselineSpan}`,
        steps: stageNodes.slice(0, 6).map((l) => ({
          id: l.nodeId,
          title: cleanText(l.title, 56),
          state: mapNodeWorkState(l.state, l.waiting),
          meta: `E=${l.earliestFinish} · slack=${l.slack}`,
          detail: l.member ? `@${l.member}` : undefined,
        })),
      };
    });
  }, [metrics.stages, metrics.lanes]);

  const maxFinish = useMemo(
    () => Math.max(1, ...metrics.lanes.map((l) => l.earliestFinish)),
    [metrics.lanes],
  );

  const hoveredLane = hoveredId ? metrics.lanes.find((l) => l.nodeId === hoveredId) : null;

  const summaryAria = [
    formatPrimaryStepUnit(metrics),
    `${metrics.toolCalls} вызовов`,
    metrics.parallelism ? `${metrics.parallelism.toFixed(1)}× параллелизм` : null,
    `${metrics.activeWorkers} активных`,
    pct !== null ? `прогноз ${pct}%` : "планирование",
    `принято ${metrics.acceptedNodes} из ${metrics.requiredNodes}`,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <section className="ss-cp-card" aria-label="Критический путь и прогресс">
      <div className="ss-cp-top">
        <div className="ss-cp-phases" aria-label="Этапы критического пути">
          <span className="ss-badge" data-tone="violet">
            <Icon name="spark" size={12} />
            <span>Критический путь</span>
          </span>
          {metrics.stages.map((stage) => (
            <span
              key={stage.phase}
              className="ss-cp-phase-chip"
              data-state={stage.state}
              title={`${stage.title}: ${stage.completedSpan}/${stage.baselineSpan}`}
            >
              <span>{cleanText(stage.title, 28)}</span>
              {stage.state === "done" && <Icon name="check" size={12} />}
              {stage.state === "waiting" && <Icon name="clock" size={12} />}
            </span>
          ))}
        </div>

        <div className="ss-header-title-row" style={{ gap: "6px" }}>
          {metrics.replanMarker && (
            <span
              className="ss-badge"
              data-tone="violet"
              title={`Перепланирование с rev ${metrics.replanMarker.priorRev}: ${cleanText(metrics.replanMarker.reason, 120)}`}
            >
              План r{metrics.planRev}
              {metrics.replanMarker.deltaFraction != null
                ? ` (${metrics.replanMarker.deltaFraction >= 0 ? "+" : ""}${Math.round(metrics.replanMarker.deltaFraction * 100)}%)`
                : ""}
            </span>
          )}
          {stale && (
            <span className="ss-badge" data-tone="amber" title="Показаны последние подтверждённые метрики">
              Заморожено · {formatShortTime(metrics.asOf)}
            </span>
          )}
          <button
            type="button"
            className="ss-btn"
            data-variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <span>{expanded ? "Скрыть детали" : "Почему?"}</span>
            <Icon name={expanded ? "chevronUp" : "chevronDown"} size={14} />
          </button>
        </div>
      </div>

      {/* Segmented CSS/SVG Critical-Path Bar */}
      <div
        className="ss-cp-bar-track"
        role="progressbar"
        aria-label={summaryAria}
        aria-valuenow={pct ?? undefined}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {barSegments.map((seg) => (
          <button
            key={seg.key}
            type="button"
            className="ss-cp-seg"
            data-kind={seg.kind}
            style={{ width: `${Math.max(2, seg.pctWidth)}%` }}
            title={seg.tooltip}
            aria-label={seg.tooltip}
            onClick={() => setExpanded(true)}
          />
        ))}
      </div>

      {/* Telemetry line 1 & line 2 */}
      <div className="ss-cp-telemetry">
        <div className="ss-num">
          <strong>{formatPrimaryStepUnit(metrics)}</strong>
          {" · "}
          <span>{metrics.toolCalls} вызовов</span>
          {metrics.parallelism != null && (
            <>
              {" · "}
              <strong>{metrics.parallelism.toFixed(1)}×</strong> параллелизм
            </>
          )}
          {" · "}
          <span>{metrics.activeWorkers} активных</span>
        </div>

        <div className="ss-tabular" style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <span>
            {isTerminalAborted ? (
              <strong>Остановлен</strong>
            ) : pct !== null ? (
              <>
                Прогноз <strong className="ss-num">{pct}%</strong>
              </>
            ) : (
              <strong>Планирование</strong>
            )}
          </span>
          {"·"}
          <span className="ss-num">
            Принято <strong>{metrics.acceptedNodes}/{metrics.requiredNodes}</strong>
          </span>
          {primaryBottleneck && (
            <>
              {"·"}
              <span>
                Узкое место:{" "}
                <button
                  type="button"
                  className="ss-seq-link"
                  onClick={() => {
                    if (primaryBottleneck.member && onFocusMember) {
                      onFocusMember(primaryBottleneck.member);
                    } else if (onFocusNode) {
                      onFocusNode(primaryBottleneck.nodeId);
                    } else {
                      setExpanded(true);
                    }
                  }}
                >
                  {primaryBottleneck.member
                    ? `@${primaryBottleneck.member}`
                    : cleanText(primaryBottleneck.title, 36)}
                </button>
              </span>
            </>
          )}
        </div>
      </div>

      {/* Expandable Critical-Path Detail Panel */}
      {expanded && (
        <div className="ss-cp-detail">
          <div className="ss-header-title-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
            <div className="ss-header-title-row" style={{ gap: "6px" }}>
              <span className="ss-badge" data-tone={metrics.coverage === "exact" ? "mint" : "amber"}>
                {COVERAGE_LABELS[metrics.coverage]}
              </span>
              <span className="ss-badge ss-num">
                Всего работы W={metrics.totalWork} · Координация {metrics.coordinationCalls}
                {metrics.overheadWork > 0 ? ` · Вне плана ${metrics.overheadWork}` : ""}
              </span>
            </div>

            <div className="ss-header-title-row ss-num" style={{ gap: "8px", fontSize: "12px", color: "var(--ss-fg-muted)" }}>
              <span>Выполнение: {formatDurationMs(metrics.timeBreakdown.executionMs)}</span>
              <span>· Ожидание: {formatDurationMs(metrics.timeBreakdown.operationWaitMs)}</span>
              <span>· Решения: {formatDurationMs(metrics.timeBreakdown.humanWaitMs)}</span>
              <span>· Сборка: {formatDurationMs(metrics.timeBreakdown.buildMs)}</span>
            </div>
          </div>

          {/* Limiting chain & tied paths */}
          <div className="ss-header-title-row" style={{ gap: "8px", flexWrap: "wrap" }}>
            <strong style={{ fontSize: "12.5px" }}>Ограничивающая цепочка:</strong>
            {metrics.criticalChain.length === 0 ? (
              <span className="ss-header-sub">Нет завершённых или активных узлов на критическом пути.</span>
            ) : (
              metrics.criticalChain.map((nodeId, idx) => (
                <span key={nodeId} style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                  {idx > 0 && <span aria-hidden="true">→</span>}
                  <button
                    type="button"
                    className="ss-seq-link"
                    onClick={() => onFocusNode?.(nodeId)}
                  >
                    {cleanText(nodeId, 32)}
                  </button>
                </span>
              ))
            )}
          </div>

          {(metrics.tiedPaths.length > 0 || tiedBottlenecks.length > 0) && (
            <div className="ss-header-sub" style={{ fontSize: "12.5px" }}>
              <strong>Параллельные равные пути ({metrics.tiedPaths.length}):</strong>{" "}
              {tiedBottlenecks.length > 0
                ? tiedBottlenecks
                    .map((b) => (b.member ? `@${b.member} (${cleanText(b.title, 32)})` : cleanText(b.title, 36)))
                    .join(", ")
                : metrics.tiedPaths.map((p) => p.join(" → ")).join(" | ")}
            </div>
          )}

          {/* Earliest-start lane diagram (especially important for overlapping DAGs) */}
          {metrics.lanes.length > 0 && (
            <div className="ss-lane-grid" aria-label="Диаграмма дорожек по раннему старту">
              {metrics.lanes.slice(0, 12).map((lane) => {
                const leftPct = (lane.earliestStart / maxFinish) * 100;
                const widthPct = Math.max(
                  4,
                  ((Math.max(lane.earliestFinish - lane.earliestStart, 0.5)) / maxFinish) * 100,
                );
                const tip = `b=${lane.weight}, r=${lane.residual ?? "?"}, E=${lane.earliestFinish}, slack=${lane.slack}`;
                return (
                  <div
                    key={lane.nodeId}
                    className="ss-lane-row"
                    onMouseEnter={() => setHoveredId(lane.nodeId)}
                    onMouseLeave={() => setHoveredId(null)}
                  >
                    <button
                      type="button"
                      className="ss-btn"
                      data-variant="ghost"
                      style={{ justifyContent: "flex-start", padding: "2px 6px", minHeight: "26px" }}
                      title={tip}
                      onClick={() => onFocusNode?.(lane.nodeId)}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {cleanText(lane.title, 26)}
                      </span>
                    </button>
                    <div className="ss-lane-track" title={tip}>
                      <div
                        className="ss-lane-bar"
                        data-critical={lane.onCriticalPath ? "true" : "false"}
                        data-state={lane.waiting ? "waiting-op" : lane.state}
                        style={{ left: `${leftPct}%`, width: `${Math.min(100 - leftPct, widthPct)}%` }}
                      />
                    </div>
                    <span className="ss-num" style={{ color: "var(--ss-fg-muted)", textAlign: "right" }}>
                      {lane.onCriticalPath ? "slack 0" : `+${lane.slack}`}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {hoveredLane && (
            <div className="ss-banner ss-num" style={{ padding: "6px 10px", fontSize: "12px" }}>
              <span>
                <strong>{cleanText(hoveredLane.title, 48)}</strong>
                {hoveredLane.member ? ` · @${hoveredLane.member}` : ""}
              </span>
              <span>
                w={hoveredLane.weight} · r={hoveredLane.residual ?? "?"} · E={hoveredLane.earliestFinish} · slack={hoveredLane.slack}
              </span>
            </div>
          )}

          {/* Shared ui-kit ExecutionTrack & PhasePlan for visual consistency with Cockpit */}
          {executionPhases.length > 0 && (
            <div style={{ display: "grid", gap: "10px" }}>
              <ExecutionTrack phases={executionPhases} orientation="horizontal" />
              <details>
                <summary style={{ cursor: "pointer", fontSize: "12.5px", color: "var(--ss-fg-muted)" }}>
                  Структура фаз и узлов (r{metrics.planRev})
                </summary>
                <div style={{ marginTop: "8px" }}>
                  <PhasePlan phases={planPhases} />
                </div>
              </details>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
