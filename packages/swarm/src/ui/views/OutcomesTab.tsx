import { useEffect, useState } from "react";
import { useNiwa } from "@niwa-labs/niwa/ui";
import {
  DiffView,
  GuardButton,
  GuardNotice,
  StateRing,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceLine,
  TraceTitle,
  WorkflowRunRail,
  useGuardedAction,
  type WorkState,
} from "@niwa-labs/niwa/ui-kit";
import { callSwarm, formatError, newIdempotencyKey } from "../client.ts";
import type {
  Ack,
  ArtifactReadResult,
  EdgeView,
  MissionSnapshot,
  NodeView,
  SwarmEvidenceItem,
  SwarmThreadResult,
  ThreadView,
  WorkspaceView,
} from "../contracts.ts";
import { cleanText, formatDateTime } from "../text.ts";
import { Icon } from "./Icons.tsx";

export interface OutcomesTabProps {
  readonly mission: string;
  readonly snapshot: MissionSnapshot;
  readonly selectedThreadId: string | null;
  readonly canLand: boolean;
  readonly onSelectThread: (threadId: string | null) => void;
  readonly onJumpSeq: (seq: number) => void;
  readonly onReload: () => void;
}

function threadWorkState(state: ThreadView["state"]): WorkState {
  switch (state) {
    case "accepted":
      return "done";
    case "active":
      return "running";
    case "blocked":
      return "waiting";
    default:
      return "pending";
  }
}

