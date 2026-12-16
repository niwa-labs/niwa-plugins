/** Trusted `watch.anomalies` screen: stuck/looping/waiting-human anomalies, active subjects, and incident history. */

import { useCallback, useEffect, useState, type ReactElement } from "react";

import {
  defineScreen,
  target,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
} from "@niwa-labs/niwa/ui";
import { Button, CopyValue, EmptyState, PageHeading, PageSection, StateRing } from "@niwa-labs/niwa/ui-kit";

import type { Reading, WatchKind, WatchState, WatchStateCounts } from "../records.ts";
import { decisionText, decisionTypes } from "./decisions.ts";
import {
  KIND_LABEL,
  RING,
  STATE_LABEL,
  agoText,
  incidents,
  ordered,
  subjectName,
  troubled,
  type FlagRecord,
  type Incident,
} from "./subjects.ts";

export interface WatchAnomaliesParams extends Record<string, unknown> {
  readonly state?: WatchState;
  readonly kind?: WatchKind;
}

interface WatchListResult {
  readonly subjects: readonly Reading[];
  readonly counts: WatchStateCounts;
  readonly nextCursor?: string;
}

interface StoredRecordRow {
  readonly id: string;
  readonly type: string;
  readonly at: number;
  readonly data: unknown;
  readonly actor?: unknown;
}

function SubjectLink({
  subject,
  onNavigate,
}: {
  readonly subject: string;
  readonly onNavigate: (to: ReturnType<typeof target.entity>) => void;
}): ReactElement {
  const name = subjectName(subject);
  if (name.kind === "run") {
    return (
      <span className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium">
        <span>Run</span>
        <button
          type="button"
          className="font-mono text-sm underline-offset-2 hover:underline"
          onClick={() => onNavigate(target.entity("run", name.id))}
        >
          {name.id}
        </button>
      </span>
    );
  }
  const sessionId = name.harness ? `${name.harness} ${name.id}` : name.id;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium">
      <span>Session {name.harness}</span>
      <button
        type="button"
        className="font-mono text-sm underline-offset-2 hover:underline"
        onClick={() => onNavigate(target.entity("session", sessionId))}
      >
        {name.id}
      </button>
      <CopyValue value={name.id} />
    </span>
  );
}

function SubjectRow({
  reading,
  now,
  onNavigate,
}: {
  readonly reading: Reading;
  readonly now: number;
  readonly onNavigate: (to: ReturnType<typeof target.entity>) => void;
}): ReactElement {
  return (
    <li
      data-slot="subject-row"
      data-state={reading.state}
      className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 py-3"
    >
      <StateRing state={RING[reading.state]} label={STATE_LABEL[reading.state]} />
      <div className="flex min-w-0 flex-col gap-1">
        <SubjectLink subject={reading.subject} onNavigate={onNavigate} />
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className={troubled(reading.state) ? "font-medium text-destructive" : "font-medium text-foreground"}>
            {STATE_LABEL[reading.state]}
          </span>
          {reading.kind === undefined ? null : <span>{KIND_LABEL[reading.kind]}</span>}
          <span>Since {agoText(reading.since, now)}</span>
          <span>Last activity {agoText(reading.last, now)}</span>
        </p>
      </div>
    </li>
  );
}

function IncidentRow({
  incident,
  now,
  onNavigate,
}: {
  readonly incident: Incident;
  readonly now: number;
  readonly onNavigate: (to: ReturnType<typeof target.entity>) => void;
}): ReactElement {
  const recovered = incident.recoveredAt !== undefined;
  return (
    <li
      data-slot="incident-row"
      data-recovered={recovered}
      className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 py-3"
    >
      <StateRing state={recovered ? "done" : "failed"} label={recovered ? "Recovered" : "Stuck"} />
      <div className="flex min-w-0 flex-col gap-1">
        <SubjectLink subject={incident.subject} onNavigate={onNavigate} />
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{KIND_LABEL[incident.kind]}</span>
          <span>Flagged {agoText(incident.since, now)}</span>
          {incident.recoveredAt === undefined ? null : <span>Recovered {agoText(incident.recoveredAt, now)}</span>}
        </p>
      </div>
    </li>
  );
}

