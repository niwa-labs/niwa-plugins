import { Avatar } from "./Mascot.tsx";
import { useEffect, useMemo, useState } from "react";
import { Markdown } from "@niwa-labs/niwa/ui-kit";
import {
  call,
  formatError,
  newIdempotencyKey,
  readAppState,
  stateKey,
  writeAppState,
} from "../bridge.ts";
import type {
  MemberView,
  ArtifactReadResult,
  ChannelView,
  MissionSnapshot,
  PostResult,
  PostView,
  SwarmReadPostsResult,
} from "../contracts.ts";
import {
  cleanText,
  formatShortTime,
  MAX_INLINE_TEXT_BYTES,
  parseCitations,
  parseMentions,
  sanitizeMarkdown,
  utf8Bytes,
} from "../text.ts";
import { Icon } from "./Icons.tsx";

export interface BoardTabProps {
  readonly members: readonly MemberView[];
  readonly viewerId: string;
  readonly mission: string;
  readonly snapshot: MissionSnapshot;
  readonly activeChannel: string;
  readonly highlightSeq: number | null;
  readonly canPost: boolean;
  readonly onSelectChannel: (channel: string) => void;
  readonly onJumpSeq: (seq: number) => void;
  readonly onReload: () => void;
}

const DELIVERY_LABEL: Readonly<Record<string, string>> = {
  accepted: "принято",
  pending: "в очереди",
  delivered: "доставлено",
  seen: "прочитано",
};

const KIND_LABEL: Readonly<Record<string, string>> = {
  message: "сообщение",
  brief: "бриф",
  result: "итог",
  checkpoint: "чекпоинт",
  done: "готово",
  review: "ревью",
  contract: "контракт",
  rule: "правило",
  alert: "сигнал",
  decision: "решение",
  capture: "снимок",
  system: "система",
};

