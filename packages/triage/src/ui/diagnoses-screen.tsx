/** Trusted `triage.diagnoses` screen: diagnosis list, full detail view, and on-demand `triage.analyze` trigger. */

import { useCallback, useEffect, useState, type ReactElement } from "react";

import {
  defineScreen,
  target,
  useAction,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
} from "@niwa-labs/niwa/ui";
import { Badge, Button, CopyValue, EmptyState, PageHeading, PageSection, StateRing } from "@niwa-labs/niwa/ui-kit";
import type { WorkState } from "@niwa-labs/niwa/ui-kit";

import type {
  TriageAnalyzeOutput,
  TriageCategory,
  TriageListItem,
  TriageMode,
  TriageReport,
  TriageTier,
} from "../records.ts";

export interface TriageDiagnosesParams extends Record<string, unknown> {
  readonly id?: string;
  readonly kind?: string;
  readonly subject?: string;
  readonly category?: TriageCategory;
  readonly tier?: TriageTier;
}

const TRIAGE_REPORT_ID_RE = /^triage-[0-9a-f]{8,}$/;

export function isTriageReportId(value: unknown): boolean {
  return typeof value === "string" && TRIAGE_REPORT_ID_RE.test(value.trim());
}

export function resolveSelectedReportId(
  params: TriageDiagnosesParams,
  navTarget?: ScreenComponentProps<TriageDiagnosesParams>["target"],
): string | null {
  if (navTarget?.type === "entity" && (navTarget.ref.kind === "session" || navTarget.ref.kind === "run")) {
    return null;
  }
  return typeof params.id === "string" && isTriageReportId(params.id) ? params.id.trim() : null;
}

interface TriageListResult {
  readonly reports: readonly TriageListItem[];
  readonly nextCursor?: string;
  readonly hasMore?: true;
}

function ringForCategory(category: TriageCategory): WorkState {
  if (category === "recovered") return "done";
  if (category === "waiting-human") return "waiting";
  if (category === "unknown" || category === "transient-error") return "pending";
  return "failed";
}

export function resolveEntitySubject(
  params: TriageDiagnosesParams,
  navTarget?: ScreenComponentProps<TriageDiagnosesParams>["target"],
): string | undefined {
  if (typeof params.subject === "string" && params.subject.trim() !== "") return params.subject.trim();
  if (navTarget?.type === "entity") {
    if (navTarget.ref.kind === "run") {
      return navTarget.ref.id.startsWith("run:") ? navTarget.ref.id : `run:${navTarget.ref.id}`;
    }
    if (navTarget.ref.kind === "session") {
      return navTarget.ref.id;
    }
  }
  if (typeof params.id === "string" && params.id.trim() !== "" && !isTriageReportId(params.id)) {
    const trimmed = params.id.trim();
    if (params.kind === "run") {
      return trimmed.startsWith("run:") ? trimmed : `run:${trimmed}`;
    }
    return trimmed;
  }
  return undefined;
}

function targetForSubject(subject: string): ReturnType<typeof target.entity> {
  if (subject.startsWith("run:")) {
    return target.entity("run", subject.slice("run:".length));
  }
  const rest = subject.startsWith("session:") ? subject.slice("session:".length) : subject;
  return target.entity("session", rest);
}

