import { useEffect, useMemo, useState } from "react";
import { call, formatError, getHost } from "../bridge.ts";
import type { CaptureView, MissionSnapshot, Page } from "../contracts.ts";
import {
  cleanText,
  formatDateTime,
  isSafeImageMime,
  safeCaption,
  safeUrl,
} from "../text.ts";
import { Icon } from "./Icons.tsx";

export interface ReelTabProps {
  readonly mission: string;
  readonly snapshot: MissionSnapshot;
  readonly selectedCaptureId: string | null;
  readonly onSelectCapture: (captureId: string | null) => void;
  readonly onJumpSeq: (seq: number) => void;
}

function captureMediaUrl(capture: CaptureView, useThumb: boolean): string | null {
  if (!isSafeImageMime(capture.mime)) return null;
  const ref = useThumb && capture.thumb ? capture.thumb : capture.artifact;
  const bridge = getHost();
  if (bridge?.files?.url && !ref.startsWith("/") && !ref.startsWith("http")) {
    return safeUrl(bridge.files.url(ref));
  }
  return safeUrl(ref);
}

export function ReelTab({
  mission,
  snapshot,
  selectedCaptureId,
  onSelectCapture,
  onJumpSeq,
}: ReelTabProps) {
  const [captures, setCaptures] = useState<readonly CaptureView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [brokenIds, setBrokenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [compareMode, setCompareMode] = useState(false);
  const [comparePair, setComparePair] = useState<readonly [string | null, string | null]>([null, null]);
  const [scrubIndex, setScrubIndex] = useState(0);
  const [lightboxId, setLightboxId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    call<Page<CaptureView>>("swarm.reel", { mission, limit: 64 }).then(
      (res) => {
        if (!alive) return;
        const items = res.items ?? [];
        setCaptures(items);
        setScrubIndex(Math.max(0, items.length - 1));
        setLoading(false);
      },
      (err) => {
        if (!alive) return;
        setLoading(false);
        setError(formatError(err));
      },
    );
    const lightboxCapture = lightboxId ? captures.find((c) => c.id === lightboxId) ?? null : null;
  const lightboxUrl = lightboxCapture ? captureMediaUrl(lightboxCapture, false) : null;

  return () => {
      alive = false;
    };
  }, [mission, snapshot.sectionRevs.reel]);

  // Group captures by outcome thread.
  const grouped = useMemo(() => {
    const map = new Map<string, CaptureView[]>();
    for (const c of captures) {
      const key = c.thread ?? "Общие снимки";
      const list = map.get(key) ?? [];
      list.push(c);
      map.set(key, list);
    }
    return Array.from(map.entries());
  }, [captures]);

  const activeCapture =
    captures.find((c) => c.id === selectedCaptureId) ??
    captures[scrubIndex] ??
    null;

  const beforeCapture = comparePair[0] ? captures.find((c) => c.id === comparePair[0]) : captures[0];
  const afterCapture = comparePair[1]
    ? captures.find((c) => c.id === comparePair[1])
    : captures[captures.length - 1];

  function markBroken(id: string) {
    setBrokenIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }

  const lightboxCapture = lightboxId ? captures.find((c) => c.id === lightboxId) ?? null : null;
  const lightboxUrl = lightboxCapture ? captureMediaUrl(lightboxCapture, false) : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
        <div className="ss-header-title-row" style={{ gap: "8px" }}>
          <strong style={{ fontSize: "15px" }}>Лента скриншотов</strong>
          <span className="ss-badge ss-num">{captures.length} снимков</span>
        </div>
        {captures.length >= 2 && (
          <button
            type="button"
            className="ss-btn"
            data-variant={compareMode ? "primary" : undefined}
            onClick={() => setCompareMode((v) => !v)}
          >
            <Icon name="diff" size={14} />
            <span>{compareMode ? "Выйти из сравнения" : "До / После"}</span>
          </button>
        )}
      </div>

      {error && (
        <div className="ss-banner" data-tone="coral" role="alert">
          <span>{cleanText(error)}</span>
        </div>
      )}

      {loading && captures.length === 0 ? (
        <div className="ss-card">
          <p className="ss-header-sub">Загружаю подтверждённые снимки…</p>
        </div>
      ) : captures.length === 0 ? (
        <div className="ss-card">
          <p className="ss-header-sub">
            В этом сворме пока нет проверенных скриншотов. Воркеры добавляют снимки через swarm.capture (PNG/JPEG/WebP).
          </p>
        </div>
      ) : (
        <>
          {/* Timeline scrubber */}
          <div className="ss-card">
            <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
              <span className="ss-header-sub">
                Таймлайн снимков ({scrubIndex + 1} из {captures.length})
              </span>
              {activeCapture && (
                <div className="ss-header-title-row" style={{ gap: "6px" }}>
                  <span className="ss-badge ss-mono">@{activeCapture.member}</span>
                  {activeCapture.seq > 0 && (
                    <button
                      type="button"
                      className="ss-seq-link"
                      onClick={() => onJumpSeq(activeCapture.seq)}
                    >
                      На доску #{activeCapture.seq}
                    </button>
                  )}
                </div>
              )}
            </div>
            <input
              type="range"
              aria-label="Перемотка ленты скриншотов"
              min={0}
              max={Math.max(0, captures.length - 1)}
              value={Math.min(scrubIndex, Math.max(0, captures.length - 1))}
              onChange={(e) => {
                const idx = Number(e.target.value);
                setScrubIndex(idx);
                const cap = captures[idx];
                if (cap) onSelectCapture(cap.id);
              }}
            />
          </div>

          {/* Before / After comparison view */}
          {compareMode && beforeCapture && afterCapture && (
            <div className="ss-card">
              <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
                <strong>Сравнение До / После</strong>
                <div className="ss-header-title-row" style={{ gap: "6px" }}>
                  <select
                    className="ss-select"
                    aria-label="Снимок До"
                    value={beforeCapture.id}
                    onChange={(e) => setComparePair([e.target.value, afterCapture.id])}
                  >
                    {captures.map((c) => (
                      <option key={c.id} value={c.id}>
                        #{c.seq || c.id} · {safeCaption(c.caption, 36)}
                      </option>
                    ))}
                  </select>
                  <select
                    className="ss-select"
                    aria-label="Снимок После"
                    value={afterCapture.id}
                    onChange={(e) => setComparePair([beforeCapture.id, e.target.value])}
                  >
                    {captures.map((c) => (
                      <option key={c.id} value={c.id}>
                        #{c.seq || c.id} · {safeCaption(c.caption, 36)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="ss-compare-grid">
                {[
                  { label: "До", item: beforeCapture },
                  { label: "После", item: afterCapture },
                ].map(({ label, item }) => {
                  const url = captureMediaUrl(item, false);
                  const broken = !url || brokenIds.has(item.id);
                  const lightboxCapture = lightboxId ? captures.find((c) => c.id === lightboxId) ?? null : null;
  const lightboxUrl = lightboxCapture ? captureMediaUrl(lightboxCapture, false) : null;

  return (
                    <div key={label + item.id} className="ss-capture-card">
                      <div className="ss-capture-media">
                        {broken ? (
                          <div style={{ padding: "16px", textAlign: "center", color: "var(--ss-fg-muted)" }}>
                            <Icon name="image" size={24} />
                            <div style={{ marginTop: "6px", fontSize: "12px" }}>
                              Файл недоступен · digest {item.digest.slice(0, 10)}
                            </div>
                          </div>
                        ) : (
                          <img
                            src={url}
                            alt={safeCaption(item.caption)}
                            onError={() => markBroken(item.id)}
                          />
                        )}
                      </div>
                      <div style={{ padding: "10px 12px", fontSize: "12.5px" }}>
                        <strong>{label}:</strong> {safeCaption(item.caption)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Grouped gallery cards */}
          {grouped.map(([groupName, items]) => (
            <section key={groupName} style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              <div className="ss-rail-group-title" style={{ paddingLeft: 0 }}>
                <span>{cleanText(groupName, 60)}</span>
                <span className="ss-num">{items.length}</span>
              </div>
              <div className="ss-reel-grid">
                {items.map((cap) => {
                  const thumbUrl = captureMediaUrl(cap, true);
                  const broken = !thumbUrl || brokenIds.has(cap.id);
                  const lightboxCapture = lightboxId ? captures.find((c) => c.id === lightboxId) ?? null : null;
  const lightboxUrl = lightboxCapture ? captureMediaUrl(lightboxCapture, false) : null;

  return (
                    <article
                      key={cap.id}
                      className="ss-capture-card"
                      style={{
                        borderColor: cap.id === selectedCaptureId ? "var(--ss-cyan)" : undefined,
                      }}
                    >
                      <div
                        className="ss-capture-media"
                        style={{ cursor: "pointer" }}
                        onClick={() => {
                          onSelectCapture(cap.id);
                          setLightboxId(cap.id);
                        }}
                      >
                        {broken ? (
                          <div style={{ padding: "16px", textAlign: "center", color: "var(--ss-fg-muted)" }}>
                            <Icon name="image" size={22} />
                            <div style={{ marginTop: "6px", fontSize: "12px" }}>
                              Квитанция сохранена
                            </div>
                            <div className="ss-mono" style={{ fontSize: "11px" }}>
                              {cap.digest.slice(0, 12)}
                            </div>
                          </div>
                        ) : (
                          <img
                            src={thumbUrl}
                            alt={safeCaption(cap.caption)}
                            loading="lazy"
                            onError={() => markBroken(cap.id)}
                          />
                        )}
                      </div>
                      <div style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: "6px" }}>
                        <div style={{ fontSize: "13px", fontWeight: 560 }}>
                          {safeCaption(cap.caption, 120)}
                        </div>
                        <div className="ss-header-title-row ss-num" style={{ justifyContent: "space-between", fontSize: "11.5px", color: "var(--ss-fg-muted)" }}>
                          <span>@{cap.member} · {formatDateTime(cap.at)}</span>
                          {cap.seq > 0 && (
                            <button
                              type="button"
                              className="ss-seq-link"
                              onClick={() => onJumpSeq(cap.seq)}
                            >
                              #{cap.seq}
                            </button>
                          )}
                        </div>
                        <div className="ss-header-title-row ss-mono" style={{ justifyContent: "space-between", fontSize: "11px", color: "var(--ss-fg-muted)" }}>
                          <span>{cap.mime}</span>
                          <span title={cap.digest}>{cap.digest.slice(0, 10)}</span>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
        </>
      )}

      {/* Full-image Lightbox Modal */}
      {lightboxCapture && (
        <div
          className="ss-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Просмотр скриншота"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLightboxId(null);
          }}
        >
          <div className="ss-sheet">
            <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
              <strong>{safeCaption(lightboxCapture.caption, 140)}</strong>
              <button
                type="button"
                className="ss-btn"
                data-variant="ghost"
                aria-label="Закрыть просмотр"
                onClick={() => setLightboxId(null)}
              >
                <Icon name="cross" size={16} />
              </button>
            </div>
            <div className="ss-capture-media" style={{ aspectRatio: "auto", minHeight: "240px", maxHeight: "65vh" }}>
              {!lightboxUrl || brokenIds.has(lightboxCapture.id) ? (
                <div style={{ padding: "24px", textAlign: "center", color: "var(--ss-fg-muted)" }}>
                  <Icon name="image" size={28} />
                  <div style={{ marginTop: "8px" }}>
                    Изображение недоступно. Сохранена квитанция digest{" "}
                    <span className="ss-mono">{lightboxCapture.digest}</span>.
                  </div>
                </div>
              ) : (
                <img
                  src={lightboxUrl}
                  alt={safeCaption(lightboxCapture.caption)}
                  style={{ maxHeight: "65vh", width: "auto", maxWidth: "100%", objectFit: "contain" }}
                  onError={() => markBroken(lightboxCapture.id)}
                />
              )}
            </div>
            <div className="ss-header-title-row ss-num" style={{ justifyContent: "space-between", fontSize: "12px", color: "var(--ss-fg-muted)" }}>
              <span>
                @{lightboxCapture.member} · {formatDateTime(lightboxCapture.at)} · {lightboxCapture.mime} ·{" "}
                {lightboxCapture.digest.slice(0, 16)}
              </span>
              {lightboxCapture.seq > 0 && (
                <button
                  type="button"
                  className="ss-seq-link"
                  onClick={() => {
                    setLightboxId(null);
                    onJumpSeq(lightboxCapture.seq);
                  }}
                >
                  Перейти на доску #{lightboxCapture.seq}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
