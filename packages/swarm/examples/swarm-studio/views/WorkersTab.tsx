import { Avatar } from "./Mascot.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChatComposer,
  GuardButton,
  GuardNotice,
  Markdown,
  StateRing,
  ToolCall,
  Transcript,
  useGuardedAction,
  type ToolCallState,
  type WorkState,
} from "@niwa-labs/niwa/ui-kit";
import {
  call,
  formatError,
  getHost,
  newIdempotencyKey,
  readSessionHistory,
  streamSessionLive,
  type BridgeSessionStreamEvent,
} from "../bridge.ts";
import type {
  Ack,
  ActivityEvent,
  CatalogModel,
  MemberView,
  MissionSnapshot,
} from "../contracts.ts";
import {
  cleanText,
  formatDateTime,
  formatShortTime,
  sanitizeMarkdown,
} from "../text.ts";
import { Icon } from "./Icons.tsx";
import { OperationWait } from "./OperationWait.tsx";

export interface WorkersTabProps {
  readonly loading: boolean;
  readonly members: readonly MemberView[];
  readonly mission: string;
  readonly snapshot: MissionSnapshot;
  readonly selectedMemberName: string | null;
  readonly canControl: boolean;
  readonly canOpenPools: boolean;
  readonly onSelectMember: (name: string | null) => void;
  readonly onReload: () => void;
}

interface StreamEntry {
  readonly id: string;
  readonly kind: "text" | "tool" | "event" | "gap";
  readonly title: string;
  readonly body?: string;
  readonly toolState?: ToolCallState;
  readonly at: number;
}

const MAX_STREAM_ENTRIES = 160;

function memberToWorkState(state: MemberView["state"]): WorkState {
  switch (state) {
    case "working":
    case "provisioning":
    case "switching":
      return "running";
    case "operation-wait":
    case "queued":
    case "blocked":
      return "waiting";
    case "waiting":
      return "done";
    case "stopped":
    case "retiring":
      return "stopped";
    case "killed":
      return "skipped";
  }
}

function memberStateLabel(state: MemberView["state"]): string {
  switch (state) {
    case "provisioning":
      return "Подготовка";
    case "waiting":
      return "Свободен";
    case "queued":
      return "В очереди";
    case "working":
      return "Работает";
    case "operation-wait":
      return "Ожидание операции";
    case "blocked":
      return "Заблокирован";
    case "switching":
      return "Смена модели";
    case "stopped":
      return "Остановлен";
    case "retiring":
      return "Завершается";
    case "killed":
      return "Завершён";
  }
}

function normalizeStreamEvent(ev: BridgeSessionStreamEvent, index: number): StreamEntry | null {
  if (ev.kind === "frame") {
    const data = ev.data as Record<string, unknown> | null;
    if (ev.channel === "tool" || data?.kind === "tool-call" || data?.kind === "tool-result") {
      const name = typeof data?.tool === "string" ? data.tool : typeof data?.name === "string" ? data.name : "tool";
      const statusRaw = typeof data?.status === "string" ? data.status : "running";
      const toolState: ToolCallState =
        statusRaw === "done" || statusRaw === "ok"
          ? "done"
          : statusRaw === "failed" || statusRaw === "error"
            ? "failed"
            : statusRaw === "stopped"
              ? "stopped"
              : "running";
      return {
        id: `frame:${index}:${String(data?.callId ?? name)}`,
        kind: "tool",
        title: cleanText(name, 48),
        body: data?.summary ? cleanText(data.summary, 180) : undefined,
        toolState,
        at: Date.now(),
      };
    }
    const text =
      typeof ev.data === "string"
        ? ev.data
        : typeof data?.text === "string"
          ? data.text
          : typeof data?.delta === "string"
            ? data.delta
            : null;
    if (!text) return null;
    return {
      id: `frame:${index}:${Date.now()}`,
      kind: "text",
      title: cleanText(ev.channel || "Ответ", 32),
      body: sanitizeMarkdown(text, 2000),
      at: Date.now(),
    };
  }

  const rec = ev.record;
  const data = (rec.data ?? {}) as Record<string, unknown>;
  if (rec.type.includes("tool")) {
    return {
      id: rec.id,
      kind: "tool",
      title: cleanText(data.tool ?? data.name ?? rec.type, 48),
      body: data.summary ? cleanText(data.summary, 180) : undefined,
      toolState: data.status === "failed" ? "failed" : "done",
      at: rec.at,
    };
  }
  const summary =
    typeof data.summary === "string"
      ? data.summary
      : typeof data.text === "string"
        ? data.text
        : typeof data.reason === "string"
          ? data.reason
          : rec.type;
  return {
    id: rec.id,
    kind: "event",
    title: cleanText(rec.type, 40),
    body: cleanText(summary, 240),
    at: rec.at,
  };
}

