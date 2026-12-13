import { useEffect, useMemo, useState } from "react";
import {
  answerRequest,
  formatError,
  openRequests,
} from "../bridge.ts";
import type {
  AttentionItem,
  DecisionView,
  MissionSnapshot,
  OpenRequestItem,
} from "../contracts.ts";
import { cleanText, formatDateTime } from "../text.ts";
import { Icon } from "./Icons.tsx";

export interface DecisionsTabProps {
  readonly mission: string;
  readonly snapshot: MissionSnapshot;
  readonly canAnswer: boolean;
  readonly onJumpSeq: (seq: number) => void;
  readonly onReload: () => void;
}

const PRIORITY_ORDER: Readonly<Record<AttentionItem["priority"], number>> = {
  decision: 0,
  failure: 1,
  review: 2,
  stuck: 3,
  error: 4,
  fyi: 5,
};

const PRIORITY_TONE: Readonly<Record<AttentionItem["priority"], string>> = {
  decision: "coral",
  failure: "coral",
  review: "violet",
  stuck: "amber",
  error: "coral",
  fyi: "cyan",
};

function normalizeOpenRequest(raw: unknown): OpenRequestItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id : "";
  if (!id) return null;
  const input = (r.input ?? {}) as Record<string, unknown>;
  const title = String(input.title ?? r.title ?? r.prompt ?? r.question ?? "Требуется решение");
  const detail = typeof input.detail === "string" ? input.detail : typeof r.detail === "string" ? r.detail : undefined;
  const rawOpts = Array.isArray(input.options)
    ? input.options
    : Array.isArray(r.options)
      ? r.options
      : [];
  const options = rawOpts
    .map((o) => {
      if (typeof o === "string") return { id: o, label: o };
      if (o && typeof o === "object") {
        const obj = o as { id?: unknown; label?: unknown };
        const oid = String(obj.id ?? obj.label ?? "");
        if (oid) return { id: oid, label: String(obj.label ?? oid) };
      }
      return null;
    })
    .filter((x): x is { id: string; label: string } => x !== null);
  const kind =
    input.kind === "multi"
      ? "multi"
      : input.kind === "confirm"
        ? "confirm"
        : options.length > 0
          ? "single"
          : "text";
  const from = r.from as { id?: unknown } | undefined;
  return {
    id,
    title,
    detail,
    kind,
    options,
    runId: typeof from?.id === "string" ? from.id : undefined,
    createdAt: typeof r.createdAt === "number" ? r.createdAt : undefined,
    deadline: typeof r.deadline === "number" ? r.deadline : undefined,
  };
}

