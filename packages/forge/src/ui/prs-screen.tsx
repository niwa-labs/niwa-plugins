/** Trusted `forge.prs` list screen: observed PRs, CI status, armed merges, and watched repository poll health. */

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
import { Badge, Button, CopyValue, DataValue, EmptyState, PageHeading, PageSection, StateRing } from "@niwa-labs/niwa/ui-kit";

import type { ObservedPr, PendingMerge, RepoStatus } from "../actions.ts";
import type { Repo } from "../record-types.ts";
import {
  CHECKS_LABEL,
  CHECKS_RING,
  MODE_LABEL,
  PIPELINE_RING,
  PIPELINE_STATUS,
  PR_FILTER_LABELS,
  PR_STATUS,
  armedBy,
  byRepo,
  cancelInput,
  fetchAllPages,
  isDraft,
  parseRepoString,
  pipelineText,
  pipelinesOfPr,
  prKey,
  prLabel,
  prListInput,
  repoLabel,
  type PrFilter,
} from "./pulls.ts";

export interface ForgePrsParams extends Record<string, unknown> {
  readonly repo?: string;
  readonly filter?: PrFilter | "ci" | "reviews" | "merge";
}

const PR_PAGE_SIZE = 20;
const LIST_PAGE_SIZE = 100;
const PR_FILTERS: readonly PrFilter[] = ["open", "all", "merged", "closed"];

function RepoRow({
  repo,
  status,
  onSynced,
}: {
  readonly repo: Repo;
  readonly status?: RepoStatus;
  readonly onSynced: () => void;
}): ReactElement {
  const sync = useAction<{ repo: { host: string; path: string } }, { written: number }>("forge.repo.sync");
  const handleSync = async (): Promise<void> => {
    await sync.call({ repo: { host: repo.host, path: repo.path } });
    onSynced();
  };

  return (
    <li data-slot="repo-row" className="flex min-w-0 flex-wrap items-center gap-3 py-2">
      <DataValue value={repoLabel(repo)} />
      {status?.lastError !== undefined ? (
        <Badge variant="destructive">Poll error</Badge>
      ) : status?.eventsMissed === true ? (
        <Badge variant="secondary">Events missed</Badge>
      ) : status?.lastOkAt !== undefined ? (
        <Badge variant="outline">Healthy</Badge>
      ) : null}
      <Button
        className="ml-auto"
        variant="outline"
        size="sm"
        disabled={sync.pending}
        onClick={() => void handleSync()}
      >
        Sync
      </Button>
      {sync.error !== null ? (
        <span role="alert" className="text-xs text-destructive">
          Sync failed: {sync.error.message}
        </span>
      ) : null}
      {sync.data !== null ? (
        <span className="text-xs text-muted-foreground">{sync.data.written} records updated</span>
      ) : null}
    </li>
  );
}

function ArmedCard({
  pending,
  title,
  onOpen,
  onChanged,
}: {
  readonly pending: PendingMerge;
  readonly title: string | undefined;
  readonly onOpen: () => void;
  readonly onChanged: () => void;
}): ReactElement {
  const cancel = useAction<{ repo: { host: string; path: string }; number: number }, { cancelled: boolean }>(
    "forge.pr.merge.cancel",
  );
  const input = cancelInput(pending);
  const handleCancel = async (): Promise<void> => {
    if (input === undefined) return;
    await cancel.call(input);
    onChanged();
  };

  return (
    <li
      data-slot="armed-merge"
      data-mode={pending.mode}
      className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 py-3"
    >
      <StateRing state="waiting" label="Merge armed" />
      <div className="flex min-w-0 flex-col gap-1">
        <button type="button" className="break-words text-left text-sm font-medium hover:underline" onClick={onOpen}>
          {prLabel(pending.pr)}
          {title === undefined ? "" : ` · ${title}`}
        </button>
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{MODE_LABEL[pending.mode]}</span>
          <CopyValue value={pending.expectHead} label={`Head ${pending.expectHead.slice(0, 8)}`} />
        </p>
        {input === undefined ? (
          <span className="text-xs text-muted-foreground">Cancel via {pending.cancel.action}</span>
        ) : (
          <div>
            <Button variant="outline" size="sm" disabled={cancel.pending} onClick={() => void handleCancel()}>
              Cancel merge
            </Button>
          </div>
        )}
        {cancel.error !== null ? (
          <span role="alert" className="text-xs text-destructive">
            Cancel failed: {cancel.error.message}
          </span>
        ) : null}
        {cancel.data?.cancelled === false ? (
          <span role="status" className="text-xs text-muted-foreground">
            No pending merge remains on the server.
          </span>
        ) : null}
      </div>
    </li>
  );
}