export function TriageDiagnosesView({
  params,
  layout,
  target: screenTarget,
}: ScreenComponentProps<TriageDiagnosesParams>): ReactElement {
  const client = useNiwa();
  const nav = useNavigation();
  const scopedSubject = resolveEntitySubject(params, screenTarget);

  const [reports, setReports] = useState<TriageListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    resolveSelectedReportId(params, screenTarget),
  );
  const [selectedReport, setSelectedReport] = useState<TriageReport | null>(null);
  const [tierFilter, setTierFilter] = useState<TriageTier | "all">(params.tier ?? "all");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Trigger triage.analyze form
  const [analyzeSubject, setAnalyzeSubject] = useState(scopedSubject ?? "");
  const [analyzeMode, setAnalyzeMode] = useState<TriageMode>("auto");
  const [analyzeReason, setAnalyzeReason] = useState("");
  const analyzeAction = useAction<
    { subject: string; mode: TriageMode; reason?: string; includeReport: true },
    TriageAnalyzeOutput
  >("triage.analyze");

  useEffect(() => {
    setSelectedId(resolveSelectedReportId(params, screenTarget));
  }, [params.id, screenTarget]);

  useEffect(() => {
    if (scopedSubject !== undefined) {
      setAnalyzeSubject((prev) => (prev === "" ? scopedSubject : prev));
    }
  }, [scopedSubject]);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.call<TriageListResult>("triage.list", {
        ...(scopedSubject === undefined ? {} : { subject: scopedSubject }),
        ...(params.category === undefined ? {} : { category: params.category }),
        ...(tierFilter === "all" ? {} : { tier: tierFilter }),
        limit: 20,
      });
      setReports([...res.reports]);
      setNextCursor(res.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, scopedSubject, params.category, tierFilter]);

  const loadDetail = useCallback(
    async (id: string) => {
      if (!isTriageReportId(id)) {
        setSelectedReport(null);
        return;
      }
      setLoadingDetail(true);
      try {
        const full = await client.call<TriageReport>("triage.get", { id });
        setSelectedReport(full);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingDetail(false);
      }
    },
    [client],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (selectedId !== null) void loadDetail(selectedId);
    else setSelectedReport(null);
  }, [selectedId, loadDetail]);

  useLive("triage", {
    onEvent: () => {
      void loadList();
      if (selectedId !== null) void loadDetail(selectedId);
    },
  });

  const loadMore = async (): Promise<void> => {
    if (nextCursor === undefined || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await client.call<TriageListResult>("triage.list", {
        ...(scopedSubject === undefined ? {} : { subject: scopedSubject }),
        ...(params.category === undefined ? {} : { category: params.category }),
        ...(tierFilter === "all" ? {} : { tier: tierFilter }),
        limit: 20,
        cursor: nextCursor,
      });
      setReports((prev) => {
        const seen = new Set(prev.map((one) => one.id));
        return [...prev, ...page.reports.filter((one) => !seen.has(one.id))];
      });
      setNextCursor(page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  };

  const runAnalyze = async (): Promise<void> => {
    const subject = analyzeSubject.trim();
    if (subject === "") return;
    const result = await analyzeAction.call({
      subject,
      mode: analyzeMode,
      ...(analyzeReason.trim() === "" ? {} : { reason: analyzeReason.trim() }),
      includeReport: true,
    });
    setSelectedId(result.id);
    await loadList();
  };

  const compact = layout === "card";

  return (
    <div className="flex min-w-0 flex-col gap-5" data-screen="triage.diagnoses" data-layout={layout}>
      {!compact ? (
        <PageHeading
          title="Triage Diagnoses"
          meta={scopedSubject ? `Diagnoses for ${scopedSubject}` : "Shadow root-cause analysis of stuck sessions and paused runs"}
        />
      ) : null}

      {!compact ? (
        <PageSection title="Run diagnosis">
          <div className="flex flex-wrap items-end gap-3 rounded-lg border bg-card p-3">
            <label className="flex min-w-48 flex-1 flex-col gap-1 text-xs text-muted-foreground">
              Subject (session id, run id, or watch subject)
              <input
                className="h-8 rounded-md border bg-background px-2 font-mono text-xs text-foreground"
                value={analyzeSubject}
                placeholder="s-... or run-..."
                onChange={(e) => setAnalyzeSubject(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Mode
              <select
                className="h-8 rounded-md border bg-background px-2 text-xs text-foreground"
                value={analyzeMode}
                onChange={(e) => setAnalyzeMode(e.target.value as TriageMode)}
              >
                <option value="auto">auto</option>
                <option value="deterministic">deterministic</option>
                <option value="agent">agent</option>
              </select>
            </label>
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs text-muted-foreground">
              Reason (optional)
              <input
                className="h-8 rounded-md border bg-background px-2 text-xs text-foreground"
                value={analyzeReason}
                placeholder="Context note"
                onChange={(e) => setAnalyzeReason(e.target.value)}
              />
            </label>
            <Button
              size="sm"
              disabled={analyzeSubject.trim() === "" || analyzeAction.pending}
              onClick={() => void runAnalyze()}
            >
              {analyzeAction.pending ? "Analyzing…" : "Analyze"}
            </Button>
          </div>
          {analyzeAction.error !== null ? (
            <p role="alert" className="text-xs text-destructive">
              Analysis failed: {analyzeAction.error.message}
            </p>
          ) : null}
        </PageSection>
      ) : null}

      <PageSection title="Recent diagnoses">
        <div className="flex flex-wrap items-center gap-2">
          {(["all", "deterministic", "agent"] as const).map((tier) => (
            <Button
              key={tier}
              size="sm"
              variant={tierFilter === tier ? "default" : "outline"}
              onClick={() => setTierFilter(tier)}
            >
              {tier === "all" ? "All tiers" : tier}
            </Button>
          ))}
        </div>

        {loading ? (
          <p className="text-sm text-muted-foreground">Loading triage diagnoses…</p>
        ) : error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            Failed to load diagnoses: {error}
          </p>
        ) : reports.length === 0 ? (
          <EmptyState title="No triage diagnoses yet">
            <p>Automatic shadow diagnoses and manual analyses will appear here.</p>
          </EmptyState>
        ) : (
          <>
            <ul data-slot="triage-list" className="divide-y rounded-lg border bg-card px-3">
              {reports.map((report) => (
                <li
                  key={report.id}
                  data-slot="triage-row"
                  className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 py-3"
                >
                  <StateRing state={ringForCategory(report.verdict.category)} label={report.verdict.category} />
                  <div className="flex min-w-0 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="break-words text-left text-sm font-medium hover:underline"
                        onClick={() => setSelectedId(report.id)}
                      >
                        {report.verdict.summary}
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Badge variant="outline">{report.verdict.category}</Badge>
                      <Badge variant="secondary">{report.verdict.confidence}</Badge>
                      <Badge variant="outline">{report.tier}</Badge>
                      <button
                        type="button"
                        className="font-mono hover:underline"
                        onClick={() => nav.navigate(targetForSubject(report.subject))}
                      >
                        {report.subject}
                      </button>
                      <CopyValue value={report.id} />
                      <time dateTime={new Date(report.at).toISOString()}>
                        {new Date(report.at).toLocaleString()}
                      </time>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            {!compact && nextCursor !== undefined ? (
              <div>
                <Button variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
                  {loadingMore ? "Loading…" : "Load more"}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </PageSection>

      {!compact && (selectedReport !== null || loadingDetail) ? (
        <PageSection title="Diagnosis detail">
          {loadingDetail && selectedReport === null ? (
            <p className="text-sm text-muted-foreground">Loading report details…</p>
          ) : selectedReport !== null ? (
            <div data-slot="triage-detail" className="flex flex-col gap-3 rounded-lg border bg-card p-4 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <StateRing
                  state={ringForCategory(selectedReport.verdict.category)}
                  label={selectedReport.verdict.category}
                />
                <Badge>{selectedReport.verdict.category}</Badge>
                <Badge variant="secondary">confidence: {selectedReport.verdict.confidence}</Badge>
                <Badge variant="outline">tier: {selectedReport.tier}</Badge>
                <Badge variant="outline">trigger: {selectedReport.trigger}</Badge>
                <CopyValue value={selectedReport.id} />
                <Button
                  size="sm"
                  variant="outline"
                  className="ml-auto"
                  onClick={() => nav.navigate(targetForSubject(selectedReport.subject))}
                >
                  Open {selectedReport.subject}
                </Button>
              </div>
              <p className="font-medium">{selectedReport.verdict.summary}</p>
              <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                <span>Recommended action: {selectedReport.verdict.recommendedAction}</span>
                <span>Duration: {selectedReport.durationMs} ms</span>
                {selectedReport.harness !== undefined ? <span>Harness: {selectedReport.harness}</span> : null}
              </div>
              {selectedReport.verdict.suggestedFix !== undefined ? (
                <div className="rounded border bg-background p-2.5 text-xs">
                  <span className="font-semibold">Suggested fix: </span>
                  {selectedReport.verdict.suggestedFix}
                </div>
              ) : null}
              {selectedReport.verdict.evidence.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-semibold text-muted-foreground">Evidence</span>
                  <ul className="list-disc space-y-1 pl-5 text-xs">
                    {selectedReport.verdict.evidence.map((line, i) => (
                      <li key={i} className="break-words font-mono">
                        {line}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {selectedReport.escalationNote !== undefined ? (
                <p className="text-xs text-muted-foreground">Note: {selectedReport.escalationNote}</p>
              ) : null}
            </div>
          ) : null}
        </PageSection>
      ) : null}
    </div>
  );
}

export const triageDiagnosesScreen = defineScreen<TriageDiagnosesParams>({
  id: "triage.diagnoses",
  title: "Triage Diagnoses",
  layouts: ["full", "pane", "card"],
  component: TriageDiagnosesView,
});
