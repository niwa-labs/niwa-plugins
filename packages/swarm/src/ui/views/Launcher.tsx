import { useEffect, useRef, useState } from "react";
import { useNiwa } from "@niwa-labs/niwa/ui";
import { callSwarm, formatError, newIdempotencyKey } from "../client.ts";
import type { LaunchResult, PreflightResult, PresetView } from "../contracts.ts";
import {
  listRegisteredRoots,
  rememberSelectedRoot,
  resolveRegisteredRoot,
  toRootPin,
  type GitRoot,
  type RootCatalog,
} from "../projects.ts";
import { cleanText, MAX_INLINE_TEXT_BYTES, utf8Bytes } from "../text.ts";
import { Icon } from "./Icons.tsx";

export interface LauncherProps {
  readonly viewerId: string;
  readonly mode: "sheet" | "page";
  readonly canLaunch: boolean;
  readonly onLaunched: (result: LaunchResult) => void;
  readonly onCancel?: () => void;
}

const WORKSPACE_LABELS: Readonly<Record<string, string>> = {
  inherit: "Общая рабочая копия",
  share: "Общий worktree группы",
  branch: "Изолированные ветки",
};

export function Launcher({
  viewerId,
  mode,
  canLaunch,
  onLaunched,
  onCancel,
}: LauncherProps) {
  const client = useNiwa();
  const [catalog, setCatalog] = useState<RootCatalog | undefined>(undefined);
  const [catalogError, setCatalogError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  const preferredRootRef = useRef<GitRoot | null | undefined>(undefined);

  const [presets, setPresets] = useState<readonly PresetView[]>([]);
  const [selectedProfile, setSelectedProfile] = useState<string>("");
  const [preflight, setPreflight] = useState<PreflightResult | undefined>(undefined);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflightError, setPreflightError] = useState("");

  const [customGoal, setCustomGoal] = useState("");
  const [showGoalEditor, setShowGoalEditor] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState("");

  const launchLockRef = useRef(false);
  const launchKeyRef = useRef<string | null>(null);

  const selectedRoot = catalog?.selected;

  // Load registered Git roots and watch root registry updates via client.on.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setCatalogError("");

    listRegisteredRoots(client, viewerId, preferredRootRef.current).then(
      (res) => {
        if (!alive) return;
        if (res.selected) preferredRootRef.current = res.selected;
        else if (preferredRootRef.current) preferredRootRef.current = null;
        setCatalog(res);
      },
      (err) => {
        if (!alive) return;
        setCatalogError(formatError(err));
      },
    );

    const stop = client.on?.("git.roots", () => {
      if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          setReloadTick((n) => n + 1);
        }, 250);
      }
    });

    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
      stop?.();
    };
  }, [client, viewerId, reloadTick]);

  // Load presets when selected root changes.
  useEffect(() => {
    if (!selectedRoot) {
      setPresets([]);
      setSelectedProfile("");
      setPreflight(undefined);
      return;
    }
    let alive = true;
    setPreflightError("");
    const pin = toRootPin(selectedRoot);
    callSwarm<{ items: PresetView[] }>(client, "swarm.presets", { rootPin: pin }).then(
      (res) => {
        if (!alive) return;
        const items = Array.isArray(res?.items) ? res.items : [];
        setPresets(items);
        setSelectedProfile((prev) =>
          items.some((p) => p.id === prev) ? prev : (items[0]?.id ?? ""),
        );
      },
      (err) => {
        if (!alive) return;
        setPresets([]);
        setPreflightError(formatError(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [client, selectedRoot?.id, selectedRoot?.rev]);

  // Run preflight whenever root or selected preset changes.
  useEffect(() => {
    if (!selectedRoot || !selectedProfile) {
      setPreflight(undefined);
      return;
    }
    let alive = true;
    setPreflightLoading(true);
    setPreflightError("");
    const pin = toRootPin(selectedRoot);
    callSwarm<PreflightResult>(client, "swarm.preflight", {
      rootPin: pin,
      profile: selectedProfile,
    }).then(
      (res) => {
        if (!alive) return;
        setPreflight(res);
        setPreflightLoading(false);
      },
      (err) => {
        if (!alive) return;
        setPreflight(undefined);
        setPreflightLoading(false);
        setPreflightError(formatError(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [client, selectedRoot?.id, selectedRoot?.rev, selectedProfile]);

  const activePreset = presets.find((p) => p.id === selectedProfile);
  const hasGoal = Boolean(customGoal.trim() || activePreset?.defaultGoal?.title);
  const blockingIssues = preflight?.blocking ?? [];
  const readyToLaunch =
    canLaunch &&
    Boolean(selectedRoot) &&
    Boolean(activePreset) &&
    !preflightLoading &&
    blockingIssues.length === 0 &&
    hasGoal &&
    !launching;

  function selectRoot(next: GitRoot) {
    if (!catalog || launching) return;
    preferredRootRef.current = next;
    launchKeyRef.current = null;
    setCatalog({ ...catalog, selected: next });
    setLaunchError("");
    void rememberSelectedRoot(client, viewerId, next.id);
  }

  async function runLaunch(overrideGoal?: string) {
    if (!selectedRoot || !activePreset || !canLaunch || launchLockRef.current) return;
    const goalText = (overrideGoal ?? customGoal).trim();
    if (!goalText && !activePreset.defaultGoal?.title) {
      setShowGoalEditor(true);
      setLaunchError("Опишите цель задачи или выберите пресет с готовой целью.");
      return;
    }
    if (goalText && utf8Bytes(goalText) > MAX_INLINE_TEXT_BYTES) {
      setLaunchError("Описание задачи слишком длинное (лимит 8 КБ). Сократите формулировку.");
      return;
    }

    launchLockRef.current = true;
    setLaunching(true);
    setLaunchError("");

    try {
      // Re-resolve pin right before launch to catch stale registry revisions.
      const resolved = await resolveRegisteredRoot(client, selectedRoot);
      const pre = await callSwarm<PreflightResult>(client, "swarm.preflight", {
        rootPin: resolved.rootPin,
        profile: activePreset.id,
      });
      setPreflight(pre);
      if (pre.blocking.length > 0) {
        setLaunchError(pre.blocking[0] ?? "Запуск заблокирован проверкой готовности.");
        return;
      }

      // Reuse stable idempotency key on retry of the exact same intent.
      const key = launchKeyRef.current ?? newIdempotencyKey("launch");
      launchKeyRef.current = key;

      const payload: Record<string, unknown> = {
        rootPin: resolved.rootPin,
        profile: activePreset.id,
        key,
      };
      if (goalText) {
        payload.goal = goalText;
      }

      const result = await callSwarm<LaunchResult>(client, "swarm.launch", payload);
      if (!result?.mission) {
        throw new Error("Хост не вернул идентификатор новой миссии.");
      }
      launchKeyRef.current = null;
      setCustomGoal("");
      onLaunched(result);
    } catch (err) {
      setLaunchError(formatError(err));
    } finally {
      setLaunching(false);
      launchLockRef.current = false;
    }
  }

  const content = (
    <div
      className={mode === "sheet" ? "ss-sheet" : "ss-card"}
      role={mode === "sheet" ? "dialog" : "region"}
      aria-modal={mode === "sheet" ? true : undefined}
      aria-label="Запуск нового сворма"
      data-protect={launching || Boolean(customGoal.trim()) ? "true" : undefined}
    >
      <div className="ss-header-title-row" style={{ justifyContent: "space-between" }}>
        <div>
          <h2 style={{ margin: 0, fontSize: "18px", fontWeight: 650 }}>Новый сворм</h2>
          <p className="ss-header-sub">
            Запускается независимо и не приостанавливает остальные свормы.
          </p>
        </div>
        {mode === "sheet" && onCancel && (
          <button
            type="button"
            className="ss-btn"
            data-variant="ghost"
            aria-label="Закрыть окно запуска"
            disabled={launching}
            onClick={onCancel}
          >
            <Icon name="cross" size={16} />
          </button>
        )}
      </div>

      {/* Step 1: 1-click project pills */}
      <div>
        <div className="ss-rail-group-title" style={{ paddingLeft: 0 }}>
          <span>Проект</span>
          {selectedRoot && (
            <span className="ss-badge" data-tone="mint">
              <Icon name="shield" size={12} />
              <span>
                {selectedRoot.remote
                  ? `${cleanText(selectedRoot.remote.host, 40)}/${cleanText(selectedRoot.remote.path, 52)}`
                  : "Локальный репозиторий"}{" "}
                · {cleanText(selectedRoot.base, 32)}
              </span>
            </span>
          )}
        </div>

        {catalogError ? (
          <div className="ss-banner" data-tone="coral" role="alert">
            <span>{cleanText(catalogError)}</span>
            <button type="button" className="ss-btn" onClick={() => setReloadTick((n) => n + 1)}>
              Повторить
            </button>
          </div>
        ) : !catalog ? (
          <p className="ss-header-sub">Читаю зарегистрированные проекты…</p>
        ) : catalog.roots.length === 0 ? (
          <div className="ss-banner" data-tone="amber">
            <span>Нет зарегистрированных проектов. Добавьте репозиторий в Niwa Git и обновите.</span>
            <button type="button" className="ss-btn" onClick={() => setReloadTick((n) => n + 1)}>
              Обновить
            </button>
          </div>
        ) : (
          <div className="ss-repo-pills" role="group" aria-label="Выбор проекта">
            {catalog.roots.map((root) => {
              const active = selectedRoot?.id === root.id;
              return (
                <button
                  key={root.id}
                  type="button"
                  className="ss-repo-pill"
                  aria-pressed={active}
                  disabled={launching}
                  onClick={() => selectRoot(root)}
                >
                  <Icon name="repo" size={14} />
                  <span>{cleanText(root.name, 42)}</span>
                  {root.remote === null && (
                    <span className="ss-badge" style={{ padding: "1px 6px", fontSize: "11px" }}>
                      локальный
                    </span>
                  )}
                  {active && <Icon name="check" size={14} />}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Step 2: 1-click preset cards */}
      {selectedRoot && (
        <div>
          <div className="ss-rail-group-title" style={{ paddingLeft: 0 }}>
            <span>Профиль сворма</span>
            {preflight?.resolved && (
              <span className="ss-num" style={{ textTransform: "none", letterSpacing: 0 }}>
                {preflight.resolved.dirtyCount > 0
                  ? `Несохранённых файлов: ${preflight.resolved.dirtyCount} (будут защищены)`
                  : "Рабочее дерево чистое"}
              </span>
            )}
          </div>

          {presets.length === 0 && !preflightError ? (
            <p className="ss-header-sub">Загружаю доступные профили…</p>
          ) : (
            <div className="ss-preset-grid" role="group" aria-label="Профили запуска">
              {presets.map((preset) => {
                const active = preset.id === selectedProfile;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className="ss-preset-card"
                    aria-pressed={active}
                    disabled={launching}
                    onClick={() => {
                      setSelectedProfile(preset.id);
                      launchKeyRef.current = null;
                      setLaunchError("");
                    }}
                  >
                    <div className="ss-header-title-row" style={{ justifyContent: "space-between", width: "100%" }}>
                      <strong style={{ fontSize: "14px" }}>{cleanText(preset.title, 64)}</strong>
                      {active && <Icon name="check" size={15} />}
                    </div>
                    <span className="ss-header-sub">{cleanText(preset.description, 140)}</span>
                    <div className="ss-header-title-row" style={{ gap: "6px", marginTop: "auto" }}>
                      <span className="ss-badge">
                        {WORKSPACE_LABELS[preset.workspaceMode] ?? preset.workspaceMode}
                      </span>
                      {preset.requireIndependentReview && (
                        <span className="ss-badge" data-tone="mint">
                          Независимое ревью
                        </span>
                      )}
                      <span className="ss-badge ss-num">до {preset.maxLiveMembers} ворк.</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {preflightError && (
        <div className="ss-banner" data-tone="coral" role="alert">
          <span>{cleanText(preflightError)}</span>
        </div>
      )}

      {blockingIssues.length > 0 && (
        <div
          className="ss-card"
          style={{ borderColor: "var(--ss-coral)", background: "var(--ss-soft-coral)" }}
          role="alert"
        >
          <div className="ss-header-title-row">
            <Icon name="warn" size={16} />
            <strong>Требуется проверка перед запуском</strong>
          </div>
          <ul style={{ margin: 0, paddingLeft: "18px", fontSize: "13px" }}>
            {blockingIssues.map((issue, idx) => (
              <li key={idx}>{cleanText(issue, 220)}</li>
            ))}
          </ul>
        </div>
      )}

      {preflight && preflight.risks.length > 0 && blockingIssues.length === 0 && (
        <div className="ss-banner" data-tone="amber">
          <div>
            <strong>Предупреждения preflight:</strong>{" "}
            {preflight.risks.map((r) => cleanText(r, 140)).join(" · ")}
          </div>
        </div>
      )}

      {/* Goal input */}
      {activePreset && (!activePreset.defaultGoal?.title || showGoalEditor) && (
        <div className="ss-goal-field">
          <div className="ss-rail-group-title" style={{ paddingLeft: 0 }}>
            <span>
              {activePreset.defaultGoal?.title
                ? "Уточнить цель (необязательно)"
                : "Краткая цель сворма"}
            </span>
          </div>
          <textarea
            className="ss-goal-textarea"
            rows={3}
            value={customGoal}
            disabled={launching}
            placeholder={
              activePreset.defaultGoal?.title
                ? `По умолчанию: ${cleanText(activePreset.defaultGoal.title, 80)}`
                : "Сформулируйте цель и ожидаемый результат…"
            }
            onChange={(e) => setCustomGoal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (readyToLaunch) void runLaunch(customGoal);
              }
            }}
          />
          <div className="ss-goal-hint">Enter — запустить · Shift+Enter — новая строка</div>
        </div>
      )}

      {launchError && (
        <div className="ss-banner" data-tone="coral" role="alert">
          <span>{cleanText(launchError)}</span>
        </div>
      )}

      {/* Primary 1-click action bar */}
      <div
        className="ss-header-title-row"
        style={{ justifyContent: "space-between", borderTop: "1px solid var(--ss-border)", paddingTop: "12px" }}
      >
        <div className="ss-header-title-row" style={{ gap: "8px" }}>
          {activePreset?.defaultGoal?.title && !showGoalEditor && (
            <button
              type="button"
              className="ss-btn"
              data-variant="ghost"
              disabled={launching}
              onClick={() => setShowGoalEditor(true)}
            >
              Задать свою цель…
            </button>
          )}
          {preflight?.buildProfile && (
            <span className="ss-badge" data-tone={preflight.buildProfile.ready ? "mint" : "amber"}>
              Сборка: {preflight.buildProfile.ready ? "готова" : "ограничена"}
            </span>
          )}
        </div>

        <div className="ss-header-title-row" style={{ gap: "8px" }}>
          {mode === "sheet" && onCancel && (
            <button type="button" className="ss-btn" disabled={launching} onClick={onCancel}>
              Отмена
            </button>
          )}
          <button
            type="button"
            className="ss-btn"
            data-variant="primary"
            disabled={!readyToLaunch}
            onClick={() => void runLaunch()}
          >
            <Icon name="play" size={14} />
            <span>{launching ? "Запускаю…" : "Запустить сворм"}</span>
          </button>
        </div>
      </div>
    </div>
  );

  if (mode === "sheet") {
    return (
      <div
        className="ss-sheet-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget && !launching && onCancel) onCancel();
        }}
      >
        {content}
      </div>
    );
  }
  return content;
}
