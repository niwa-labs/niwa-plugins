import { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { Badge, Button, Spinner, StateRing, formatAgo, formatPayload, type WorkState } from "@niwa-labs/niwa/ui-kit";

import { buildArgsFromFields, extractSchemaFields, initialFieldDrafts } from "./schema-utils.ts";

interface WorkflowListItem {
  id: string;
  description: string;
  version: string;
  builtin?: { plugin: string; name: string };
  versionsCount?: number;
  installationsCount?: number;
  broken?: true;
  phases?: Array<{ title: string }>;
}

interface WorkflowVersionEntry {
  version: string;
  file: string;
  description?: string;
  input?: unknown;
  output?: unknown;
  uses?: string[];
  phases?: Array<{ title: string; detail?: string }>;
  broken?: string;
}

interface WorkflowDetail {
  id: string;
  description: string;
  totalVersions: number;
  versions: WorkflowVersionEntry[];
  builtin?: { plugin: string; name: string };
}

interface RunEntry {
  run: string;
  name: string;
  state: "running" | "paused" | "finished";
  boxed?: true;
  workflow?: string;
  requestedAt: string;
  waiting?: string;
  about?: string;
}

interface InspectedStep {
  id: string;
  label: string;
  key: string;
  action: string;
  status: string;
  phase?: string;
  result?: unknown;
  resultPreview?: string;
}

interface WorkflowInspection {
  run: string;
  status?: {
    state: "running" | "paused" | "finished";
    reason?: string;
    waiting?: string;
    outcome?: { status: string; result?: unknown; resultPreview?: string; error?: { message: string } };
  };
  origin?: {
    file: string;
    label?: string;
    workflow?: string;
    requestedAt: string;
    startedAt?: string;
    finishedAt?: string;
    args?: unknown;
  };
  phases?: Array<{ title: string; state: "done" | "current" | "ahead" }>;
  steps?: InspectedStep[];
}

interface LiveEvent {
  seq: number;
  type: string;
  run?: string;
  at: number;
}

declare global {
  interface Window {
    niwa: {
      call<T = unknown>(action: string, input?: unknown): Promise<T>;
      records: {
        on(query: { types?: string[] }, fn: (record: { seq: number; type: string; at: number; data: unknown }) => void): () => void;
      };
      state: {
        get<T = unknown>(key: string): Promise<T | undefined>;
        set(key: string, value: unknown): Promise<{ version: number }>;
        on(fn: (change: { key: string; value?: unknown; deleted?: boolean }) => void): () => void;
      };
      ui: {
        openRun(id: string): void;
      };
    };
  }
}

const niwa = window.niwa;

function toWorkState(state: string, outcomeStatus?: string): WorkState {
  if (state === "running") return "running";
  if (state === "paused") return "waiting";
  if (state === "finished") {
    if (outcomeStatus === "failed") return "failed";
    if (outcomeStatus === "cancelled") return "stopped";
    return "done";
  }
  if (state === "completed") return "done";
  if (state === "failed") return "failed";
  if (state === "cancelled") return "stopped";
  if (state === "skipped") return "skipped";
  return "pending";
}

function App() {
  const [workflows, setWorkflows] = useState<WorkflowListItem[]>([]);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkflowDetail | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [inputMode, setInputMode] = useState<"form" | "json">("form");
  const [fieldDrafts, setFieldDrafts] = useState<Record<string, string | boolean>>({});
  const [rawJson, setRawJson] = useState("{}");
  const [runLabel, setRunLabel] = useState("");
  const [runBoxed, setRunBoxed] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [runs, setRuns] = useState<RunEntry[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [inspection, setInspection] = useState<WorkflowInspection | null>(null);
  const [loadingInspect, setLoadingInspect] = useState(false);
  const [liveEvents, setLiveEvents] = useState<LiveEvent[]>([]);

  const loadWorkflows = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await niwa.call<{ items: WorkflowListItem[] }>("workflow.list", { limit: 100, detail: "full" });
      const list = Array.isArray(res?.items) ? res.items : [];
      setWorkflows(list);
      setSelectedId((prev) => (prev && list.some((w) => w.id === prev) ? prev : list[0]?.id ?? null));
    } catch (err) {
      setError(`Could not load workflows: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingList(false);
    }
  }, []);

  const loadRuns = useCallback(async () => {
    try {
      const res = await niwa.call<{ entries: RunEntry[] }>("workflow.runs", { limit: 30 });
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      setRuns(entries);
      setSelectedRunId((prev) => prev ?? entries[0]?.run ?? null);
    } catch (err) {
      setError(`Could not load workflow runs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, []);

  const inspectRun = useCallback(async (runId: string) => {
    setLoadingInspect(true);
    try {
      const data = await niwa.call<WorkflowInspection>("workflow.inspect", {
        run: runId,
        includeResult: true,
        includeArgs: true,
        limit: 50,
      });
      setInspection(data);
    } catch (err) {
      setError(`Could not inspect ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingInspect(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const savedFavs = await niwa.state.get<string[]>("favorites").catch(() => undefined);
      if (Array.isArray(savedFavs)) setFavorites(savedFavs.filter((x): x is string => typeof x === "string"));
      await Promise.all([loadWorkflows(), loadRuns()]);
    })();

    const offState = niwa.state.on(({ key, value }) => {
      if (key === "favorites" && Array.isArray(value)) {
        setFavorites(value.filter((x): x is string => typeof x === "string"));
      }
    });

    const offRecords = niwa.records.on({ types: ["workflow.run.*", "workflow.registered"] }, (record) => {
      const data = record.data as { run?: unknown } | null;
      const runId = typeof data?.run === "string" ? data.run : undefined;
      if (record.type.startsWith("workflow.run.")) {
        setLiveEvents((prev) => [{ seq: record.seq, type: record.type, run: runId, at: record.at }, ...prev].slice(0, 20));
        void loadRuns();
        setSelectedRunId((current) => {
          if (current && current === runId) {
            void inspectRun(current);
          }
          return current;
        });
      } else if (record.type === "workflow.registered") {
        void loadWorkflows();
      }
    });

    return () => {
      offState();
      offRecords();
    };
  }, [inspectRun, loadRuns, loadWorkflows]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    void niwa
      .call<WorkflowDetail>("workflow.get", { id: selectedId, includeSchemas: true })
      .then((res) => {
        if (cancelled) return;
        setDetail(res);
        const latest = res.versions?.[0];
        const fields = extractSchemaFields(latest?.input);
        if (fields && fields.length > 0) {
          const drafts = initialFieldDrafts(fields);
          setFieldDrafts(drafts);
          const built = buildArgsFromFields(fields, drafts);
          setRawJson(JSON.stringify(built.ok ? built.value : {}, null, 2));
          setInputMode("form");
        } else {
          setFieldDrafts({});
          setRawJson(latest?.input ? "{}" : "");
          setInputMode("json");
        }
      })
      .catch((err) => {
        if (!cancelled) setError(`Could not inspect workflow ${selectedId}: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  useEffect(() => {
    if (selectedRunId) void inspectRun(selectedRunId);
    else setInspection(null);
  }, [inspectRun, selectedRunId]);

  const toggleFavorite = async (id: string) => {
    const next = favorites.includes(id) ? favorites.filter((x) => x !== id) : [id, ...favorites];
    setFavorites(next);
    try {
      await niwa.state.set("favorites", next);
    } catch (err) {
      setError(`Could not save favorites: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const visibleWorkflows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const favSet = new Set(favorites);
    return [...workflows]
      .filter((w) => {
        if (onlyFavorites && !favSet.has(w.id)) return false;
        if (!q) return true;
        const builtinName = w.builtin ? `${w.builtin.plugin}/${w.builtin.name}` : "";
        return `${w.id} ${w.description} ${builtinName}`.toLowerCase().includes(q);
      })
      .sort((a, b) => Number(favSet.has(b.id)) - Number(favSet.has(a.id)));
  }, [favorites, onlyFavorites, search, workflows]);

  const latestVersion = detail?.versions?.[0];
  const schemaFields = useMemo(() => extractSchemaFields(latestVersion?.input), [latestVersion]);
  const hasInputSchema = latestVersion?.input !== undefined;

  const handleLaunch = async () => {
    if (!selectedId) return;
    setError(null);
    let args: unknown;
    if (hasInputSchema) {
      if (inputMode === "form" && schemaFields && schemaFields.length > 0) {
        const built = buildArgsFromFields(schemaFields, fieldDrafts);
        if (!built.ok) {
          setError(built.error);
          return;
        }
        args = built.value;
      } else if (rawJson.trim() !== "") {
        try {
          args = JSON.parse(rawJson);
        } catch (err) {
          setError(`Invalid JSON input: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      }
    }

    setLaunching(true);
    try {
      const payload: Record<string, unknown> = { id: selectedId };
      if (args !== undefined) payload.args = args;
      if (runLabel.trim() !== "") payload.label = runLabel.trim();
      if (runBoxed) payload.box = true;

      const started = await niwa.call<{ run: string }>("workflow.start", payload);
      setSelectedRunId(started.run);
      await Promise.all([loadRuns(), inspectRun(started.run)]);
    } catch (err) {
      setError(`Launch failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-title">
          <h1>Workflow Launcher</h1>
          <Badge variant="secondary">{workflows.length} workflows</Badge>
          <Badge variant="outline">{runs.length} recent runs</Badge>
        </div>
        <div className="topbar-actions">
          <Button variant="outline" size="sm" onClick={() => void Promise.all([loadWorkflows(), loadRuns()])}>
            Refresh
          </Button>
        </div>
      </header>

      {error ? (
        <div style={{ padding: "0.75rem 1.25rem 0" }}>
          <div className="alert" role="alert">
            <span>{error}</span>{" "}
            <Button variant="ghost" size="xs" onClick={() => setError(null)}>
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}

      <div className="grid">
        <aside className="catalog-pane">
          <div className="section-head">
            <h2>Registered Workflows</h2>
            <Button variant={onlyFavorites ? "default" : "outline"} size="xs" onClick={() => setOnlyFavorites((v) => !v)}>
              ★ {favorites.length}
            </Button>
          </div>
          <input
            type="search"
            placeholder="Search workflows…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {loadingList ? (
            <div className="empty-box">
              <Spinner /> Loading workflows…
            </div>
          ) : visibleWorkflows.length === 0 ? (
            <div className="empty-box">No workflows match your filter.</div>
          ) : (
            <div className="wf-list">
              {visibleWorkflows.map((wf) => {
                const pinned = favorites.includes(wf.id);
                const selected = wf.id === selectedId;
                return (
                  <div
                    key={wf.id}
                    className={`wf-item${selected ? " selected" : ""}`}
                    onClick={() => setSelectedId(wf.id)}
                  >
                    <div className="wf-item-main">
                      <div className="wf-desc">{wf.description}</div>
                      <div className="wf-meta">
                        <span className="mono">{wf.id}</span>
                        {wf.builtin ? <Badge variant="secondary">{wf.builtin.plugin}:{wf.builtin.name}</Badge> : null}
                        {wf.broken ? <Badge variant="destructive">broken</Badge> : null}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`star-btn${pinned ? " pinned" : ""}`}
                      aria-label={pinned ? "Unpin favorite" : "Pin favorite"}
                      title={pinned ? "Unpin favorite" : "Pin favorite"}
                      onClick={(e) => {
                        e.stopPropagation();
                        void toggleFavorite(wf.id);
                      }}
                    >
                      {pinned ? "★" : "☆"}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </aside>

        <main className="main-pane">
          {!selectedId ? (
            <div className="empty-box">Select a registered workflow from the catalog to configure and launch a run.</div>
          ) : (
            <section className="panel">
              <div className="section-head">
                <div>
                  <h2 style={{ fontSize: "1rem" }}>{detail?.description ?? selectedId}</h2>
                  <div className="subtext mono">
                    {selectedId}
                    {latestVersion ? ` · v ${latestVersion.version.slice(0, 10)}` : ""}
                  </div>
                </div>
                {schemaFields && schemaFields.length > 0 ? (
                  <div className="pill-tabs">
                    <button
                      type="button"
                      className={`pill-tab${inputMode === "form" ? " active" : ""}`}
                      onClick={() => setInputMode("form")}
                    >
                      Form
                    </button>
                    <button
                      type="button"
                      className={`pill-tab${inputMode === "json" ? " active" : ""}`}
                      onClick={() => {
                        const built = buildArgsFromFields(schemaFields, fieldDrafts);
                        if (built.ok) setRawJson(JSON.stringify(built.value, null, 2));
                        setInputMode("json");
                      }}
                    >
                      JSON
                    </button>
                  </div>
                ) : null}
              </div>

              {loadingDetail ? (
                <div className="empty-box">
                  <Spinner /> Reading workflow schema…
                </div>
              ) : (
                <div className="form-grid">
                  {latestVersion?.broken ? (
                    <div className="alert">Workflow is currently marked broken: {latestVersion.broken}</div>
                  ) : null}

                  {!hasInputSchema ? (
                    <div className="subtext">This workflow does not declare input arguments.</div>
                  ) : inputMode === "form" && schemaFields && schemaFields.length > 0 ? (
                    schemaFields.map((field) => (
                      <div key={field.name} className="field">
                        <label className="field-label">
                          <span className="mono">{field.name}</span>
                          {field.required ? <Badge variant="secondary">required</Badge> : null}
                        </label>
                        {field.description ? <div className="field-help">{field.description}</div> : null}
                        {field.kind === "boolean" ? (
                          <label className="checkbox-row">
                            <input
                              type="checkbox"
                              checked={Boolean(fieldDrafts[field.name])}
                              onChange={(e) => setFieldDrafts((prev) => ({ ...prev, [field.name]: e.target.checked }))}
                            />
                            <span>Enabled</span>
                          </label>
                        ) : field.kind === "enum" ? (
                          <select
                            value={String(fieldDrafts[field.name] ?? "")}
                            onChange={(e) => setFieldDrafts((prev) => ({ ...prev, [field.name]: e.target.value }))}
                          >
                            {!field.required ? <option value="">(unset)</option> : null}
                            {(field.enumValues ?? []).map((opt) => (
                              <option key={String(opt)} value={String(opt)}>
                                {String(opt)}
                              </option>
                            ))}
                          </select>
                        ) : field.kind === "json" ? (
                          <textarea
                            placeholder="{}"
                            value={String(fieldDrafts[field.name] ?? "")}
                            onChange={(e) => setFieldDrafts((prev) => ({ ...prev, [field.name]: e.target.value }))}
                          />
                        ) : (
                          <input
                            type={field.kind === "number" || field.kind === "integer" ? "number" : "text"}
                            step={field.kind === "integer" ? 1 : "any"}
                            value={String(fieldDrafts[field.name] ?? "")}
                            onChange={(e) => setFieldDrafts((prev) => ({ ...prev, [field.name]: e.target.value }))}
                          />
                        )}
                      </div>
                    ))
                  ) : (
                    <div className="field">
                      <label className="field-label">Arguments (JSON)</label>
                      <textarea value={rawJson} onChange={(e) => setRawJson(e.target.value)} />
                    </div>
                  )}

                  <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: "0.75rem", alignItems: "end" }}>
                    <div className="field">
                      <label className="field-label">Run label (optional)</label>
                      <input
                        type="text"
                        placeholder="e.g. nightly check"
                        value={runLabel}
                        onChange={(e) => setRunLabel(e.target.value)}
                      />
                    </div>
                    <label className="checkbox-row" style={{ paddingBottom: "0.4rem" }}>
                      <input type="checkbox" checked={runBoxed} onChange={(e) => setRunBoxed(e.target.checked)} />
                      <span>Run in sandbox</span>
                    </label>
                  </div>

                  <div className="launch-bar">
                    <div className="subtext">
                      {latestVersion?.uses && latestVersion.uses.length > 0
                        ? `Uses: ${latestVersion.uses.join(", ")}`
                        : "Runs with caller permissions"}
                    </div>
                    <Button variant="default" disabled={launching || Boolean(latestVersion?.broken)} onClick={() => void handleLaunch()}>
                      {launching ? <Spinner /> : null}
                      {launching ? "Starting…" : "Launch workflow"}
                    </Button>
                  </div>
                </div>
              )}
            </section>
          )}

          <section className="panel">
            <div className="section-head">
              <h3>Recent Runs</h3>
              <span className="subtext">Live via workflow.run.*</span>
            </div>
            {runs.length === 0 ? (
              <div className="empty-box">No workflow runs recorded yet.</div>
            ) : (
              <div className="run-list">
                {runs.map((entry) => (
                  <div
                    key={entry.run}
                    className={`run-row${entry.run === selectedRunId ? " selected" : ""}`}
                    onClick={() => setSelectedRunId(entry.run)}
                  >
                    <div className="run-row-left">
                      <StateRing state={toWorkState(entry.state)} />
                      <div style={{ minWidth: 0 }}>
                        <div className="run-title">{entry.name}</div>
                        <div className="subtext mono">
                          {entry.run}
                          {entry.workflow ? ` · ${entry.workflow}` : ""} · {formatAgo(entry.requestedAt)}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
                      <Badge variant="outline">{entry.state}</Badge>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          niwa.ui.openRun(entry.run);
                        }}
                      >
                        Open
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </main>

        <aside className="inspector-pane">
          <div className="section-head">
            <h2>Run Inspector</h2>
            {selectedRunId ? (
              <Button variant="outline" size="xs" onClick={() => niwa.ui.openRun(selectedRunId)}>
                Open in Cockpit
              </Button>
            ) : null}
          </div>

          {!selectedRunId ? (
            <div className="empty-box">Select a run to inspect its status, steps, and output.</div>
          ) : loadingInspect && !inspection ? (
            <div className="empty-box">
              <Spinner /> Inspecting {selectedRunId}…
            </div>
          ) : inspection ? (
            <>
              <div className="panel" style={{ padding: "0.75rem" }}>
                <div className="section-head">
                  <span className="mono" style={{ fontSize: "0.82rem", fontWeight: 650 }}>
                    {inspection.run}
                  </span>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "0.35rem" }}>
                    <StateRing
                      state={toWorkState(inspection.status?.state ?? "running", inspection.status?.outcome?.status)}
                    />
                    <Badge variant="secondary">
                      {inspection.status?.outcome?.status ?? inspection.status?.state ?? "unknown"}
                    </Badge>
                  </div>
                </div>
                {inspection.origin?.label ? <div className="subtext">{inspection.origin.label}</div> : null}
                {inspection.status?.waiting ? <div className="subtext">Waiting: {inspection.status.waiting}</div> : null}
                {inspection.status?.reason ? <div className="alert">{inspection.status.reason}</div> : null}
                {inspection.status?.outcome?.result !== undefined ? (
                  <div>
                    <div className="subtext" style={{ marginBottom: "0.25rem" }}>
                      Result
                    </div>
                    <pre style={{ margin: 0, maxHeight: "10rem", fontSize: "0.75rem" }}>
                      {formatPayload(inspection.status.outcome.result)}
                    </pre>
                  </div>
                ) : inspection.status?.outcome?.error ? (
                  <div className="alert">{inspection.status.outcome.error.message}</div>
                ) : null}
              </div>

              {inspection.steps && inspection.steps.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: "0.45rem" }}>
                  <div className="section-head">
                    <h3>Steps ({inspection.steps.length})</h3>
                  </div>
                  <div className="step-list">
                    {inspection.steps.map((step) => (
                      <div key={step.id} className="step-row">
                        <div className="step-head">
                          <span className="mono">{step.action}</span>
                          <Badge variant="outline">{step.status}</Badge>
                        </div>
                        <div className="subtext">{step.label}</div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          ) : null}

          <div style={{ display: "flex", flexDirection: "column", gap: "0.4rem", marginTop: "auto" }}>
            <div className="section-head">
              <h3>Live Record Feed</h3>
              <span className="subtext">{liveEvents.length}</span>
            </div>
            {liveEvents.length === 0 ? (
              <div className="subtext">Listening for workflow.run.* journal events…</div>
            ) : (
              <div className="event-feed">
                {liveEvents.map((ev) => (
                  <div key={ev.seq} className="event-line">
                    <span>{ev.type.replace("workflow.run.", "")}</span>
                    <span>{ev.run ?? `#${ev.seq}`}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
