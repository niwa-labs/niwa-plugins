import { Avatar } from "./Mascot.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  call,
  formatError,
  newIdempotencyKey,
  readAppState,
  stateKey,
  writeAppState,
} from "../bridge.ts";
import type {
  Ack,
  MemberView,
  MissionSnapshot,
  PostResult,
  PostView,
  SwarmReadPostsResult,
} from "../contracts.ts";
import {
  cleanText,
  formatShortTime,
  MAX_INLINE_TEXT_BYTES,
  parseMentions,
  projectLabel,
  utf8Bytes,
} from "../text.ts";
import { Icon } from "./Icons.tsx";

export interface CoordinatorChatProps {
  readonly members: readonly MemberView[];
  readonly viewerId: string;
  readonly mission: string;
  readonly snapshot: MissionSnapshot;
  readonly canPost: boolean;
  readonly canLiveSteer: boolean;
  readonly onJumpBoardSeq: (seq: number) => void;
  readonly onPosted: () => void;
}

interface PendingSend {
  readonly key: string;
  readonly target: string;
  readonly body: string;
  readonly replyTo?: number;
  readonly created: number;
}

export function CoordinatorChat({
  members,
  viewerId,
  mission,
  snapshot,
  canPost,
  canLiveSteer,
  onJumpBoardSeq,
  onPosted,
}: CoordinatorChatProps) {
  const [chainPosts, setChainPosts] = useState<readonly PostView[]>([]);
  const [target, setTarget] = useState<string>("coordinator");
  const [draft, setDraft] = useState<string>("");
  const [replyTo, setReplyTo] = useState<number | null>(null);
  const [liveSteer, setLiveSteer] = useState(false);
  const [sending, setSending] = useState(false);
  const [pendingSend, setPendingSend] = useState<PendingSend | null>(null);
  const [error, setError] = useState("");
  const [collapsed, setCollapsed] = useState(() =>
    typeof window !== "undefined" && window.innerHeight < 920,
  );

  // Per-(viewer, mission) view generation prevents stale responses after rapid A/B switch.
  const scopeGenRef = useRef(0);
  const draftSaveTimerRef = useRef(0);

  const isPaused = snapshot.state === "paused";
  const isClosed =
    snapshot.state === "completed" ||
    snapshot.state === "cancelled" ||
    snapshot.state === "failed" ||
    snapshot.state === "closing";

  // Restore draft and recipient target scoped strictly by (viewerId, mission).
  useEffect(() => {
    const gen = ++scopeGenRef.current;
    setDraft("");
    setTarget("coordinator");
    setReplyTo(null);
    setLiveSteer(false);
    setPendingSend(null);
    setError("");
    setChainPosts([]);

    let alive = true;
    void Promise.all([
      readAppState<string>(stateKey(viewerId, "chatDraft", mission)),
      readAppState<string>(stateKey(viewerId, "chatTarget", mission)),
    ]).then(([savedDraft, savedTarget]) => {
      if (!alive || scopeGenRef.current !== gen) return;
      if (typeof savedDraft === "string") setDraft(savedDraft);
      if (typeof savedTarget === "string" && savedTarget) setTarget(savedTarget);
    });

    return () => {
      alive = false;
    };
  }, [viewerId, mission]);

  // Fetch mission-scoped main board conversation chain.
  useEffect(() => {
    const gen = scopeGenRef.current;
    let alive = true;

    const posts = call<SwarmReadPostsResult>("swarm.read", { mission, channel: "main", limit: 40 });
    posts.catch(() => null).then(readRes => {
      if (!alive || scopeGenRef.current !== gen) return;
      if (readRes?.items) {
        // Keep owner/external addressed posts and their same-mission reply chains ordered by seq.
        const all = readRes.items;
        const ownerRoots = new Set<number>();
        for (const p of all) {
          if (p.authorKind === "owner" || p.authorKind === "external") {
            ownerRoots.add(p.rootSeq ?? p.seq);
          }
        }
        const relevant = all.filter((p) => {
          if (p.authorKind === "owner" || p.authorKind === "external") return true;
          if (p.replyTo && ownerRoots.has(p.rootSeq ?? p.replyTo)) return true;
          if (p.author === "coordinator" && (p.kind === "checkpoint" || p.kind === "result" || p.replyTo)) {
            return true;
          }
          return false;
        });
        setChainPosts(relevant.slice(-8));
      }
    });

    return () => {
      alive = false;
    };
  }, [mission, snapshot.boardSeq, snapshot.sectionRevs.board, snapshot.sectionRevs.roster]);

  function updateDraft(next: string) {
    setDraft(next);
    setError("");
    if (draftSaveTimerRef.current) window.clearTimeout(draftSaveTimerRef.current);
    const capturedMission = mission;
    const capturedViewer = viewerId;
    draftSaveTimerRef.current = window.setTimeout(() => {
      void writeAppState(stateKey(capturedViewer, "chatDraft", capturedMission), next);
    }, 350);
  }

  function updateTarget(next: string) {
    setTarget(next);
    setLiveSteer(false);
    void writeAppState(stateKey(viewerId, "chatTarget", mission), next);
  }

  const selectableMembers = useMemo(() => {
    const list = members.filter((m) => m.state !== "killed");
    if (!list.some((m) => m.name === "coordinator")) {
      return [
        { name: "coordinator", role: "coordinator", generation: 1, state: "waiting" as const },
        ...list,
      ];
    }
    return list;
  }, [members]);

  const targetMember = members.find((m) => m.name === target);
  const extraMentions = useMemo(() => parseMentions(draft), [draft]);
  const knownNames = useMemo(() => new Set(["coordinator", ...members.map((m) => m.name)]), [members]);
  const unknownMentions = extraMentions.filter(
    (m) => m.kind === "member" && !knownNames.has(m.target),
  );

  // Detect whether a post already received a coordinator/worker reply in this mission.
  const answeredSeqs = useMemo(() => {
    const set = new Set<number>();
    for (const p of chainPosts) {
      if (p.replyTo && p.authorKind === "member") set.add(p.replyTo);
    }
    return set;
  }, [chainPosts]);

  async function handleSubmit() {
    const text = draft.trim();
    if (!text || sending || isClosed || !canPost) return;
    if (unknownMentions.length > 0) {
      setError(`Неизвестный получатель в тексте: ${unknownMentions.map((m) => m.raw).join(", ")}`);
      return;
    }

    const prefix = `@${target}`;
    const hasExplicitTarget = extraMentions.some((m) => m.kind === "member" && m.target === target);
    const body = hasExplicitTarget ? text : `${prefix} ${text}`;

    if (utf8Bytes(body) > MAX_INLINE_TEXT_BYTES) {
      setError("Сообщение превышает 8 КБ. Разбейте его на две части.");
      return;
    }

    // Bind in-flight mutation strictly to its originating mission and idempotency key.
    const originMission = mission;
    const originViewer = viewerId;
    const key = newIdempotencyKey("chat");
    const targetReply = replyTo ?? undefined;

    setSending(true);
    setError("");
    setPendingSend({ key, target, body, replyTo: targetReply, created: Date.now() });

    try {
      if (liveSteer && canLiveSteer && targetMember) {
        await call<Ack>("swarm.steer", {
          mission: originMission,
          key,
          expectedRev: snapshot.rev,
          member: targetMember.name,
          gen: targetMember.generation,
          body,
          delivery: "live",
        });
      } else {
        await call<PostResult>("swarm.post", {
          mission: originMission,
          key,
          channel: "main",
          body,
          kind: "message",
          ...(targetReply ? { replyTo: targetReply } : {}),
        });
      }

      // Clear draft for the originating mission even if user switched tabs mid-flight.
      void writeAppState(stateKey(originViewer, "chatDraft", originMission), "");
      if (originMission === mission) {
        setDraft("");
        setReplyTo(null);
        setPendingSend(null);
        onPosted();
      }
    } catch (err) {
      if (originMission === mission) {
        setError(formatError(err));
        setPendingSend(null);
      }
    } finally {
      if (originMission === mission) {
        setSending(false);
      }
    }
  }

  return (
    <section
      className="ss-dock"
      aria-label="Чат с координатором сворма"
      data-protect={sending || Boolean(draft.trim()) ? "true" : undefined}
    >
      {/* Top bar of docked chat: mission context, audience & collapse */}
      <div className="ss-header-title-row" style={{ justifyContent: "space-between", fontSize: "12.5px" }}>
        <div className="ss-header-title-row" style={{ gap: "7px" }}>
          {targetMember ? <Avatar mission={mission} member={targetMember} size={34} /> : <Icon name="board" size={14} />}
          <strong>Чат с @{target}</strong>
          <span className="ss-badge">{cleanText(snapshot.title, 34)}</span>
          <span className="ss-badge">{projectLabel(snapshot.project.label)}</span>
          <span className="ss-header-sub">· Видно на доске #main</span>
        </div>

        <div className="ss-header-title-row" style={{ gap: "6px" }}>
          {isPaused && (
            <span className="ss-badge" data-tone="amber">
              Пауза · встанет в очередь
            </span>
          )}
          {isClosed && <span className="ss-badge">Только чтение</span>}
          <button
            type="button"
            className="ss-btn"
            data-variant="ghost"
            style={{ minHeight: "28px", padding: "2px 8px", fontSize: "12px" }}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((c) => !c)}
          >
            <span>{collapsed ? `Показать цепочку (${chainPosts.length})` : "Свернуть"}</span>
            <Icon name={collapsed ? "chevronUp" : "chevronDown"} size={13} />
          </button>
        </div>
      </div>

      {/* Mission-scoped reply chain */}
      {!collapsed && chainPosts.length > 0 && (
        <div className="ss-dock-chain" role="log" aria-label="Цепочка диалога в текущей миссии">
          {chainPosts.map((post) => {
            const mine = post.authorKind === "owner";
            const statusText = answeredSeqs.has(post.seq)
              ? "отвечено"
              : post.deliveryState === "delivered" || post.deliveryState === "seen"
                ? "доставлено"
                : "принято";
            return (
              <div key={post.seq} className="ss-dock-msg" data-mine={mine ? "true" : "false"}>
                <button
                  type="button"
                  className="ss-seq-link"
                  title="Открыть на доске"
                  onClick={() => onJumpBoardSeq(post.seq)}
                >
                  #{post.seq}
                </button>
                <strong className="ss-mono" style={{ fontSize: "12px", flex: "none" }}>
                  {cleanText(post.author, 24)}
                </strong>
                {post.replyTo && (
                  <span className="ss-mono" style={{ fontSize: "11px", color: "var(--ss-fg-muted)", flex: "none" }}>
                    ↪ #{post.replyTo}
                  </span>
                )}
                <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {cleanText(post.body ?? post.preview, 150)}
                </span>
                <span className="ss-header-sub ss-num" style={{ fontSize: "11px", flex: "none" }}>
                  {mine ? `${statusText} · ` : ""}
                  {formatShortTime(post.created)}
                </span>
                {!isClosed && canPost && (
                  <button
                    type="button"
                    className="ss-btn"
                    data-variant="ghost"
                    style={{ minHeight: "22px", padding: "0 6px", fontSize: "11px" }}
                    onClick={() => setReplyTo(post.seq)}
                  >
                    Ответить
                  </button>
                )}
              </div>
            );
          })}
          {pendingSend && (
            <div className="ss-dock-msg" data-mine="true" style={{ opacity: 0.72 }}>
              <span className="ss-badge">отправка…</span>
              <span>{cleanText(pendingSend.body, 140)}</span>
            </div>
          )}
        </div>
      )}

      {/* Composer form */}
      {!isClosed && (
        <form
          className="ss-dock-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
        >
          <select
            className="ss-select"
            aria-label="Получатель сообщения"
            value={target}
            disabled={sending || !canPost}
            onChange={(e) => updateTarget(e.target.value)}
          >
            {selectableMembers.map((m) => (
              <option key={m.name} value={m.name}>
                @{m.name}
              </option>
            ))}
          </select>

          <div style={{ flex: 1, minWidth: "200px", display: "flex", flexDirection: "column", gap: "4px" }}>
            {replyTo && (
              <div className="ss-header-title-row" style={{ gap: "6px", fontSize: "11.5px" }}>
                <span className="ss-badge">Ответ на #{replyTo}</span>
                <button
                  type="button"
                  className="ss-btn"
                  data-variant="ghost"
                  style={{ minHeight: "20px", padding: "0 4px", fontSize: "11px" }}
                  onClick={() => setReplyTo(null)}
                >
                  Сбросить
                </button>
              </div>
            )}
            <textarea
              className="ss-textarea"
              rows={1}
              aria-label={`Сообщение для @${target}`}
              placeholder={
                isPaused
                  ? `Написать @${target} (встанет в очередь до возобновления)…`
                  : `Сообщение для @${target}… (Enter — отправить)`
              }
              value={draft}
              disabled={sending || !canPost}
              onChange={(e) => updateDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
          </div>

          {canLiveSteer && targetMember && targetMember.state === "working" && (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                fontSize: "12px",
                color: "var(--ss-amber)",
                whiteSpace: "nowrap",
              }}
              title="Живая вставка в текущий ход поколения через swarm.steer"
            >
              <input
                type="checkbox"
                checked={liveSteer}
                disabled={sending}
                onChange={(e) => setLiveSteer(e.target.checked)}
              />
              Live g{targetMember.generation}
            </label>
          )}

          <button
            type="submit"
            className="ss-btn"
            data-variant="primary"
            disabled={!canPost || sending || !draft.trim() || unknownMentions.length > 0}
          >
            <Icon name="send" size={14} />
            <span>{sending ? "…" : "Отправить"}</span>
          </button>
        </form>
      )}

      {unknownMentions.length > 0 && (
        <div className="ss-header-sub" style={{ color: "var(--ss-amber)", fontSize: "12px" }}>
          Проверьте адресатов: {unknownMentions.map((m) => m.raw).join(", ")} не найдены в этом сворме.
        </div>
      )}

      {error && (
        <div className="ss-banner" data-tone="coral" role="alert" style={{ padding: "6px 10px", fontSize: "12px" }}>
          <span>{cleanText(error, 180)}</span>
        </div>
      )}
    </section>
  );
}