function PrRow({
  one,
  armed,
  compact,
  onOpen,
}: {
  readonly one: ObservedPr;
  readonly armed: PendingMerge | undefined;
  readonly compact: boolean;
  readonly onOpen: () => void;
}): ReactElement {
  const pipelines = pipelinesOfPr(one);
  const extraPipelines = one.pipelinesTotal === undefined ? 0 : Math.max(0, one.pipelinesTotal - pipelines.length);

  return (
    <li data-slot="pr-row" data-state={one.state} className="flex min-w-0 flex-col gap-1 py-2">
      <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3">
        <StateRing state={CHECKS_RING[one.checks]} label={CHECKS_LABEL[one.checks]} />
        <div className="flex min-w-0 flex-col gap-1">
          <button type="button" className="break-words text-left text-sm font-medium hover:underline" onClick={onOpen}>
            {one.title}
          </button>
          <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <CopyValue value={prLabel(one.pr)} />
            <span className="break-all">
              {one.branch} → {one.base}
            </span>
            <span>{isDraft(one) ? "Draft" : PR_STATUS[one.state]}</span>
            {armed === undefined ? null : <Badge variant="secondary">Merge armed</Badge>}
            <span className={one.checks === "red" ? "font-medium text-destructive" : "font-medium text-foreground"}>
              {CHECKS_LABEL[one.checks]}
            </span>
          </p>
        </div>
      </div>
      {!compact && pipelines.length > 0 ? (
        <ul data-slot="pipelines" className="ml-6 flex flex-col gap-0.5">
          {pipelines.map((pipeline) => (
            <li key={pipeline.pipeline} className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <StateRing state={PIPELINE_RING[pipeline.state]} label={PIPELINE_STATUS[pipeline.state]} />
              <span className="font-mono">{pipelineText(pipeline)}</span>
              <span>{PIPELINE_STATUS[pipeline.state]}</span>
            </li>
          ))}
          {extraPipelines > 0 ? <li className="text-xs text-muted-foreground">+{extraPipelines} more</li> : null}
        </ul>
      ) : null}
    </li>
  );
}