function MemberInspector({
  mission,
  rev,
  member,
  models,
  canControl,
  canOpenPools,
  onClose,
  onReload,
}: {
  readonly mission: string;
  readonly rev: number;
  readonly member: MemberView;
  readonly models: readonly CatalogModel[];
  readonly canControl: boolean;
  readonly canOpenPools: boolean;
  readonly onClose: () => void;
  readonly onReload: () => void;
}) {
  const [entries, setEntries] = useState<readonly StreamEntry[]>([]);
  const [activity, setActivity] = useState<readonly ActivityEvent[]>([]);
  const [streamGap, setStreamGap] = useState(false);
  const [steerDelivery, setSteerDelivery] = useState<"queued" | "live">("queued");
  const [actionNote, setActionNote] = useState("");
  const [actionError, setActionError] = useState("");

  // Model switch state
  const [switchOpen, setSwitchOpen] = useState(false);
  const [targetModelKey, setTargetModelKey] = useState("");
  const [allowLossy, setAllowLossy] = useState(false);

  const activeGenRef = useRef<string>("");

  // Open ONE live session stream ONLY for the currently selected member generation.
  // Cancel old stream immediately on member/generation change and discard late frames.
  useEffect(() => {
    const genTag = `${mission}:${member.name}:g${member.generation}:${member.session ?? "none"}`;
    activeGenRef.current = genTag;
    setEntries([]);
    setStreamGap(false);
    setActionError("");
    setActionNote("");

    let alive = true;
    const isCurrent = () => alive && activeGenRef.current === genTag;

    // Fetch mission-scoped activity trail for this member.
    call<{ items: ActivityEvent[] }>("swarm.activity", {
      mission,
      member: member.name,
      limit: 24,
    }).then(
      (res) => {
        if (isCurrent()) setActivity(res.items ?? []);
      },
      () => {
        if (isCurrent()) setActivity([]);
      },
    );

    if (!member.session) {
      return () => {
        alive = false;
      };
    }

    const sessionId = member.session;
    let frameCounter = 0;

    // Authoritative history read first.
    void readSessionHistory(sessionId, { limit: 40 }).then(
      (hist) => {
        if (!isCurrent()) return;
        const raw = hist as { records?: unknown[]; items?: unknown[] } | unknown[];
        const list = Array.isArray(raw)
          ? raw
          : Array.isArray(raw?.records)
            ? raw.records
            : Array.isArray(raw?.items)
              ? raw.items
              : [];
        const initial: StreamEntry[] = [];
        for (let i = 0; i < list.length; i += 1) {
          const item = list[i] as Record<string, unknown>;
          if (item && typeof item === "object" && "type" in item) {
            const mapped = normalizeStreamEvent(
              { kind: "record", record: item as never },
              i,
            );
            if (mapped) initial.push(mapped);
          } else if (item && typeof item === "object" && "text" in item) {
            initial.push({
              id: `hist:${i}`,
              kind: "text",
              title: cleanText(item.role ?? "Сообщение", 28),
              body: sanitizeMarkdown(String(item.text ?? ""), 2000),
              at: typeof item.at === "number" ? item.at : Date.now(),
            });
          }
        }
        // Preview and fast hosts can deliver live frames before the history read resolves.
        setEntries(current => {
          const seen = new Set(current.map(item => item.id));
          return [...initial.filter(item => !seen.has(item.id)), ...current].slice(-MAX_STREAM_ENTRIES);
        });
      },
      () => {
        if (isCurrent()) setStreamGap(true);
      },
    );

    if (member.state !== "working" || member.wait?.kind === "operation-wait") {
      return () => { alive = false; };
    }

    const stopStream = streamSessionLive(sessionId, (event) => {
      if (!isCurrent()) return;
      const mapped = normalizeStreamEvent(event, ++frameCounter);
      if (!mapped) return;
      setEntries((prev) => {
        if (prev.some((e) => e.id === mapped.id)) return prev;
        return [...prev.slice(-(MAX_STREAM_ENTRIES - 1)), mapped];
      });
    });

    return () => {
      alive = false;
      stopStream();
    };
  }, [mission, member.name, member.generation, member.session, member.state, member.wait?.kind]);

  const selectedCatalog = useMemo(() => {
    const found = models.find((m) => `${m.harness}:${m.model}` === targetModelKey);
    return found ?? models[0];
  }, [models, targetModelKey]);

  const isCrossHarnessSwitch =
    selectedCatalog &&
    (selectedCatalog.harness !== member.model.harness || selectedCatalog.model !== member.model.model);

  const canSwitchNow =
    canControl &&
    member.state !== "killed" &&
    member.state !== "retiring" &&
    member.state !== "operation-wait" &&
    member.state !== "working" &&
    Boolean(selectedCatalog);

  const interruptGuard = useGuardedAction({
    disabled: !canControl || member.state === "killed" || member.state === "waiting",
    onConfirm: () => {
      void (async () => {
        try {
          setActionError("");
          await call<Ack>("swarm.interrupt", {
            mission,
            key: newIdempotencyKey("int"),
            expectedRev: rev,
            member: member.name,
            gen: member.generation,
            reason: "Прервано владельцем из Swarm Studio",
          });
          setActionNote("Отправлен запрос на прерывание текущего хода.");
          onReload();
        } catch (err) {
          setActionError(formatError(err));
        }
      })();
    },
  });

  const switchGuard = useGuardedAction({
    disabled: !canSwitchNow,
    onConfirm: () => {
      if (!selectedCatalog) return;
      void (async () => {
        try {
          setActionError("");
          await call<Ack>("swarm.model", {
            mission,
            key: newIdempotencyKey("model"),
            expectedRev: rev,
            member: member.name,
            expectedGen: member.generation,
            to: {
              harness: selectedCatalog.harness,
              model: selectedCatalog.model,
              ...(selectedCatalog.efforts[0] ? { effort: selectedCatalog.efforts[0] } : {}),
            },
            ...(allowLossy ? { allowLossy: true } : {}),
          });
          setActionNote(`Запланирован переход на ${selectedCatalog.displayName} (поколение g${member.generation + 1}).`);
          setSwitchOpen(false);
          onReload();
        } catch (err) {
          setActionError(formatError(err));
        }
      })();
    },
  });

  const killGuard = useGuardedAction({
    disabled: !canControl || member.state === "killed" || member.role === "coordinator",
    onConfirm: () => {
      void (async () => {
        try {
          setActionError("");
          await call<Ack>("swarm.kill", {
            mission,
            key: newIdempotencyKey("kill"),
            expectedRev: rev,
            member: member.name,
            expectedGen: member.generation,
            reason: "Завершено владельцем из Swarm Studio",
          });
          setActionNote(`Воркер @${member.name} переведён в завершение.`);
          onReload();
        } catch (err) {
          setActionError(formatError(err));
        }
      })();
    },
  });

  const isOpWait =
    member.state === "operation-wait" || member.wait?.kind === "operation-wait";

  const selectedModelMeta = models.find(
    (m) => m.harness === member.model.harness && m.model === member.model.model,
  );
  const supportsLive = Boolean(selectedModelMeta?.supportsLiveSteer);

  return (
    <aside className="ss-inspector" aria-label={`Инспектор воркера ${member.name}`}>
      <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
        <div className="ss-header-title-row" style={{ gap: "7px" }}>
          <Avatar mission={mission} member={member} size={38} />
          <StateRing state={memberToWorkState(member.state)} />
          <strong className="ss-mono">@{member.name}</strong>
          <span className="ss-badge ss-num">g{member.generation}</span>
        </div>
        <button
          type="button"
          className="ss-btn"
          data-variant="ghost"
          aria-label="Закрыть инспектор воркера"
          onClick={onClose}
        >
          <Icon name="cross" size={14} />
        </button>
      </div>

      <div className="ss-header-title-row" style={{ gap: "6px", flexWrap: "wrap" }}>
        <span className="ss-badge">{member.role}</span>
        <span className="ss-badge ss-mono">
          {cleanText(member.model.model, 36)}
          {member.model.effort ? ` · ${member.model.effort}` : ""}
        </span>
        <span className="ss-badge">{member.workspaceMode}</span>
        {member.handoffMode && (
          <span className="ss-badge" data-tone="violet">
            перенос: {member.handoffMode}
          </span>
        )}
        {isOpWait && <OperationWait canOpenPools={canOpenPools} />}
      </div>

      <div className="ss-header-sub ss-num" style={{ fontSize: "12px" }}>
        Прочитано до #{member.lastReadSeq} · Входящих: {member.pendingInboxCount} · Активность:{" "}
        {formatDateTime(member.lastActive)}
        {member.session && getHost()?.ui?.openSession && (
          <>
            {" · "}
            <button
              type="button"
              className="ss-seq-link"
              onClick={() => getHost()?.ui?.openSession(member.session!)}
            >
              Открыть сессию ↗
            </button>
          </>
        )}
      </div>

      {/* Guarded Actions: Interrupt, Model Switch, Kill */}
      {canControl && member.state !== "killed" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px", borderTop: "1px solid var(--ss-border)", paddingTop: "10px" }}>
          <div className="ss-header-title-row" style={{ gap: "8px" }}>
            <GuardButton
              guard={interruptGuard}
              icon={<Icon name="stop" size={14} />}
              label={`Прервать текущий ход @${member.name}`}
            />
            <span style={{ fontSize: "12px", color: "var(--ss-fg-muted)" }}>Прервать</span>

            <button
              type="button"
              className="ss-btn"
              style={{ minHeight: "28px", padding: "3px 9px", fontSize: "12px" }}
              onClick={() => setSwitchOpen((v) => !v)}
            >
              <Icon name="swap" size={13} />
              <span>Модель</span>
            </button>

            {member.role !== "coordinator" && (
              <>
                <GuardButton
                  guard={killGuard}
                  icon={<Icon name="trash" size={14} />}
                  label={`Навсегда завершить воркера @${member.name}`}
                  tone="destructive"
                />
                <span style={{ fontSize: "12px", color: "var(--ss-coral)" }}>Убрать</span>
              </>
            )}
          </div>

          <GuardNotice
            guard={interruptGuard}
            consequence={`Прервать текущий активный ход @${member.name} (g${member.generation}).`}
            pending="Прерывание"
          />
          <GuardNotice
            guard={killGuard}
            consequence={`Необратимо завершить @${member.name}. Неперенесённые рабочие деревья будут сохранены.`}
            pending="Завершение воркера"
            tone="destructive"
          />

          {switchOpen && (
            <div className="ss-banner" style={{ flexDirection: "column", alignItems: "stretch", gap: "8px" }}>
              <strong style={{ fontSize: "12.5px" }}>
                Явная смена модели на безопасной границе (g{member.generation} → g{member.generation + 1})
              </strong>
              <select
                className="ss-select"
                aria-label="Выбор новой модели из каталога"
                value={selectedCatalog ? `${selectedCatalog.harness}:${selectedCatalog.model}` : ""}
                onChange={(e) => setTargetModelKey(e.target.value)}
              >
                {models.map((m) => (
                  <option key={`${m.harness}:${m.model}`} value={`${m.harness}:${m.model}`}>
                    {m.displayName} ({m.model})
                  </option>
                ))}
              </select>
              {isCrossHarnessSwitch && (
                <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px" }}>
                  <input
                    type="checkbox"
                    checked={allowLossy}
                    onChange={(e) => setAllowLossy(e.target.checked)}
                  />
                  Разрешить перенос контекста с суммаризацией (lossy handoff)
                </label>
              )}
              {!canSwitchNow && (
                <span className="ss-header-sub" style={{ fontSize: "11.5px" }}>
                  Доступно только когда воркер не выполняет ход и не ждёт операцию.
                </span>
              )}
              <div className="ss-header-title-row" style={{ gap: "8px" }}>
                <GuardButton
                  guard={switchGuard}
                  icon={<Icon name="swap" size={14} />}
                  label="Подтвердить смену модели"
                />
                <span style={{ fontSize: "12px" }}>Подтвердить смену</span>
              </div>
              <GuardNotice
                guard={switchGuard}
                consequence={`Заменить поколение g${member.generation} на ${selectedCatalog?.displayName ?? "выбранную модель"} с сохранением очереди.`}
                pending="Смена модели"
              />
            </div>
          )}
        </div>
      )}

      {actionNote && (
        <div className="ss-banner" style={{ padding: "6px 10px", fontSize: "12px" }}>
          <span>{cleanText(actionNote, 180)}</span>
        </div>
      )}
      {actionError && (
        <div className="ss-banner" data-tone="coral" role="alert" style={{ padding: "6px 10px", fontSize: "12px" }}>
          <span>{cleanText(actionError, 180)}</span>
        </div>
      )}

      {/* Live Session Stream & Transcript */}
      <div>
        <div className="ss-rail-group-title" style={{ padding: 0 }}>
          <span>Поток поколения g{member.generation}</span>
          {streamGap && (
            <span className="ss-badge" data-tone="amber">
              Пробел в истории
            </span>
          )}
        </div>
        <div className="ss-stream-box">
          <Transcript
            items={entries}
            itemKey={(item) => item.id}
            empty={
              member.session
                ? "Ожидание событий потока…"
                : "Сессия поколения ещё не привязана."
            }
            renderItem={(item) => (
              <div style={{ padding: "6px 10px", borderBottom: "1px solid var(--ss-border)" }}>
                {item.kind === "tool" ? (
                  <ToolCall
                    name={item.title}
                    state={item.toolState ?? "done"}
                    output={item.body}
                  />
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                    <div className="ss-header-title-row" style={{ justifyContent: "space-between", fontSize: "11.5px", color: "var(--ss-fg-muted)" }}>
                      <strong>{item.title}</strong>
                      <span className="ss-num">{formatShortTime(item.at)}</span>
                    </div>
                    {item.body && <Markdown text={item.body} />}
                  </div>
                )}
              </div>
            )}
          />
        </div>
      </div>

      {/* Direct Steer routed strictly through swarm.steer */}
      {canControl && member.state !== "killed" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
            <span className="ss-rail-group-title" style={{ padding: 0 }}>
              Прямое указание (swarm.steer)
            </span>
            <select
              className="ss-select"
              style={{ minHeight: "28px", padding: "2px 8px", fontSize: "11.5px" }}
              aria-label="Режим доставки указания"
              value={steerDelivery}
              onChange={(e) => setSteerDelivery(e.target.value as "queued" | "live")}
            >
              <option value="queued">В следующий ход (queued)</option>
              {supportsLive && <option value="live">Живая вставка (live)</option>}
            </select>
          </div>
          <ChatComposer
            placeholder={`Указание для @${member.name} (g${member.generation})…`}
            sendLabel="Направить"
            onSend={async (body) => {
              await call<Ack>("swarm.steer", {
                mission,
                key: newIdempotencyKey("steer"),
                expectedRev: rev,
                member: member.name,
                gen: member.generation,
                body,
                delivery: steerDelivery,
              });
              setActionNote(
                steerDelivery === "live"
                  ? "Указание отправлено в текущий ход."
                  : "Указание поставлено в очередь на следующий ход.",
              );
              onReload();
            }}
          />
        </div>
      )}

      {/* Cited mission activity trail */}
      {activity.length > 0 && (
        <div>
          <div className="ss-rail-group-title" style={{ padding: 0 }}>
            <span>Лента событий воркера</span>
          </div>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: "5px" }}>
            {activity.slice(0, 8).map((ev) => (
              <li key={ev.id} style={{ fontSize: "12px", color: "var(--ss-fg-muted)" }}>
                <span className="ss-num">{formatShortTime(ev.at)}</span> ·{" "}
                <span>{cleanText(ev.summary, 110)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </aside>
  );
}

export function WorkersTab({
  loading,
  members,
  mission,
  snapshot,
  selectedMemberName,
  canControl,
  canOpenPools,
  onSelectMember,
  onReload,
}: WorkersTabProps) {
  const [models, setModels] = useState<readonly CatalogModel[]>([]);

  useEffect(() => {
    let alive = true;
    call<{ items: CatalogModel[] }>("swarm.models", { mission }).then(
      result => { if (alive) setModels(result.items ?? []); },
      () => { if (alive) setModels([]); },
    );
    return () => { alive = false; };
  }, [mission, snapshot.sectionRevs.roster, snapshot.rev]);

  // Organize parent -> helper tree deterministically.
  const orderedTree = useMemo(() => {
    const byName = new Map(members.map((m) => [m.name, m]));
    const children = new Map<string, MemberView[]>();
    const roots: MemberView[] = [];
    for (const m of members) {
      if (m.parent && byName.has(m.parent) && m.parent !== m.name) {
        const list = children.get(m.parent) ?? [];
        list.push(m);
        children.set(m.parent, list);
      } else {
        roots.push(m);
      }
    }
    const out: { member: MemberView; depth: number }[] = [];
    const visit = (m: MemberView, depth: number) => {
      out.push({ member: m, depth });
      for (const child of children.get(m.name) ?? []) {
        visit(child, depth + 1);
      }
    };
    for (const r of roots) visit(r, 0);
    return out;
  }, [members]);

  const selectedMember =
    members.find((m) => m.name === selectedMemberName) ?? null;

  return (
    <div className="ss-workspace" data-has-inspector={selectedMember ? "true" : "false"}>
      <div className="ss-worker-tree" role="list" aria-label="Дерево воркеров сворма">
        {loading && members.length === 0 ? (
          <div className="ss-card">
            <p className="ss-header-sub">Загружаю состав воркеров…</p>
          </div>
        ) : orderedTree.length === 0 ? (
          <div className="ss-card">
            <p className="ss-header-sub">В этом сворме пока нет активных участников.</p>
          </div>
        ) : (
          orderedTree.map(({ member, depth }) => {
            const isSelected = member.name === selectedMemberName;
            const isOpWait =
              member.state === "operation-wait" || member.wait?.kind === "operation-wait";

            return (
              <div
                key={member.id}
                role="listitem"
                className={`ss-worker-row${depth > 0 ? " ss-worker-helper" : ""}`}
                aria-current={isSelected ? "true" : undefined}
              >
                <button type="button" className="ss-open-worker" aria-label={`@${member.name}`}
                  aria-expanded={isSelected} onClick={() => onSelectMember(isSelected ? null : member.name)} />
                <div className="ss-header-title-row" style={{ justifyContent: "space-between", width: "100%" }}>
                  <div className="ss-header-title-row" style={{ gap: "8px" }}>
                    <Avatar mission={mission} member={member} size={38} />
                    <StateRing state={memberToWorkState(member.state)} />
                    <strong className="ss-mono">@{member.name}</strong>
                    <span className="ss-badge">{member.role}</span>
                    <span className="ss-badge ss-mono">
                      {cleanText(member.model.model, 28)}
                      {member.model.effort ? ` · ${member.model.effort}` : ""}
                    </span>
                    <span className="ss-badge ss-num">g{member.generation}</span>
                  </div>

                  <div className="ss-header-title-row" style={{ gap: "6px" }}>
                    {isOpWait ? (
                      <OperationWait canOpenPools={canOpenPools} />
                    ) : (
                      <span
                        className="ss-badge"
                        data-tone={
                          member.state === "working"
                            ? "cyan"
                            : member.state === "waiting"
                              ? "mint"
                              : member.state === "blocked"
                                ? "coral"
                                : undefined
                        }
                      >
                        {memberStateLabel(member.state)}
                      </span>
                    )}
                  </div>
                </div>

                <div className="ss-header-title-row" style={{ justifyContent: "space-between", fontSize: "12px", color: "var(--ss-fg-muted)", width: "100%" }}>
                  <span>
                    {isOpWait ? null : member.currentActivity
                      ? cleanText(member.currentActivity, 90)
                      : member.reason
                        ? cleanText(member.reason, 90)
                        : member.wait && !isOpWait
                          ? cleanText(member.wait.label, 90)
                          : `Рабочее дерево: ${member.workspaceMode}`}
                  </span>
                  <span className="ss-num">
                    #{member.lastReadSeq}
                    {member.pendingInboxCount > 0 ? ` · +${member.pendingInboxCount} вх.` : ""}
                  </span>
                </div>

                {member.ownedPaths.length > 0 && (
                  <div className="ss-path-list">
                    {member.ownedPaths.slice(0, 4).map((p) => (
                      <span key={p} className="ss-path-chip">
                        {cleanText(p, 40)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {selectedMember && (
        <MemberInspector
          mission={mission}
          rev={snapshot.rev}
          member={selectedMember}
          models={models}
          canControl={canControl}
          canOpenPools={canOpenPools}
          onClose={() => onSelectMember(null)}
          onReload={onReload}
        />
      )}
    </div>
  );
}