export function BoardTab({
  members,
  viewerId,
  mission,
  snapshot,
  activeChannel,
  highlightSeq,
  canPost,
  onSelectChannel,
  onJumpSeq,
  onReload,
}: BoardTabProps) {
  const [posts, setPosts] = useState<readonly PostView[]>([]);
  const [channels, setChannels] = useState<readonly ChannelView[]>(snapshot.channelsPreview);
  const [filterKind, setFilterKind] = useState<"all" | "pinned" | "results">("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [expandedBodies, setExpandedBodies] = useState<Readonly<Record<number, string>>>({});

  // Quiet note / wake note composer on board
  const [noteBody, setNoteBody] = useState("");
  const [wakeMode, setWakeMode] = useState(false);
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState("");

  // Restore filter preference scoped by (viewerId, mission).
  useEffect(() => {
    let alive = true;
    setFilterKind("all");
    setExpandedBodies({});
    setNoteBody("");
    setWakeMode(false);
    setPostError("");
    void readAppState<string>(stateKey(viewerId, "boardFilter", mission)).then((saved) => {
      if (!alive) return;
      if (saved === "all" || saved === "pinned" || saved === "results") {
        setFilterKind(saved);
      }
    });
    return () => {
      alive = false;
    };
  }, [viewerId, mission]);

  function updateFilter(next: "all" | "pinned" | "results") {
    setFilterKind(next);
    void writeAppState(stateKey(viewerId, "boardFilter", mission), next);
  }

  // Load board posts for selected channel (or "*" for all channels).
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");

    Promise.all([
      call<SwarmReadPostsResult>("swarm.read", {
        mission,
        channel: activeChannel || "main",
        limit: 64,
      }),
      call<{ items?: ChannelView[] }>("swarm.channel", {
        mission,
        op: "list",
      }).catch(() => ({ items: snapshot.channelsPreview })),
    ]).then(
      ([readRes, chanRes]) => {
        if (!alive) return;
        setPosts(readRes.items ?? []);
        if (chanRes.items) setChannels(chanRes.items);
        setLoading(false);
      },
      (err) => {
        if (!alive) return;
        setLoading(false);
        setError(formatError(err));
      },
    );

    return () => {
      alive = false;
    };
  }, [mission, activeChannel, snapshot.boardSeq, snapshot.sectionRevs.board]);

  // If a highlighted #seq citation is not in the currently loaded list, fetch it sparsely via seqs[].
  useEffect(() => {
    if (!highlightSeq) return;
    if (posts.some((p) => p.seq === highlightSeq)) return;
    let alive = true;
    call<SwarmReadPostsResult>("swarm.read", {
      mission,
      seqs: [highlightSeq],
    }).then(
      (res) => {
        if (!alive || !res.items?.length) return;
        setPosts((prev) => {
          const merged = [...prev];
          for (const item of res.items) {
            if (!merged.some((p) => p.seq === item.seq)) merged.push(item);
          }
          return merged.sort((a, b) => a.seq - b.seq);
        });
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [mission, highlightSeq, posts]);

  const filteredPosts = useMemo(() => {
    return posts.filter((p) => {
      if (filterKind === "pinned") return p.kind === "rule" || p.kind === "contract";
      if (filterKind === "results") return p.kind === "result" || p.kind === "checkpoint" || p.kind === "done";
      return true;
    });
  }, [posts, filterKind]);

  const mentionsPreview = useMemo(() => parseMentions(noteBody), [noteBody]);
  const isClosed =
    snapshot.state === "completed" ||
    snapshot.state === "cancelled" ||
    snapshot.state === "failed" ||
    snapshot.state === "closing";

  async function loadFullBody(post: PostView) {
    if (!post.bodyRef) return;
    try {
      const chunk = await call<ArtifactReadResult>("swarm.artifact.read", {
        mission,
        ref: post.bodyRef,
        offset: 0,
        maxBytes: 24 * 1024,
      });
      setExpandedBodies((prev) => ({ ...prev, [post.seq]: chunk.text }));
    } catch (err) {
      setPostError(formatError(err));
    }
  }

  async function submitBoardNote() {
    const trimmed = noteBody.trim();
    if (!trimmed || posting || isClosed || !canPost) return;
    const channelTarget = activeChannel === "*" ? "main" : activeChannel || "main";
    const finalBody = wakeMode && mentionsPreview.length === 0 ? `@coordinator ${trimmed}` : trimmed;

    if (utf8Bytes(finalBody) > MAX_INLINE_TEXT_BYTES) {
      setPostError("Текст сообщения превышает 8 КБ. Сократите заметку.");
      return;
    }

    setPosting(true);
    setPostError("");
    try {
      await call<PostResult>("swarm.post", {
        mission,
        key: newIdempotencyKey("board"),
        channel: channelTarget,
        body: finalBody,
        kind: "message",
      });
      setNoteBody("");
      setWakeMode(false);
      onReload();
    } catch (err) {
      setPostError(formatError(err));
    } finally {
      setPosting(false);
    }
  }

  return (
    <div className="ss-board-layout">
      {/* Channel Rail */}
      <nav className="ss-channel-rail" aria-label="Каналы доски">
        <div className="ss-rail-group-title" style={{ padding: "4px 6px" }}>
          <span>Каналы</span>
        </div>
        <button
          type="button"
          className="ss-channel-btn"
          aria-current={activeChannel === "*" ? "true" : undefined}
          onClick={() => onSelectChannel("*")}
        >
          <span>Все каналы</span>
        </button>
        <button
          type="button"
          className="ss-channel-btn"
          aria-current={activeChannel === "main" ? "true" : undefined}
          onClick={() => onSelectChannel("main")}
        >
          <span className="ss-mono">#main</span>
        </button>
        {channels
          .filter((c) => c.name !== "main")
          .map((chan) => (
            <button
              key={chan.name}
              type="button"
              className="ss-channel-btn"
              aria-current={activeChannel === chan.name ? "true" : undefined}
              onClick={() => onSelectChannel(chan.name)}
            >
              <span className="ss-mono">#{chan.name}</span>
              <span className="ss-num" style={{ fontSize: "11px" }}>
                {chan.state === "archived"
                  ? "архив"
                  : chan.unreadCount
                    ? chan.unreadCount
                    : ""}
              </span>
            </button>
          ))}
      </nav>

      {/* Main Board Feed */}
      <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
          <div className="ss-header-title-row" style={{ gap: "6px" }}>
            <button
              type="button"
              className="ss-btn"
              data-variant={filterKind === "all" ? "primary" : undefined}
              onClick={() => updateFilter("all")}
            >
              Все ({posts.length})
            </button>
            <button
              type="button"
              className="ss-btn"
              data-variant={filterKind === "pinned" ? "primary" : undefined}
              onClick={() => updateFilter("pinned")}
            >
              <Icon name="pin" size={13} />
              <span>Правила и контракты</span>
            </button>
            <button
              type="button"
              className="ss-btn"
              data-variant={filterKind === "results" ? "primary" : undefined}
              onClick={() => updateFilter("results")}
            >
              <span>Итоги и чекпоинты</span>
            </button>
          </div>
          <span className="ss-header-sub ss-num">Голова доски: #{snapshot.boardSeq}</span>
        </div>

        {error && (
          <div className="ss-banner" data-tone="coral" role="alert">
            <span>{cleanText(error)}</span>
          </div>
        )}

        {loading && posts.length === 0 ? (
          <div className="ss-card">
            <p className="ss-header-sub">Читаю сообщения доски…</p>
          </div>
        ) : filteredPosts.length === 0 ? (
          <div className="ss-card">
            <p className="ss-header-sub">В выбранном фильтре сообщений пока нет.</p>
          </div>
        ) : (
          filteredPosts.map((post) => {
            const rawBody = expandedBodies[post.seq] ?? post.body ?? post.preview;
            const safeBody = sanitizeMarkdown(rawBody);
            const citedSeqs = Array.from(new Set([...post.refs, ...parseCitations(rawBody)]));

            return (
              <article
                key={post.seq}
                className="ss-post-card"
                data-kind={post.kind}
                data-highlighted={highlightSeq === post.seq ? "true" : "false"}
              >
                <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
                  <div className="ss-header-title-row" style={{ gap: "7px" }}>
                    <button
                      type="button"
                      className="ss-seq-link"
                      onClick={() => onJumpSeq(post.seq)}
                    >
                      #{post.seq}
                    </button>
                    {post.authorKind === "member" && members.filter(m => m.name === post.author).map(m =>
                      <Avatar key={m.id} mission={mission} member={m} size={32} />
                    )}
                    <strong className="ss-mono">{cleanText(post.author, 36)}</strong>
                    <span className="ss-badge">{post.authorKind}</span>
                    <span className="ss-badge ss-mono">#{post.channel}</span>
                    {post.kind !== "message" && (
                      <span
                        className="ss-badge"
                        data-tone={
                          post.kind === "rule" || post.kind === "contract"
                            ? "violet"
                            : post.kind === "alert"
                              ? "coral"
                              : post.kind === "result" || post.kind === "done"
                                ? "mint"
                                : "cyan"
                        }
                      >
                        {KIND_LABEL[post.kind] ?? post.kind}
                      </span>
                    )}
                    {post.replyTo && (
                      <button
                        type="button"
                        className="ss-seq-link"
                        onClick={() => onJumpSeq(post.replyTo!)}
                      >
                        ответ на #{post.replyTo}
                      </button>
                    )}
                  </div>

                  <div className="ss-header-title-row ss-num" style={{ gap: "6px", fontSize: "12px", color: "var(--ss-fg-muted)" }}>
                    {post.deliveryState && (
                      <span className="ss-badge">{DELIVERY_LABEL[post.deliveryState] ?? post.deliveryState}</span>
                    )}
                    {post.recipientCount > 0 && <span>получателей: {post.recipientCount}</span>}
                    <span>{formatShortTime(post.created)}</span>
                  </div>
                </div>

                <div style={{ fontSize: "13.5px" }}>
                  <Markdown text={safeBody} />
                </div>

                {post.truncated && post.bodyRef && !expandedBodies[post.seq] && (
                  <div>
                    <button
                      type="button"
                      className="ss-btn"
                      data-variant="ghost"
                      onClick={() => void loadFullBody(post)}
                    >
                      Показать полный текст (артефакт)
                    </button>
                  </div>
                )}

                {citedSeqs.length > 0 && (
                  <div className="ss-header-title-row" style={{ gap: "6px" }}>
                    <span className="ss-header-sub" style={{ fontSize: "12px" }}>Ссылки:</span>
                    {citedSeqs.map((seq) => (
                      <button
                        key={seq}
                        type="button"
                        className="ss-seq-link"
                        onClick={() => onJumpSeq(seq)}
                      >
                        #{seq}
                      </button>
                    ))}
                  </div>
                )}
              </article>
            );
          })
        )}

        {/* Quiet Board Note vs Wake Affordance */}
        {canPost && !isClosed && (
          <div className="ss-card" data-protect={noteBody.trim() ? "true" : undefined}>
            <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
              <strong style={{ fontSize: "13.5px" }}>
                Заметка в #{activeChannel === "*" ? "main" : activeChannel || "main"}
              </strong>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12.5px", color: "var(--ss-fg-muted)" }}>
                <input
                  type="checkbox"
                  checked={wakeMode}
                  onChange={(e) => setWakeMode(e.target.checked)}
                />
                Разбудить координатора (иначе тихая заметка)
              </label>
            </div>

            <textarea
              className="ss-textarea"
              rows={2}
              placeholder="Тихая заметка на доску… Используйте @имя или #42 для ссылок"
              value={noteBody}
              disabled={posting}
              onChange={(e) => setNoteBody(e.target.value)}
            />

            {mentionsPreview.length > 0 && (
              <div className="ss-header-sub" style={{ fontSize: "12px" }}>
                Получатели: {mentionsPreview.map((m) => m.raw).join(", ")}
              </div>
            )}

            {postError && (
              <div className="ss-banner" data-tone="coral" role="alert">
                <span>{cleanText(postError)}</span>
              </div>
            )}

            <div className="ss-header-title-row" style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                className="ss-btn"
                data-variant="primary"
                disabled={!noteBody.trim() || posting}
                onClick={() => void submitBoardNote()}
              >
                <Icon name="send" size={14} />
                <span>{posting ? "Публикую…" : wakeMode ? "Опубликовать и разбудить" : "Записать заметку"}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