export function ForgePrsView({ params, layout }: ScreenComponentProps<ForgePrsParams>): ReactElement {
  const client = useNiwa();
  const nav = useNavigation();
  const initialFilter: PrFilter =
    params.filter === "all" || params.filter === "merged" || params.filter === "closed" ? params.filter : "open";
  const [filter, setFilter] = useState<PrFilter>(initialFilter);
  const [prs, setPrs] = useState<ObservedPr[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [pendingMerges, setPendingMerges] = useState<PendingMerge[]>([]);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [repoStatuses, setRepoStatuses] = useState<Map<string, RepoStatus>>(new Map());
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const repoFilter = typeof params.repo === "string" ? parseRepoString(params.repo) ?? undefined : undefined;
  const onlyFailingCi = params.filter === "ci";

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [prPage, armedItems, repoItems, statusItems] = await Promise.all([
        client.call<{ items: ObservedPr[]; nextCursor?: string }>(
          "forge.pr.list",
          prListInput(filter, PR_PAGE_SIZE, undefined, repoFilter),
        ),
        fetchAllPages<PendingMerge>((cursor) =>
          client.call("forge.pr.merge.pending", {
            ...(repoFilter === undefined ? {} : { repo: repoFilter }),
            limit: LIST_PAGE_SIZE,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        ),
        fetchAllPages<Repo>((cursor) =>
          client.call("forge.repo.list", {
            limit: LIST_PAGE_SIZE,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        ),
        fetchAllPages<RepoStatus>((cursor) =>
          client.call("forge.repo.status", {
            ...(repoFilter === undefined ? {} : { repo: repoFilter }),
            limit: LIST_PAGE_SIZE,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        ).catch(() => [] as RepoStatus[]),
      ]);
      setPrs(prPage.items);
      setNextCursor(prPage.nextCursor);
      setPendingMerges(armedItems);
      setRepos(repoItems);
      setRepoStatuses(new Map(statusItems.map((s) => [repoLabel(s.repo), s])));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, filter, repoFilter?.host, repoFilter?.path]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("forge", {
    onEvent: () => {
      void load();
    },
  });

  const loadMore = async (): Promise<void> => {
    if (nextCursor === undefined || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await client.call<{ items: ObservedPr[]; nextCursor?: string }>(
        "forge.pr.list",
        prListInput(filter, PR_PAGE_SIZE, nextCursor, repoFilter),
      );
      setPrs((prev) => {
        const seen = new Set(prev.map((one) => prKey(one.pr)));
        return [...prev, ...page.items.filter((one) => !seen.has(prKey(one.pr)))];
      });
      setNextCursor(page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  };

  const visiblePrs = onlyFailingCi ? prs.filter((one) => one.checks === "red" || one.checks === "pending") : prs;
  const titles = new Map(prs.map((one) => [prKey(one.pr), one.title]));
  const armed = armedBy(pendingMerges);
  const compact = layout === "card";

  return (
    <div className="flex min-w-0 flex-col gap-5" data-screen="forge.prs" data-layout={layout}>
      {!compact ? (
        <PageHeading
          title="Pull Requests"
          meta={params.repo ? `Repository ${params.repo}` : "Observed pull requests, CI checks, and armed merges"}
        />
      ) : null}

      <PageSection title="Pull requests">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="PR state filter">
          {PR_FILTERS.map((kind) => (
            <Button
              key={kind}
              aria-pressed={filter === kind}
              variant={filter === kind ? "default" : "outline"}
              size="sm"
              onClick={() => setFilter(kind)}
            >
              {PR_FILTER_LABELS[kind]}
            </Button>
          ))}
        </div>

        {loading ? (
          <p className="text-sm text-muted-foreground">Loading pull requests…</p>
        ) : error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            Failed to load pull requests: {error}
          </p>
        ) : visiblePrs.length === 0 ? (
          <EmptyState title="No pull requests observed">
            <p>Watch a repository to track its pull requests, pipelines, and merge queues.</p>
          </EmptyState>
        ) : (
          <>
            {byRepo(visiblePrs).map((group) => (
              <div key={repoLabel(group.repo)} data-slot="repo-prs" className="flex min-w-0 flex-col gap-1">
                <h4 className="text-xs text-muted-foreground">
                  <DataValue value={repoLabel(group.repo)} />
                </h4>
                <ul className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
                  {group.prs.map((one) => (
                    <PrRow
                      key={prKey(one.pr)}
                      one={one}
                      armed={armed.get(prKey(one.pr))}
                      compact={compact}
                      onOpen={() => nav.navigate(target.pr(repoLabel(one.pr.repo), one.pr.number))}
                    />
                  ))}
                </ul>
              </div>
            ))}
            {nextCursor !== undefined && !compact ? (
              <div>
                <Button variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
                  {loadingMore ? "Loading…" : "Load more"}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </PageSection>

      {!compact ? (
        <>
          <PageSection title="Pending merges">
            {pendingMerges.length === 0 ? (
              <p className="text-sm text-muted-foreground">No armed or queued merges.</p>
            ) : (
              <ul data-slot="armed-merges" className="divide-y rounded-lg border bg-card px-3">
                {pendingMerges.map((one) => (
                  <ArmedCard
                    key={one.externalId}
                    pending={one}
                    title={titles.get(prKey(one.pr))}
                    onOpen={() =>
                      nav.navigate(target.pr(repoLabel(one.pr.repo), one.pr.number, { section: "merge" }))
                    }
                    onChanged={() => void load()}
                  />
                ))}
              </ul>
            )}
          </PageSection>

          <PageSection title="Watched repositories">
            {repos.length === 0 ? (
              <p className="text-sm text-muted-foreground">No watched repositories yet.</p>
            ) : (
              <ul data-slot="repos" className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
                {repos.map((repo) => (
                  <RepoRow
                    key={`${repo.host}/${String(repo.projectId)}`}
                    repo={repo}
                    status={repoStatuses.get(repoLabel(repo))}
                    onSynced={() => void load()}
                  />
                ))}
              </ul>
            )}
          </PageSection>
        </>
      ) : null}
    </div>
  );
}

export const forgePrsScreen = defineScreen<ForgePrsParams>({
  id: "forge.prs",
  title: "Pull Requests",
  layouts: ["full", "pane", "card"],
  component: ForgePrsView,
});