export function WatchAnomaliesView({ params, layout }: ScreenComponentProps<WatchAnomaliesParams>): ReactElement {
  const client = useNiwa();
  const nav = useNavigation();
  const [subjects, setSubjects] = useState<Reading[]>([]);
  const [counts, setCounts] = useState<WatchStateCounts>({});
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [flagRows, setFlagRows] = useState<FlagRecord[]>([]);
  const [decisionRows, setDecisionRows] = useState<Array<{ id: string; at: number; text: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [page, flagsRes, decisionsRes] = await Promise.all([
        client.call<WatchListResult>("watch.list", {
          limit: 100,
          ...(params.state === undefined ? {} : { state: params.state }),
          ...(params.kind === undefined ? {} : { kind: params.kind }),
        }),
        client
          .call<{ records?: readonly StoredRecordRow[] }>("niwa.records.read", {
            types: ["watch.stuck", "watch.recovered"],
            limit: 200,
          })
          .catch(() => ({ records: [] })),
        client
          .call<{ records?: readonly StoredRecordRow[] }>("niwa.records.read", {
            types: decisionTypes,
            limit: 100,
          })
          .catch(() => ({ records: [] })),
      ]);

      setSubjects([...page.subjects]);
      setCounts(page.counts);
      setNextCursor(page.nextCursor);
      setFlagRows(
        (flagsRes.records ?? []).map((row) => ({ type: row.type, data: row.data, at: row.at })),
      );
      setDecisionRows(
        (decisionsRes.records ?? []).flatMap((row) => {
          const text = decisionText(row);
          return text ? [{ id: row.id, at: row.at, text }] : [];
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, params.state, params.kind]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("watch", {
    onEvent: () => {
      void load();
    },
  });

  const loadMore = async (): Promise<void> => {
    if (nextCursor === undefined || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await client.call<WatchListResult>("watch.list", {
        limit: 100,
        cursor: nextCursor,
        ...(params.state === undefined ? {} : { state: params.state }),
        ...(params.kind === undefined ? {} : { kind: params.kind }),
      });
      setSubjects((prev) => {
        const seen = new Set(prev.map((one) => one.subject));
        return [...prev, ...page.subjects.filter((one) => !seen.has(one.subject))];
      });
      setNextCursor(page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  };

  const now = Date.now();
  const rows = ordered(subjects);
  const urgentCount = (counts.stuck ?? 0) + (counts.looping ?? 0) + (counts["waiting-human"] ?? 0);
  const needsAttention = (one: Reading) => troubled(one.state) || one.state === "waiting-human";
  const urgent = rows.filter(needsAttention);
  const rest = rows.filter((one) => !needsAttention(one));
  const flags = incidents(flagRows);
  const compact = layout === "card";

  const renderList = (items: readonly Reading[]): ReactElement => (
    <ul data-slot="subjects" className="divide-y rounded-lg border bg-card px-3">
      {items.map((reading) => (
        <SubjectRow key={reading.subject} reading={reading} now={now} onNavigate={(to) => nav.navigate(to)} />
      ))}
    </ul>
  );

  return (
    <div className="flex min-w-0 flex-col gap-5" data-screen="watch.anomalies" data-layout={layout}>
      {!compact ? (
        <PageHeading
          title="Watch"
          meta="Live session and workflow run liveness, anomalies, and incident history"
        />
      ) : null}

      {loading ? (
        <p className="text-sm text-muted-foreground">Loading watched sessions and runs…</p>
      ) : error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          Failed to load watch readings: {error}
        </p>
      ) : rows.length === 0 ? (
        <EmptyState title="No active sessions or runs">
          <p>Watched sessions and workflow runs appear here once active.</p>
        </EmptyState>
      ) : (
        <>
          <PageSection title={`Needs attention${urgentCount > 0 ? ` (${String(urgentCount)})` : ""}`}>
            {urgent.length > 0 ? (
              renderList(urgent)
            ) : (
              <p className="text-sm text-muted-foreground">Nothing is stuck, looping, or waiting for input.</p>
            )}
          </PageSection>

          {!compact && rest.length > 0 ? (
            <PageSection title="Other active subjects">{renderList(rest)}</PageSection>
          ) : null}

          {!compact && nextCursor !== undefined ? (
            <div>
              <Button variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? "Loading…" : "Load more"}
              </Button>
            </div>
          ) : null}
        </>
      )}

      {!compact && decisionRows.length > 0 ? (
        <PageSection title="Recent merge and record decisions">
          <ul className="divide-y rounded-lg border bg-card px-3">
            {[...decisionRows].reverse().map((row) => (
              <li key={row.id} className="py-2 text-sm">
                {row.text} · {agoText(row.at, now)}
              </li>
            ))}
          </ul>
        </PageSection>
      ) : null}

      {!compact ? (
        <PageSection title="Incident history">
          {flags.length === 0 ? (
            <p className="text-sm text-muted-foreground">No recent stuck or recovery incidents.</p>
          ) : (
            <ul data-slot="incidents" className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
              {flags.map((incident) => (
                <IncidentRow
                  key={`${incident.subject}/${incident.kind}/${String(incident.since)}`}
                  incident={incident}
                  now={now}
                  onNavigate={(to) => nav.navigate(to)}
                />
              ))}
            </ul>
          )}
        </PageSection>
      ) : null}
    </div>
  );
}

export const watchAnomaliesScreen = defineScreen<WatchAnomaliesParams>({
  id: "watch.anomalies",
  title: "Watch",
  layouts: ["full", "pane", "card"],
  component: WatchAnomaliesView,
});