function nodeWorkState(state: NodeView["state"]): WorkState {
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

function LandWorkspaceButton({
  mission,
  rev,
  workspace,
  onDone,
}: {
  readonly mission: string;
  readonly rev: number;
  readonly workspace: WorkspaceView;
  readonly onDone: () => void;
}) {
  const client = useNiwa();
  const [status, setStatus] = useState("");
  const guard = useGuardedAction({
    onConfirm: () => {
      void (async () => {
        try {
          setStatus("Выполняю перенос…");
          await callSwarm<Ack>(client, "swarm.land", {
            mission,
            key: newIdempotencyKey("land"),
            expectedRev: rev,
            workspace: workspace.id,
            base: workspace.base,
            digest: workspace.landedRef ?? workspace.id,
            approval: "owner-studio-confirmed",
          });
          setStatus("Запрос на перенос принят.");
          onDone();
        } catch (err) {
          setStatus(formatError(err));
        }
      })();
    },
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
      <div className="ss-header-title-row" style={{ gap: "6px" }}>
        <GuardButton
          guard={guard}
          icon={<Icon name="branch" size={14} />}
          label={`Интегрировать рабочую копию ${workspace.id}`}
        />
        <span style={{ fontSize: "12.5px" }}>Интегрировать</span>
      </div>
      <GuardNotice
        guard={guard}
        consequence={`Перенести подтверждённый результат из ${workspace.id} в базу ${workspace.base}.`}
        pending="Интеграция"
      />
      {status && <span className="ss-header-sub">{cleanText(status, 140)}</span>}
    </div>
  );
}

export function OutcomesTab({
  mission,
  snapshot,
  selectedThreadId,
  canLand,
  onSelectThread,
  onJumpSeq,
  onReload,
}: OutcomesTabProps) {
  const client = useNiwa();
  const [detailNodes, setDetailNodes] = useState<readonly NodeView[]>([]);
  const [detailEdges, setDetailEdges] = useState<readonly EdgeView[]>([]);
  const [evidenceItems, setEvidenceItems] = useState<readonly SwarmEvidenceItem[]>([]);
  const [patchText, setPatchText] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");

  const threads = snapshot.threadsPreview;
  const activeThread = threads.find((t) => t.id === selectedThreadId) ?? null;

  useEffect(() => {
    if (!selectedThreadId) {
      setDetailNodes([]);
      setDetailEdges([]);
      setEvidenceItems([]);
      setPatchText(null);
      setDetailError("");
      return;
    }

    let alive = true;
    setDetailLoading(true);
    setDetailError("");
    setPatchText(null);

    Promise.all([
      callSwarm<SwarmThreadResult>(client, "swarm.thread", { mission, thread: selectedThreadId }),
      callSwarm<{ items: SwarmEvidenceItem[] }>(client, "swarm.evidence", { mission, limit: 32 }),
    ]).then(
      async ([threadRes, evRes]) => {
        if (!alive) return;
        const nodes = threadRes.nodes ?? [];
        const nodeIds = new Set(nodes.map((n) => n.id));
        const scopedEv = (evRes.items ?? []).filter((e) => nodeIds.has(e.node));
        setDetailNodes(nodes);
        setDetailEdges(threadRes.edges ?? []);
        setEvidenceItems(scopedEv);
        setDetailLoading(false);

        const diffEvidence = scopedEv.find((e) => e.kind === "diff" || e.kind === "patch");
        if (diffEvidence?.ref) {
          try {
            const chunk = await callSwarm<ArtifactReadResult>(client, "swarm.artifact.read", {
              mission,
              ref: diffEvidence.ref,
              offset: 0,
              maxBytes: 24 * 1024,
            });
            if (alive && chunk?.text) setPatchText(chunk.text);
          } catch {
            /* Optional diff preview; receipt remains visible. */
          }
        }
      },
      (err) => {
        if (!alive) return;
        setDetailLoading(false);
        setDetailError(formatError(err));
      },
    );

    return () => {
      alive = false;
    };
  }, [client, mission, selectedThreadId, snapshot.sectionRevs.plan]);

  const railStations = snapshot.metrics.stages.map((s) => ({
    title: cleanText(s.title, 24),
    state: (s.state === "done"
      ? "done"
      : s.state === "active"
        ? "running"
        : s.state === "waiting"
          ? "waiting"
          : "pending") as WorkState,
  }));

  return (
    <div className="ss-workspace" data-has-inspector={activeThread ? "true" : "false"}>
      <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
        {(snapshot.state === "completed" ||
          snapshot.workspacesPreview.some((w) => w.state === "retained" || w.state === "dirty-retained")) && (
          <div className="ss-card" style={{ borderColor: "var(--ss-mint)" }}>
            <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
              <div className="ss-header-title-row">
                <Icon name="check" size={16} />
                <strong>
                  {snapshot.state === "completed"
                    ? "Миссия завершена · принятые итоги"
                    : "Удержанные рабочие копии"}
                </strong>
              </div>
              <WorkflowRunRail phases={railStations} state={snapshot.state === "completed" ? "done" : "running"} />
            </div>
            {snapshot.goal.details && (
              <p className="ss-header-sub" style={{ color: "var(--ss-fg)" }}>
                {cleanText(snapshot.goal.details, 280)}
              </p>
            )}
            {snapshot.workspacesPreview.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                {snapshot.workspacesPreview.map((ws) => (
                  <div
                    key={ws.id}
                    className="ss-banner"
                    data-tone={ws.state === "dirty-retained" ? "amber" : undefined}
                  >
                    <div>
                      <strong className="ss-mono">{cleanText(ws.id, 36)}</strong>
                      {" · "}
                      <span>{ws.mode}</span>
                      {" · "}
                      <span className="ss-mono">база {cleanText(ws.base, 32)}</span>
                      {" · "}
                      <span className="ss-badge">{ws.state}</span>
                    </div>
                    {canLand && (ws.state === "retained" || ws.state === "dirty-retained") && (
                      <LandWorkspaceButton
                        mission={mission}
                        rev={snapshot.rev}
                        workspace={ws}
                        onDone={onReload}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {threads.length === 0 ? (
          <div className="ss-card">
            <p className="ss-header-sub">
              Координатор ещё не зафиксировал ветки результатов в графе плана.
            </p>
          </div>
        ) : (
          <div className="ss-card-grid">
            {threads.map((thread) => {
              const selected = thread.id === selectedThreadId;
              const tone =
                thread.state === "accepted"
                  ? "mint"
                  : thread.state === "blocked"
                    ? "amber"
                    : thread.state === "active"
                      ? "cyan"
                      : undefined;

              return (
                <article
                  key={thread.id}
                  className="ss-card"
                  style={{
                    borderColor: selected ? "var(--ss-cyan)" : undefined,
                    cursor: "pointer",
                  }}
                  onClick={() => onSelectThread(selected ? null : thread.id)}
                >
                  <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
                    <div className="ss-header-title-row" style={{ gap: "7px" }}>
                      <StateRing state={threadWorkState(thread.state)} />
                      <strong style={{ fontSize: "15px" }}>{cleanText(thread.title, 72)}</strong>
                    </div>
                    <span className="ss-badge ss-num" data-tone={tone}>
                      {thread.acceptedCount}/{thread.requiredCount}
                    </span>
                  </div>

                  <p className="ss-header-sub" style={{ color: "var(--ss-fg)" }}>
                    {cleanText(thread.goal, 180)}
                  </p>

                  {thread.reviewerPair && (thread.reviewerPair.writer || thread.reviewerPair.reviewer) && (
                    <div className="ss-pair">
                      <Icon name="shield" size={13} />
                      <span>
                        Автор: <strong className="ss-mono">@{thread.reviewerPair.writer ?? "—"}</strong>
                        {" → "}
                        Ревьюер:{" "}
                        <strong className="ss-mono">@{thread.reviewerPair.reviewer ?? "ожидается"}</strong>
                      </span>
                    </div>
                  )}

                  {thread.criteria.length > 0 && (
                    <ul className="ss-criteria" aria-label="Критерии приёмки">
                      {thread.criteria.slice(0, 4).map((crit, idx) => (
                        <li key={idx}>
                          <Icon name={thread.state === "accepted" ? "check" : "outcomes"} size={13} />
                          <span>{cleanText(crit, 120)}</span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {thread.ownedPaths.length > 0 && (
                    <div className="ss-path-list" aria-label="Владение областями">
                      {thread.ownedPaths.slice(0, 4).map((p) => (
                        <span key={p} className="ss-path-chip">
                          {cleanText(p, 48)}
                        </span>
                      ))}
                    </div>
                  )}

                  <div
                    className="ss-header-title-row"
                    style={{
                      justifyContent: "space-between",
                      marginTop: "auto",
                      paddingTop: "6px",
                      borderTop: "1px solid var(--ss-border)",
                    }}
                  >
                    <div className="ss-header-title-row" style={{ gap: "6px" }}>
                      {thread.nextGate && (
                        <span className="ss-badge" data-tone="violet">
                          Гейт: {cleanText(thread.nextGate, 36)}
                        </span>
                      )}
                      {thread.currentDigest && (
                        <span className="ss-badge ss-mono" title={thread.currentDigest}>
                          {thread.currentDigest.slice(0, 10)}
                        </span>
                      )}
                    </div>
                    <span className="ss-header-sub ss-num">{thread.evidenceRefs.length} доказ.</span>
                  </div>

                  {thread.blockers.length > 0 && (
                    <div className="ss-banner" data-tone="amber" style={{ padding: "6px 10px", fontSize: "12px" }}>
                      <span>Блокер: {cleanText(thread.blockers[0], 110)}</span>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {activeThread && (
        <aside className="ss-inspector" aria-label="Инспектор итога">
          <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
            <strong>{cleanText(activeThread.title, 64)}</strong>
            <button
              type="button"
              className="ss-btn"
              data-variant="ghost"
              aria-label="Закрыть инспектор итога"
              onClick={() => onSelectThread(null)}
            >
              <Icon name="cross" size={14} />
            </button>
          </div>

          <div className="ss-header-title-row" style={{ gap: "6px" }}>
            <WorkflowRunRail phases={railStations} state={threadWorkState(activeThread.state)} />
            <span className="ss-badge">Фаза: {cleanText(activeThread.phase, 30)}</span>
          </div>

          {detailLoading && <p className="ss-header-sub">Загружаю узлы и доказательства…</p>}
          {detailError && (
            <div className="ss-banner" data-tone="coral" role="alert">
              <span>{cleanText(detailError)}</span>
            </div>
          )}

          {detailNodes.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <div className="ss-rail-group-title" style={{ padding: 0 }}>
                <span>Узлы и зависимости</span>
                <span className="ss-num">{detailNodes.length}</span>
              </div>
              {detailNodes.map((node) => {
                const deps = detailEdges.filter((e) => e.succ === node.id).map((e) => e.pred);
                return (
                  <div
                    key={node.id}
                    className="ss-banner"
                    style={{ flexDirection: "column", alignItems: "stretch", gap: "4px" }}
                  >
                    <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
                      <div className="ss-header-title-row" style={{ gap: "6px" }}>
                        <StateRing state={nodeWorkState(node.state)} />
                        <strong style={{ fontSize: "13px" }}>{cleanText(node.title, 54)}</strong>
                      </div>
                      <span className="ss-badge ss-mono">{node.state}</span>
                    </div>
                    <div className="ss-header-sub ss-num" style={{ fontSize: "11.5px" }}>
                      {node.owner ? `@${node.owner}` : "не назначен"}
                      {node.reviewer ? ` → @${node.reviewer}` : ""}
                      {node.estimate != null ? ` · оценка ${node.estimate}, зачтено ${node.creditedRounds}` : ""}
                    </div>
                    {deps.length > 0 && (
                      <div className="ss-header-sub ss-mono" style={{ fontSize: "11px" }}>
                        Зависит от: {deps.join(", ")}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {patchText && (
            <div>
              <div className="ss-rail-group-title" style={{ padding: 0 }}>
                <span>Патч (ограниченный просмотр)</span>
              </div>
              <DiffView patch={patchText} layout="unified" wrap />
            </div>
          )}

          <div>
            <div className="ss-rail-group-title" style={{ padding: 0 }}>
              <span>Квитанции доказательств</span>
              <span className="ss-num">{evidenceItems.length}</span>
            </div>
            {evidenceItems.length === 0 ? (
              <p className="ss-header-sub">Доказательств пока не прикреплено.</p>
            ) : (
              <Trace>
                {evidenceItems.map((ev, idx) => {
                  const seqMatch = ev.ref.match(/^#?(\d+)$/);
                  return (
                    <TraceCollapsible key={`${ev.ref}:${idx}`}>
                      <TraceCollapsibleTrigger>
                        <TraceLine>
                          <TraceTitle>
                            {cleanText(ev.kind, 20)} · {cleanText(ev.note || ev.ref, 48)}
                          </TraceTitle>
                          <TraceDescription>{formatDateTime(ev.at)}</TraceDescription>
                        </TraceLine>
                      </TraceCollapsibleTrigger>
                      <TraceCollapsibleContent>
                        <div className="ss-num" style={{ fontSize: "12px", display: "grid", gap: "4px" }}>
                          <div>Узел: {cleanText(ev.node, 40)}</div>
                          {ev.by && <div>Автор: @{cleanText(ev.by, 32)}</div>}
                          {ev.digest && <div>Digest: {cleanText(ev.digest, 40)}</div>}
                          {seqMatch ? (
                            <button
                              type="button"
                              className="ss-seq-link"
                              onClick={() => onJumpSeq(Number(seqMatch[1]))}
                            >
                              Перейти к #{seqMatch[1]}
                            </button>
                          ) : (
                            <div>Ref: {cleanText(ev.ref, 64)}</div>
                          )}
                        </div>
                      </TraceCollapsibleContent>
                    </TraceCollapsible>
                  );
                })}
              </Trace>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
