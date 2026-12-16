/**
 * Trusted product screens for `@niwa-labs/niwa-continuity`:
 * - `continuity.overview`: Living Blackboard overview (signals, workstreams, dream runs, background jobs)
 * - `continuity.workstream`: Workstream understanding, decisions, open loops, links, and sessions
 * - `continuity.triggers`: Conditional return triggers with 3-valued truth evaluation and arm/confirm/cancel
 * - `continuity.dream`: Nightly sleep-consolidation diff review pinned strictly to `(id, rev, digest)`
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  defineScreen,
  target,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
  type UiModuleBundle,
} from "@niwa-labs/niwa/ui";
import { Alert, Button, Card, CopyValue, EmptyState, StateRing } from "@niwa-labs/niwa/ui-kit";

import type {
  Board,
  Decision,
  Image as MemoryImage,
  Job,
  Op,
  Page,
  Run,
  Signal,
  Trigger,
  Ws,
  WsDetail,
} from "../contracts.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
}

function formatDate(ts: number | null | undefined): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString("ru");
  } catch {
    return String(ts);
  }
}

const DETECTOR_LABELS: Readonly<Record<string, string>> = {
  return: "Условие выполнено",
  contradiction: "Противоречие",
  promise: "Обещание",
  unverified: "Нужна проверка",
  overlap: "Пересечение",
};

const DREAM_STATE_LABELS: Readonly<Record<string, string>> = {
  queued: "В очереди",
  light: "Лёгкая фаза",
  rem: "REM-фаза",
  deep: "Глубокая фаза",
  review: "Ждёт ревью",
  applying: "Применяется",
  complete: "Завершён",
  failed: "Сбой",
  cancelled: "Отменён",
};

const CHECK_LABELS: Readonly<Record<string, string>> = {
  coverage: "Полнота",
  preservation: "Сохранность",
  faithfulness: "Точность",
  sources: "Источники",
};

const TRIGGER_STATE_LABELS: Readonly<Record<string, string>> = {
  candidate: "Кандидат",
  armed: "Ожидает",
  matched: "Сработал",
  fired: "Выполнен",
  resolved: "Закрыт",
  cancelled: "Отменён",
  expired: "Истёк",
};

// ---------------------------------------------------------------------------
// 1. Overview screen (`continuity.overview`)
// ---------------------------------------------------------------------------

interface OverviewParams extends Record<string, unknown> {
  readonly scope?: string;
  readonly tab?: "overview" | "jobs" | "changes";
  readonly job?: string;
}

function ContinuityOverview({ params }: ScreenComponentProps<OverviewParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [tab, setTab] = useState<"overview" | "jobs" | "changes">(params.tab ?? "overview");
  const [board, setBoard] = useState<Board | null>(null);
  const [jobs, setJobs] = useState<readonly Job[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const scopeArg = params.scope ? { scope: params.scope } : {};
      const [overviewRes, jobsRes] = await Promise.all([
        client.call<Board>("continuity.overview", { ...scopeArg, limit: 10 }),
        client.call<Page<Job>>("continuity.distill.list", { ...scopeArg, limit: 30 }),
      ]);
      setBoard(overviewRes);
      setJobs(jobsRes.items ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, params.scope]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("continuity", {
    onEvent: () => {
      void load();
    },
  });

  async function startDream() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const run = await client.call<Run>("continuity.dream.run", {
        ...(params.scope ? { scope: params.scope } : {}),
        key: makeUuid(),
      });
      nav.navigate(target.entity("dream", run.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-slot="continuity-overview" className="flex min-w-0 flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold">Continuity</h2>
          {board ? (
            <span className="text-xs text-muted-foreground">
              Состояние: {board.health.status} · обновлено {formatDate(board.asOf)}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant={tab === "overview" ? "default" : "outline"} onClick={() => setTab("overview")}>
            Обзор
          </Button>
          <Button size="sm" variant={tab === "jobs" ? "default" : "outline"} onClick={() => setTab("jobs")}>
            Фоновые задания ({jobs.length})
          </Button>
          <Button size="sm" variant="outline" onClick={() => nav.navigate(target.screen("continuity.triggers"))}>
            Условия возврата
          </Button>
          <Button size="sm" variant="outline" onClick={() => nav.navigate(target.screen("continuity.dream"))}>
            Сон памяти
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void startDream()}>
            {busy ? "Запускаем…" : "Запустить сон"}
          </Button>
        </div>
      </header>

      {error ? <Alert>{error}</Alert> : null}
      {loading && !board ? <p className="text-sm text-muted-foreground">Загружаем состояние Continuity…</p> : null}

      {tab === "jobs" ? (
        <Card>
          <h3 className="mb-2 text-sm font-semibold">Задания дистилляции</h3>
          {jobs.length === 0 ? (
            <EmptyState title="Заданий пока нет">
              <p>Фоновая дистилляция появится после активности в сессиях.</p>
            </EmptyState>
          ) : (
            <ul className="divide-y">
              {jobs.map((job) => (
                <li key={job.id} data-slot="distill-job" className="flex flex-wrap items-center gap-3 py-2 text-sm">
                  <StateRing
                    state={job.state === "failed" ? "failed" : job.state === "done" ? "done" : "running"}
                    label={job.state}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{job.source}</div>
                    <div className="text-xs text-muted-foreground">
                      {job.state} · {job.cause}
                      {job.path ? ` · ${job.path}` : ""}
                      {job.reason ? ` · ${job.reason}` : ""}
                    </div>
                  </div>
                  <span className="text-xs text-muted-foreground">{formatDate(job.dueAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : board ? (
        <>
          {board.dreams.items.filter((r) => r.state === "review" && r.counts.staged > 0).length > 0 ? (
            <Card>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">Ночной сон ждёт подтверждения</h3>
                  <p className="text-xs text-muted-foreground">
                    Проверьте diff памяти с привязкой к ревизии перед применением.
                  </p>
                </div>
                {board.dreams.items
                  .filter((r) => r.state === "review" && r.counts.staged > 0)
                  .map((r) => (
                    <Button
                      key={r.id}
                      size="sm"
                      onClick={() => nav.navigate(target.entity("dream", r.id))}
                    >
                      Ревью ({r.counts.staged})
                    </Button>
                  ))}
              </div>
            </Card>
          ) : null}

          <Card>
            <h3 className="mb-2 text-sm font-semibold">Сигналы внимания ({board.attention.items.length})</h3>
            {board.attention.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">Активных сигналов нет.</p>
            ) : (
              <ul className="divide-y">
                {board.attention.items.map((sig: Signal) => (
                  <li key={sig.id} data-slot="continuity-signal" className="flex flex-wrap items-start gap-3 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium">{sig.title}</div>
                      <div className="text-xs text-muted-foreground">
                        {DETECTOR_LABELS[sig.detector] ?? sig.detector} · {sig.why}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => nav.navigate(target.screen("continuity.workstream", { id: sig.stream, signal: sig.id }))}
                    >
                      Открыть поток
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card>
            <h3 className="mb-2 text-sm font-semibold">Рабочие потоки ({board.streams.items.length})</h3>
            {board.streams.items.length === 0 ? (
              <EmptyState title="Потоков пока нет">
                <p>Потоки работы появятся автоматически по мере дистилляции сессий.</p>
              </EmptyState>
            ) : (
              <ul className="divide-y">
                {board.streams.items.map((ws: Ws) => (
                  <li key={ws.id} data-slot="continuity-stream" className="flex flex-wrap items-start justify-between gap-2 py-2">
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        className="text-left text-sm font-medium hover:underline"
                        onClick={() => nav.navigate(target.entity("workstream", ws.id))}
                      >
                        {ws.title}
                      </button>
                      <p className="text-xs text-muted-foreground">{ws.delta?.text ?? ws.goal}</p>
                      <p className="text-xs text-muted-foreground">
                        {ws.state} · сессий: {ws.sessionCount} · открытых вопросов: {ws.openLoops}
                        {ws.disputed ? " · есть спор" : ""}
                      </p>
                    </div>
                    <span className="text-xs text-muted-foreground">{formatDate(ws.changedAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Workstream detail screen (`continuity.workstream`, owns: "workstream")
// ---------------------------------------------------------------------------

interface WorkstreamParams extends Record<string, unknown> {
  readonly id: string;
  readonly scope?: string;
  readonly signal?: string;
}

function ContinuityWorkstream({ params }: ScreenComponentProps<WorkstreamParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [detail, setDetail] = useState<WsDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updating, setUpdating] = useState(false);

  const load = useCallback(async () => {
    if (!params.id) return;
    setLoading(true);
    setError(null);
    try {
      const res = await client.call<WsDetail>("continuity.workstream.get", {
        id: params.id,
        ...(params.scope ? { scope: params.scope } : {}),
      });
      setDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, params.id, params.scope]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive(`continuity.workstream:${params.id}`, {
    onEvent: () => {
      void load();
    },
  });

  async function setStreamState(nextState: "active" | "waiting" | "done" | "archived") {
    if (!detail || updating) return;
    setUpdating(true);
    setError(null);
    try {
      await client.call("continuity.workstream.update", {
        id: detail.id,
        rev: detail.rev,
        state: nextState,
        key: makeUuid(),
        ...(params.scope ? { scope: params.scope } : {}),
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdating(false);
    }
  }

  return (
    <div data-slot="continuity-workstream" className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button size="sm" variant="outline" onClick={() => nav.navigate(target.screen("continuity.overview"))}>
          ← Все потоки
        </Button>
        {detail ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => nav.navigate(target.screen("continuity.triggers", { stream: detail.id }))}
            >
              Условия возврата
            </Button>
            {detail.state !== "done" ? (
              <Button size="sm" variant="outline" disabled={updating} onClick={() => void setStreamState("done")}>
                Завершить
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled={updating} onClick={() => void setStreamState("active")}>
                Вернуть в работу
              </Button>
            )}
          </div>
        ) : null}
      </div>

      {error ? <Alert>{error}</Alert> : null}
      {loading && !detail ? <p className="text-sm text-muted-foreground">Загружаем поток работы…</p> : null}

      {detail ? (
        <>
          <Card>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <h2 className="text-base font-semibold">{detail.title}</h2>
                <p className="mt-1 text-sm text-muted-foreground">{detail.goal}</p>
              </div>
              <CopyValue value={detail.id} />
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Состояние: {detail.state} · ревизия {detail.rev} · обновлено {formatDate(detail.changedAt)}
            </p>
          </Card>

          {detail.understanding.length > 0 ? (
            <Card>
              <h3 className="mb-2 text-sm font-semibold">Текущее понимание</h3>
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {detail.understanding.map((line, i) => (
                  <li key={i}>{line.text}</li>
                ))}
              </ul>
            </Card>
          ) : null}

          <Card>
            <h3 className="mb-2 text-sm font-semibold">Открытые вопросы ({detail.loops.items.length})</h3>
            {detail.loops.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">Открытых вопросов нет.</p>
            ) : (
              <ul className="divide-y text-sm">
                {detail.loops.items.map((pt) => (
                  <li key={pt.id} className="py-2">
                    <div>{pt.text}</div>
                    <div className="text-xs text-muted-foreground">
                      {pt.status} · {pt.actor} · {formatDate(pt.at)}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card>
            <h3 className="mb-2 text-sm font-semibold">Решения ({detail.decisions.items.length})</h3>
            {detail.decisions.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">Зафиксированных решений нет.</p>
            ) : (
              <ul className="divide-y text-sm">
                {detail.decisions.items.map((pt) => (
                  <li key={pt.id} className="py-2">
                    <div>{pt.text}</div>
                    <div className="text-xs text-muted-foreground">{formatDate(pt.at)}</div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card>
            <h3 className="mb-2 text-sm font-semibold">Связанные сессии ({detail.sessions.items.length})</h3>
            {detail.sessions.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">Сессий пока нет.</p>
            ) : (
              <ul className="divide-y text-sm">
                {detail.sessions.items.map((src) => (
                  <li key={src.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <div>
                      <div className="font-medium">{src.label}</div>
                      <div className="text-xs text-muted-foreground">
                        {src.harness} · {src.kind}
                      </div>
                    </div>
                    {src.openSession ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => nav.navigate(target.entity("session", src.openSession!))}
                      >
                        Открыть сессию
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Return Triggers screen (`continuity.triggers`)
// ---------------------------------------------------------------------------

interface TriggersParams extends Record<string, unknown> {
  readonly id?: string;
  readonly stream?: string;
  readonly scope?: string;
}

function ContinuityTriggers({ params }: ScreenComponentProps<TriggersParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [triggers, setTriggers] = useState<readonly Trigger[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.call<Page<Trigger>>("continuity.trigger.list", {
        ...(params.scope ? { scope: params.scope } : {}),
        ...(params.stream ? { stream: params.stream } : {}),
        limit: 50,
      });
      setTriggers(res.items ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, params.scope, params.stream]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("continuity.triggers", {
    onEvent: () => {
      void load();
    },
  });

  async function act(tr: Trigger, verb: "arm" | "confirm" | "cancel" | "resolve") {
    if (busyId) return;
    setBusyId(tr.id);
    setError(null);
    try {
      const base: Record<string, unknown> = {
        id: tr.id,
        rev: tr.rev,
        key: makeUuid(),
        ...(params.scope ? { scope: params.scope } : {}),
      };
      if (verb === "confirm") {
        base.matchRefs = tr.matchRefs;
      }
      await client.call(`continuity.trigger.${verb}`, base);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div data-slot="continuity-triggers" className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => nav.navigate(target.screen("continuity.overview"))}>
            ← Continuity
          </Button>
          <h2 className="text-base font-semibold">Условия возврата</h2>
        </div>
      </div>

      {error ? <Alert>{error}</Alert> : null}
      {loading && triggers.length === 0 ? <p className="text-sm text-muted-foreground">Загружаем условия…</p> : null}

      {!loading && triggers.length === 0 ? (
        <EmptyState title="Условий возврата пока нет">
          <p>Когда поток работы будет ждать события или срока, условие появится здесь.</p>
        </EmptyState>
      ) : (
        <ul className="flex flex-col gap-3">
          {triggers.map((tr) => (
            <li key={tr.id} data-slot="continuity-trigger" data-state={tr.state}>
              <Card>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{tr.intent}</div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {TRIGGER_STATE_LABELS[tr.state] ?? tr.state} · истинность: {tr.truth} · ревизия {tr.rev}
                    </p>
                    {tr.why ? <p className="mt-1 text-xs text-muted-foreground">{tr.why}</p> : null}
                    {tr.expiresAt ? (
                      <p className="mt-1 text-xs text-muted-foreground">Действует до {formatDate(tr.expiresAt)}</p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => nav.navigate(target.entity("workstream", tr.stream))}
                    >
                      К потоку
                    </Button>
                    {tr.state === "candidate" ? (
                      <Button size="sm" disabled={busyId === tr.id} onClick={() => void act(tr, "arm")}>
                        Активировать
                      </Button>
                    ) : null}
                    {tr.state === "matched" ? (
                      <Button size="sm" disabled={busyId === tr.id} onClick={() => void act(tr, "confirm")}>
                        Подтвердить срабатывание
                      </Button>
                    ) : null}
                    {tr.state === "fired" ? (
                      <Button size="sm" disabled={busyId === tr.id} onClick={() => void act(tr, "resolve")}>
                        Закрыть
                      </Button>
                    ) : null}
                    {tr.state !== "resolved" && tr.state !== "cancelled" && tr.state !== "expired" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === tr.id}
                        onClick={() => void act(tr, "cancel")}
                      >
                        Отменить
                      </Button>
                    ) : null}
                  </div>
                </div>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. Dream Diff Review screen (`continuity.dream`, owns: "dream")
//    Strictly pinned to (id, rev, digest); never auto-approves on open/scroll.
// ---------------------------------------------------------------------------

interface DreamParams extends Record<string, unknown> {
  readonly id?: string;
  readonly rev?: number | string;
  readonly scope?: string;
}

interface DreamDiffResponse {
  readonly run: Run;
  readonly operations: Page<Op>;
}

interface PendingConfirmPlan {
  readonly verb: "apply" | "reject";
  readonly runId: string;
  readonly rev: number;
  readonly digest: string;
  readonly ops: readonly string[];
  readonly key: string;
}

function ImagePane({ title, image }: { title: string; image: MemoryImage | null }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1 rounded border bg-muted/40 p-2.5 text-xs">
      <strong className="font-semibold text-foreground">{title}</strong>
      <p className="whitespace-pre-wrap break-words text-sm text-foreground">
        {image ? image.text : "Заметки не было"}
      </p>
      {image ? (
        <span className="text-muted-foreground">
          {image.about === "owner" ? "Личное" : "Работа"} ·{" "}
          {image.placements.map((p) => p.title).join(", ") || "Без страницы"}
        </span>
      ) : null}
    </div>
  );
}

function ContinuityDream({ params }: ScreenComponentProps<DreamParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [runs, setRuns] = useState<readonly Run[]>([]);
  const [diff, setDiff] = useState<DreamDiffResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmPlan, setConfirmPlan] = useState<PendingConfirmPlan | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [staleRevision, setStaleRevision] = useState(false);
  const [pendingDecisionId, setPendingDecisionId] = useState<string | null>(null);
  const lastRevRef = useRef<number | null>(null);

  const selectedRunId = params.id;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const scopeArg = params.scope ? { scope: params.scope } : {};
      if (!selectedRunId) {
        const list = await client.call<Page<Run>>("continuity.dream.list", { ...scopeArg, limit: 30 });
        setRuns(list.items ?? []);
        setDiff(null);
      } else {
        const res = await client.call<DreamDiffResponse>("continuity.dream.diff", {
          ...scopeArg,
          id: selectedRunId,
          limit: 30,
        });
        // If revision changed under us, reset selection and require fresh review!
        if (lastRevRef.current !== null && lastRevRef.current !== res.run.rev) {
          setSelectedIds([]);
          setConfirmPlan(null);
          setStaleRevision(false);
        }
        lastRevRef.current = res.run.rev;
        setDiff(res);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, params.scope, selectedRunId]);

  useEffect(() => {
    lastRevRef.current = null;
    setSelectedIds([]);
    setConfirmPlan(null);
    setStaleRevision(false);
    setNotice(null);
    void load();
  }, [load]);

  // Poll pending dream decision until terminal state.
  useEffect(() => {
    if (!pendingDecisionId) return;
    let alive = true;
    const timer = window.setTimeout(async () => {
      try {
        const decision = await client.call<Decision>("continuity.dream.decision", {
          id: pendingDecisionId,
          ...(params.scope ? { scope: params.scope } : {}),
        });
        if (!alive) return;
        if (decision.state === "pending") {
          setPendingDecisionId((cur) => (cur === pendingDecisionId ? pendingDecisionId : cur));
          return;
        }
        setPendingDecisionId(null);
        if (decision.state === "stale") {
          setStaleRevision(true);
          setSelectedIds([]);
          setConfirmPlan(null);
          setError("Ревизия сна устарела. Перечитайте актуальный diff перед принятием решения.");
        } else {
          setNotice(
            decision.state === "applied"
              ? "Изменения применены и подтверждены."
              : "Предложения отклонены.",
          );
          setSelectedIds([]);
          setConfirmPlan(null);
          await load();
        }
      } catch (err) {
        if (!alive) return;
        setPendingDecisionId(null);
        setStaleRevision(true);
        setError(err instanceof Error ? err.message : String(err));
      }
    }, 800);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [client, load, params.scope, pendingDecisionId]);

  if (!selectedRunId) {
    return (
      <div data-slot="continuity-dreams" className="flex min-w-0 flex-col gap-4">
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => nav.navigate(target.screen("continuity.overview"))}>
            ← Continuity
          </Button>
          <h2 className="text-base font-semibold">Запуски сна памяти</h2>
        </div>
        {error ? <Alert>{error}</Alert> : null}
        {loading ? <p className="text-sm text-muted-foreground">Загружаем запуски сна…</p> : null}
        {!loading && runs.length === 0 ? (
          <EmptyState title="Запусков сна пока нет">
            <p>Ночные или ручные запуски консолидации памяти появятся здесь.</p>
          </EmptyState>
        ) : (
          <ul className="divide-y rounded-lg border bg-card px-3">
            {runs.map((run) => (
              <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div>
                  <button
                    type="button"
                    className="text-sm font-medium hover:underline"
                    onClick={() => nav.navigate(target.entity("dream", run.id))}
                  >
                    {formatDate(run.startedAt)} · {DREAM_STATE_LABELS[run.state] ?? run.state}
                  </button>
                  <p className="text-xs text-muted-foreground">
                    Ревизия {run.rev} · к ревью: {run.counts.staged} · применено: {run.counts.applied} · отклонено:{" "}
                    {run.counts.rejected}
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => nav.navigate(target.entity("dream", run.id))}>
                  Открыть diff
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  const run = diff?.run;
  const ops = diff?.operations.items ?? [];
  const stagedOps = ops.filter((o) => o.state === "staged");
  const effectiveSelection =
    selectedIds.length > 0 ? stagedOps.filter((o) => selectedIds.includes(o.id)) : stagedOps;
  const missingDeps = [
    ...new Set(effectiveSelection.flatMap((o) => o.dependsOn)),
  ].filter(
    (depId) =>
      !effectiveSelection.some((o) => o.id === depId) &&
      !ops.some((o) => o.id === depId && o.state === "applied"),
  );
  const frozen =
    !run ||
    run.state !== "review" ||
    !run.digest ||
    staleRevision ||
    submitting ||
    pendingDecisionId !== null;

  function toggleOp(id: string) {
    setConfirmPlan(null);
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function stageConfirmation(verb: "apply" | "reject") {
    if (!run || !run.digest || frozen || effectiveSelection.length === 0) return;
    if (verb === "apply" && (!run.canApply || missingDeps.length > 0)) return;
    setError(null);
    setNotice(null);
    setConfirmPlan({
      verb,
      runId: run.id,
      rev: run.rev,
      digest: run.digest,
      ops: effectiveSelection.map((o) => o.id),
      key: makeUuid(),
    });
  }

  async function executePinnedDecision() {
    if (!confirmPlan || !run || submitting || frozen) return;
    // Guard: strictly refuse if run rev or digest drifted since confirmation was prepared.
    if (confirmPlan.runId !== run.id || confirmPlan.rev !== run.rev || confirmPlan.digest !== run.digest) {
      setStaleRevision(true);
      setConfirmPlan(null);
      setSelectedIds([]);
      setError("Ревизия или digest изменились. Перезагрузите актуальный diff и подтвердите заново.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await client.call<Decision>(`continuity.dream.${confirmPlan.verb}`, {
        ...(params.scope ? { scope: params.scope } : {}),
        id: confirmPlan.runId,
        rev: confirmPlan.rev,
        digest: confirmPlan.digest,
        ops: [...confirmPlan.ops],
        key: confirmPlan.key,
      });
      setConfirmPlan(null);
      if (res.state === "pending") {
        setPendingDecisionId(res.id);
      } else if (res.state === "stale") {
        setStaleRevision(true);
        setSelectedIds([]);
        setError("Основания изменились. Выбор сброшен — обновите diff.");
      } else {
        setNotice(
          res.state === "applied"
            ? "Память обновлена. Запись подтверждена."
            : "Выбранные предложения отклонены.",
        );
        setSelectedIds([]);
        await load();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/STALE|REVISION/i.test(msg)) {
        setStaleRevision(true);
        setSelectedIds([]);
        setConfirmPlan(null);
      }
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div data-slot="continuity-dream-review" data-rev={run?.rev} className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => nav.navigate(target.screen("continuity.dream"))}>
            ← Все запуски сна
          </Button>
          <h2 className="text-base font-semibold">Ревью сна памяти</h2>
        </div>
        {run ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{DREAM_STATE_LABELS[run.state] ?? run.state}</span>
            <span>Ревизия r{run.rev}</span>
            {run.digest ? <CopyValue value={run.digest} label={`digest ${run.digest.slice(0, 10)}`} /> : null}
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Обновить diff
            </Button>
          </div>
        ) : null}
      </div>

      {error ? <Alert>{error}</Alert> : null}
      {notice ? <p role="status" className="text-sm text-foreground">{notice}</p> : null}
      {loading && !run ? <p className="text-sm text-muted-foreground">Загружаем diff сна…</p> : null}

      {run && stagedOps.length > 0 ? (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-muted-foreground">
              Выбрано {effectiveSelection.length} из {stagedOps.length} предложений (привязано к r{run.rev}
              {run.digest ? ` · ${run.digest.slice(0, 8)}` : ""})
              {missingDeps.length > 0 ? ` · не выбраны зависимости: ${missingDeps.join(", ")}` : ""}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={frozen || !run.canApply || effectiveSelection.length === 0 || missingDeps.length > 0}
                onClick={() => stageConfirmation("apply")}
              >
                Применить ({effectiveSelection.length})
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={frozen || effectiveSelection.length === 0}
                onClick={() => stageConfirmation("reject")}
              >
                Отклонить ({effectiveSelection.length})
              </Button>
            </div>
          </div>

          {confirmPlan ? (
            <div data-slot="dream-confirm-bar" className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded border p-2.5 text-xs">
              <span>
                {confirmPlan.verb === "apply"
                  ? `Применить ${String(confirmPlan.ops.length)} изменений в память`
                  : `Отклонить ${String(confirmPlan.ops.length)} предложений`}{" "}
                для ревизии r{confirmPlan.rev} (digest {confirmPlan.digest.slice(0, 10)})?
              </span>
              <div className="flex items-center gap-2">
                <Button size="sm" disabled={submitting} onClick={() => void executePinnedDecision()}>
                  {submitting ? "Выполняем…" : "Подтвердить"}
                </Button>
                <Button size="sm" variant="outline" disabled={submitting} onClick={() => setConfirmPlan(null)}>
                  Отмена
                </Button>
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}

      {ops.length === 0 && !loading ? (
        <EmptyState title="Нет предложений в этом запуске">
          <p>Изменения памяти не сформированы или уже обработаны.</p>
        </EmptyState>
      ) : (
        <ul className="flex flex-col gap-3">
          {ops.map((op) => {
            const isStaged = op.state === "staged";
            const checked = selectedIds.length === 0 ? isStaged : selectedIds.includes(op.id);
            return (
              <li key={op.id} data-slot="dream-op" data-state={op.state}>
                <Card>
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
                    <label className="flex items-center gap-2 text-sm font-medium">
                      {isStaged ? (
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleOp(op.id)}
                        />
                      ) : null}
                      <span>
                        {op.kind} · {op.state}
                      </span>
                    </label>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      {Object.entries(op.checks).map(([k, v]) => (
                        <span key={k}>
                          {CHECK_LABELS[k] ?? k}: {v}
                        </span>
                      ))}
                    </div>
                  </div>
                  <p className="mb-2 text-xs text-muted-foreground">{op.why}</p>
                  <div className="flex flex-wrap gap-3">
                    <ImagePane title="Было" image={op.before} />
                    <ImagePane title="Станет" image={op.after} />
                  </div>
                  {op.reason ? <p className="mt-2 text-xs text-destructive">{op.reason}</p> : null}
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Module bundle export
// ---------------------------------------------------------------------------

export const continuityOverviewScreen = defineScreen<OverviewParams>({
  id: "continuity.overview",
  title: "Continuity",
  layouts: ["full", "pane"],
  component: ContinuityOverview,
});

export const continuityWorkstreamScreen = defineScreen<WorkstreamParams>({
  id: "continuity.workstream",
  title: "Workstream",
  layouts: ["full", "pane", "card"],
  component: ContinuityWorkstream,
});

export const continuityTriggersScreen = defineScreen<TriggersParams>({
  id: "continuity.triggers",
  title: "Return Triggers",
  layouts: ["full", "pane"],
  component: ContinuityTriggers,
});

export const continuityDreamScreen = defineScreen<DreamParams>({
  id: "continuity.dream",
  title: "Dream Diff Review",
  layouts: ["full", "pane", "card"],
  component: ContinuityDream,
});

export const uiModule: UiModuleBundle = {
  id: "continuity",
  screens: {
    "continuity.overview": continuityOverviewScreen,
    "continuity.workstream": continuityWorkstreamScreen,
    "continuity.triggers": continuityTriggersScreen,
    "continuity.dream": continuityDreamScreen,
  },
};

export default uiModule;