function DecisionCard({
  decision,
  openReq,
  canAnswer,
  onAnswered,
}: {
  readonly decision: DecisionView;
  readonly openReq?: OpenRequestItem;
  readonly canAnswer: boolean;
  readonly onAnswered: () => void;
}) {
  const [selected, setSelected] = useState<string>(decision.options[0]?.id ?? openReq?.options[0]?.id ?? "");
  const [freeText, setFreeText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const options = decision.options.length > 0 ? decision.options : (openReq?.options ?? []);
  const requestId = decision.request ?? openReq?.id ?? null;

  async function submitAnswer() {
    if (!requestId || !canAnswer || submitting) return;
    const answerValue = options.length > 0 ? selected : freeText.trim();
    if (!answerValue) {
      setError("Выберите вариант или введите ответ.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await answerRequest(requestId, answerValue);
      onAnswered();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <article className="ss-card" data-protect={submitting || Boolean(freeText.trim()) ? "true" : undefined}>
      <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
        <div className="ss-header-title-row" style={{ gap: "7px" }}>
          <Icon name="decision" size={16} />
          <strong>{cleanText(decision.question, 160)}</strong>
        </div>
        <span
          className="ss-badge"
          data-tone={decision.state === "open" ? "coral" : decision.state === "answered" ? "mint" : undefined}
        >
          {decision.state === "open" ? "Открыто" : decision.state === "answered" ? "Решено" : decision.state}
        </span>
      </div>

      {openReq?.detail && (
        <p className="ss-header-sub">{cleanText(openReq.detail, 260)}</p>
      )}

      <div className="ss-header-sub ss-num" style={{ fontSize: "12px" }}>
        {decision.node ? `Узел: ${cleanText(decision.node, 36)} · ` : ""}
        Создано: {formatDateTime(decision.created)}
        {decision.deadline ? ` · Дедлайн: ${formatDateTime(decision.deadline)}` : ""}
      </div>

      {decision.state === "open" && requestId && (
        <>
          {options.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }} role="radiogroup">
              {options.map((opt) => (
                <label
                  key={opt.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    padding: "8px 10px",
                    borderRadius: "8px",
                    border: "1px solid var(--ss-border)",
                    background: selected === opt.id ? "var(--ss-soft-cyan)" : "var(--ss-surface-alt)",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="radio"
                    name={`dec-${decision.id}`}
                    value={opt.id}
                    checked={selected === opt.id}
                    disabled={!canAnswer || submitting}
                    onChange={() => setSelected(opt.id)}
                  />
                  <span>{cleanText(opt.label, 120)}</span>
                </label>
              ))}
            </div>
          ) : (
            <textarea
              className="ss-textarea"
              rows={2}
              placeholder="Введите ваш ответ…"
              value={freeText}
              disabled={!canAnswer || submitting}
              onChange={(e) => setFreeText(e.target.value)}
            />
          )}

          {error && (
            <div className="ss-banner" data-tone="coral" role="alert">
              <span>{cleanText(error)}</span>
            </div>
          )}

          <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
            {!canAnswer && (
              <span className="ss-header-sub">Нет прав владельца для ответа на решение.</span>
            )}
            <button
              type="button"
              className="ss-btn"
              data-variant="primary"
              disabled={!canAnswer || submitting}
              onClick={() => void submitAnswer()}
            >
              {submitting ? "Отправляю…" : "Подтвердить решение"}
            </button>
          </div>
        </>
      )}
    </article>
  );
}

export function DecisionsTab({
  mission,
  snapshot,
  canAnswer,
  onJumpSeq,
  onReload,
}: DecisionsTabProps) {
  const [hostRequests, setHostRequests] = useState<readonly OpenRequestItem[]>([]);
  const [reqError, setReqError] = useState("");

  useEffect(() => {
    let alive = true;
    setReqError("");
    openRequests({ mission }).then(
      (raw) => {
        if (!alive) return;
        const list = Array.isArray(raw) ? raw : [];
        setHostRequests(
          list
            .map(normalizeOpenRequest)
            .filter((x): x is OpenRequestItem => x !== null),
        );
      },
      (err) => {
        if (!alive) return;
        setReqError(formatError(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [mission, snapshot.sectionRevs.decisions]);

  const sortedAttention = useMemo(() => {
    return [...snapshot.attentionPreview].sort(
      (a, b) => (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9) || b.at - a.at,
    );
  }, [snapshot.attentionPreview]);

  const reqById = useMemo(
    () => new Map(hostRequests.map((r) => [r.id, r])),
    [hostRequests],
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      {reqError && (
        <div className="ss-banner" data-tone="amber" role="alert">
          <span>Не удалось синхронизировать хостовые запросы: {cleanText(reqError)}</span>
        </div>
      )}

      {/* Explicit human decisions first */}
      <section style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
        <div className="ss-rail-group-title" style={{ paddingLeft: 0 }}>
          <span>Решения владельца</span>
          <span className="ss-num">
            {snapshot.decisionsPreview.filter((d) => d.state === "open").length} открыто
          </span>
        </div>

        {snapshot.decisionsPreview.length === 0 ? (
          <div className="ss-card">
            <p className="ss-header-sub">Открытых решений по этому сворму сейчас нет.</p>
          </div>
        ) : (
          snapshot.decisionsPreview.map((dec) => (
            <DecisionCard
              key={dec.id}
              decision={dec}
              openReq={dec.request ? reqById.get(dec.request) : undefined}
              canAnswer={canAnswer}
              onAnswered={onReload}
            />
          ))
        )}
      </section>

      {/* Prioritized attention signals */}
      <section style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
        <div className="ss-rail-group-title" style={{ paddingLeft: 0 }}>
          <span>Очередь внимания (решения → сбои → ревью → простои)</span>
          <span className="ss-num">{sortedAttention.length}</span>
        </div>

        {sortedAttention.length === 0 ? (
          <div className="ss-card">
            <p className="ss-header-sub">Сигналов внимания нет — миссия движется штатно.</p>
          </div>
        ) : (
          sortedAttention.map((item) => (
            <div key={item.id} className="ss-banner">
              <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                <div className="ss-header-title-row" style={{ gap: "7px" }}>
                  <span className="ss-badge" data-tone={PRIORITY_TONE[item.priority]}>
                    {item.priority}
                  </span>
                  <strong>{cleanText(item.title, 100)}</strong>
                </div>
                <span className="ss-header-sub">{cleanText(item.detail, 200)}</span>
              </div>
              <div className="ss-header-title-row" style={{ gap: "6px" }}>
                {item.member && <span className="ss-badge ss-mono">@{item.member}</span>}
                {item.seq && (
                  <button
                    type="button"
                    className="ss-seq-link"
                    onClick={() => onJumpSeq(item.seq!)}
                  >
                    #{item.seq}
                  </button>
                )}
              </div>
            </div>
          ))
        )}
      </section>
    </div>
  );
}
