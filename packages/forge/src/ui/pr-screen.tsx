/**
 * Trusted `forge.pr` entity screen (`owns: "pr"`, `layouts: ["full", "pane", "card"]`).
 *
 * Displays PR head SHA, CI pipelines & jobs (with tail logs and `DiscussDraft` for failed checks),
 * review comments & discussions (reply/resolve/create), and merge controls with conditional head SHA verification.
 */

import { useCallback, useEffect, useState, type ReactElement } from "react";

import { isPrRef } from "@niwa-labs/niwa/surface/contract";
import {
  DiscussDraft,
  defineScreen,
  target,
  useAction,
  useLive,
  useNavigation,
  useNiwa,
  type DiscussDraftInput,
  type ScreenComponentProps,
} from "@niwa-labs/niwa/ui";
import {
  Alert,
  Badge,
  Button,
  CopyValue,
  DataValue,
  PageHeading,
  PageSection,
  StateRing,
  Textarea,
} from "@niwa-labs/niwa/ui-kit";

import type { Comment, Job, MergeOutcome, PendingMerge, PipelineItem, PullRequest } from "../actions.ts";
import type { ChecksState, MergeMethod, MergeWhen } from "../record-types.ts";
import {
  CHECKS_LABEL,
  CHECKS_RING,
  MODE_LABEL,
  PIPELINE_RING,
  PIPELINE_STATUS,
  cancelInput,
  failedCheckDiscussDraft,
  parseRepoString,
  pipelineText,
  repoLabel,
} from "./pulls.ts";

export type ForgePrSection = "overview" | "checks" | "reviews" | "merge";

export interface ForgePrParams extends Record<string, unknown> {
  readonly repo?: string;
  readonly number?: number | string;
  readonly section?: ForgePrSection;
}

interface ChecksReadResult {
  readonly head: string;
  readonly state: ChecksState;
  readonly pipeline?: number;
}

function resolvePrCoords(
  params: ForgePrParams,
  navTarget?: ScreenComponentProps<ForgePrParams>["target"],
): { readonly repo: string; readonly number: number; readonly section: ForgePrSection } | null {
  let repo = typeof params.repo === "string" ? params.repo : undefined;
  let num = typeof params.number === "number" ? params.number : typeof params.number === "string" ? Number(params.number) : undefined;
  let section: ForgePrSection =
    params.section === "checks" || params.section === "reviews" || params.section === "merge"
      ? params.section
      : "overview";

  if (navTarget?.type === "entity" && isPrRef(navTarget.ref)) {
    repo = repo ?? navTarget.ref.repo;
    num = num ?? navTarget.ref.number;
    if (
      params.section === undefined &&
      (navTarget.section === "checks" || navTarget.section === "reviews" || navTarget.section === "merge")
    ) {
      section = navTarget.section;
    }
  }

  if (repo === undefined || num === undefined || !Number.isSafeInteger(num) || num < 1) return null;
  return { repo, number: num, section };
}

export function ForgePrView({ params, layout, target: screenTarget }: ScreenComponentProps<ForgePrParams>): ReactElement {
  const client = useNiwa();
  const nav = useNavigation();
  const coords = resolvePrCoords(params, screenTarget);
  const parsedRepo = coords === null ? null : parseRepoString(coords.repo);

  const [activeSection, setActiveSection] = useState<ForgePrSection>(coords?.section ?? "overview");
  const [pr, setPr] = useState<PullRequest | null>(null);
  const [checks, setChecks] = useState<ChecksReadResult | null>(null);
  const [pipelines, setPipelines] = useState<PipelineItem[]>([]);
  const [jobsByPipeline, setJobsByPipeline] = useState<Record<number, Job[]>>({});
  const [jobLog, setJobLog] = useState<{ job: number; log: string; truncated?: boolean } | null>(null);
  const [comments, setComments] = useState<Comment[]>([]);
  const [unresolvedOnly, setUnresolvedOnly] = useState(false);
  const [pendingMerge, setPendingMerge] = useState<PendingMerge | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Merge controls state (head SHA conditional check)
  const [expectedHeadInput, setExpectedHeadInput] = useState("");
  const [mergeMethod, setMergeMethod] = useState<MergeMethod>("squash");
  const [mergeWhen, setMergeWhen] = useState<MergeWhen>("pipeline");

  // Comment composer state
  const [newCommentBody, setNewCommentBody] = useState("");
  const [replyDiscussion, setReplyDiscussion] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState("");

  // DiscussDraft composer state for failed checks
  const [discussDraft, setDiscussDraft] = useState<DiscussDraftInput | null>(null);

  const mergeAction = useAction<
    { repo: { host: string; path: string }; number: number; expectHead: string; method: MergeMethod; when: MergeWhen },
    MergeOutcome
  >("forge.pr.merge");
  const cancelMergeAction = useAction<{ repo: { host: string; path: string }; number: number }, { cancelled: boolean }>(
    "forge.pr.merge.cancel",
  );
  const createCommentAction = useAction<
    { repo: { host: string; path: string }; number: number; body: string },
    { comment: number; discussion: string }
  >("forge.comment.create");
  const replyCommentAction = useAction<
    { repo: { host: string; path: string }; number: number; discussion: string; body: string },
    { comment: number; discussion: string }
  >("forge.comment.reply");
  const resolveCommentAction = useAction<
    { repo: { host: string; path: string }; number: number; discussion: string; resolved: boolean },
    { discussion: string; resolved: boolean }
  >("forge.comment.resolve");

  useEffect(() => {
    if (coords?.section !== undefined) setActiveSection(coords.section);
  }, [coords?.section]);

  const load = useCallback(async () => {
    if (coords === null || parsedRepo === null) return;
    setLoading(true);
    setError(null);
    try {
      const [prData, checksData, commentsData, pendingData] = await Promise.all([
        client.call<PullRequest>("forge.pr.read", { repo: parsedRepo, number: coords.number, landing: true }),
        client
          .call<ChecksReadResult>("forge.checks.read", { repo: parsedRepo, number: coords.number })
          .catch(() => null),
        client
          .call<{ items: Comment[] }>("forge.comment.read", {
            repo: parsedRepo,
            number: coords.number,
            unresolvedOnly,
            limit: 50,
          })
          .catch(() => ({ items: [] })),
        client
          .call<{ items: PendingMerge[] }>("forge.pr.merge.pending", { repo: parsedRepo, limit: 50 })
          .catch(() => ({ items: [] })),
      ]);

      setPr(prData);
      setChecks(checksData);
      setComments(commentsData.items);
      const matchedPending = pendingData.items.find((one) => one.pr.number === coords.number) ?? null;
      setPendingMerge(matchedPending);
      setExpectedHeadInput((prev) => (prev === "" ? prData.head : prev));

      if (prData.landing !== undefined && prData.landing.pipelines.length > 0) {
        setPipelines(prData.landing.pipelines.map(({ repo: _r, ...item }) => item));
      } else {
        const pipePage = await client
          .call<{ items: PipelineItem[] }>("forge.pipeline.read", {
            repo: parsedRepo,
            sha: prData.head,
            limit: 10,
          })
          .catch(() => ({ items: [] }));
        setPipelines(pipePage.items);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, coords?.repo, coords?.number, parsedRepo?.host, parsedRepo?.path, unresolvedOnly]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("forge", {
    onEvent: () => {
      void load();
    },
  });

  if (coords === null || parsedRepo === null) {
    return (
      <div className="p-3" data-screen="forge.pr" data-layout={layout}>
        <Alert>Pull request target is missing a valid repository and number.</Alert>
      </div>
    );
  }

  const loadJobs = async (pipelineId: number): Promise<void> => {
    const res = await client.call<{ items: Job[] }>("forge.job.read", {
      repo: parsedRepo,
      pipeline: pipelineId,
      limit: 50,
    });
    setJobsByPipeline((prev) => ({ ...prev, [pipelineId]: res.items }));
  };

  const loadJobTail = async (jobId: number): Promise<void> => {
    const res = await client.call<{ job: number; log: string; truncated?: boolean }>("forge.job.log", {
      repo: parsedRepo,
      job: jobId,
      bytes: 8192,
    });
    setJobLog(res);
  };

  const openDiscussFailedCheck = (pipeline?: number, job?: Job): void => {
    setDiscussDraft(
      failedCheckDiscussDraft({
        repo: coords.repo,
        number: coords.number,
        head: pr?.head ?? checks?.head,
        pipeline: pipeline ?? checks?.pipeline ?? pipelines[0]?.pipeline,
        job,
      }),
    );
  };

  const checksState: ChecksState = checks?.state ?? "none";
  const headMatches = pr !== null && expectedHeadInput.trim().toLowerCase() === pr.head.toLowerCase();
  const hasFailedPipeline =
    checksState === "red" || pipelines.some((p) => p.state === "failed");

  if (layout === "card") {
    return (
      <div
        className="flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-3 text-card-foreground"
        data-screen="forge.pr"
        data-layout="card"
      >
        <div className="flex items-center gap-2">
          <StateRing state={CHECKS_RING[checksState]} label={CHECKS_LABEL[checksState]} />
          <span className="truncate text-sm font-medium">{pr?.title ?? `${coords.repo}!${String(coords.number)}`}</span>
          <Badge variant="outline" className="ml-auto">
            {pr?.draft ? "Draft" : pr?.state ?? "loading"}
          </Badge>
        </div>
        {pr !== null ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              {pr.branch} → {pr.base}
            </span>
            <CopyValue value={pr.head} label={pr.head.slice(0, 8)} />
            <span>{CHECKS_LABEL[checksState]}</span>
          </div>
        ) : null}
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => nav.navigate(target.pr(coords.repo, coords.number))}
          >
            Open PR
          </Button>
          {hasFailedPipeline ? (
            <Button size="sm" variant="secondary" onClick={() => openDiscussFailedCheck()}>
              Discuss failure
            </Button>
          ) : null}
        </div>
        {discussDraft !== null ? (
          <DiscussDraft
            draft={discussDraft}
            onSend={async (draft) => {
              await client.ui.discuss(draft);
              setDiscussDraft(null);
            }}
            onClose={() => setDiscussDraft(null)}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-5" data-screen="forge.pr" data-layout={layout}>
      <PageHeading
        title={pr?.title ?? `${coords.repo}!${String(coords.number)}`}
        meta={`${coords.repo}!${String(coords.number)}${pr ? ` · ${pr.branch} → ${pr.base}` : ""}`}
      />

      {loading && pr === null ? (
        <p className="text-sm text-muted-foreground">Loading pull request…</p>
      ) : error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          Failed to load pull request: {error}
        </p>
      ) : pr !== null ? (
        <>
          <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2 text-xs">
            <StateRing state={CHECKS_RING[checksState]} label={CHECKS_LABEL[checksState]} />
            <Badge variant={pr.state === "open" ? "default" : "secondary"}>
              {pr.draft ? "Draft" : pr.state}
            </Badge>
            <span className="font-medium">{CHECKS_LABEL[checksState]}</span>
            <span className="text-muted-foreground">Head:</span>
            <CopyValue value={pr.head} label={pr.head.slice(0, 12)} />
            {pr.landing?.targetSha !== undefined ? (
              <>
                <span className="text-muted-foreground">Target:</span>
                <CopyValue value={pr.landing.targetSha} label={pr.landing.targetSha.slice(0, 12)} />
              </>
            ) : null}
            {pr.author !== undefined ? <span className="text-muted-foreground">Author: {pr.author}</span> : null}
            {pendingMerge !== null ? <Badge variant="secondary">{MODE_LABEL[pendingMerge.mode]}</Badge> : null}
            <Button size="sm" variant="outline" className="ml-auto" onClick={() => void load()}>
              Refresh
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Pull request sections">
            {(["overview", "checks", "reviews", "merge"] as const).map((sec) => (
              <Button
                key={sec}
                size="sm"
                variant={activeSection === sec ? "default" : "outline"}
                onClick={() => setActiveSection(sec)}
              >
                {sec === "overview"
                  ? "Overview"
                  : sec === "checks"
                    ? `Checks (${pipelines.length})`
                    : sec === "reviews"
                      ? `Reviews (${comments.length})`
                      : "Merge"}
              </Button>
            ))}
            <Button
              size="sm"
              variant="outline"
              onClick={() => nav.navigate(target.pr(coords.repo, coords.number, { section: "evidence" }))}
            >
              Evidence
            </Button>
          </div>

          {activeSection === "overview" || activeSection === "checks" ? (
            <PageSection title="CI pipelines and jobs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">Aggregate checks: {CHECKS_LABEL[checksState]}</span>
                {hasFailedPipeline ? (
                  <Button size="sm" variant="secondary" onClick={() => openDiscussFailedCheck()}>
                    Discuss failed check
                  </Button>
                ) : null}
              </div>

              {discussDraft !== null ? (
                <DiscussDraft
                  draft={discussDraft}
                  onSend={async (draft) => {
                    await client.ui.discuss(draft);
                    setDiscussDraft(null);
                  }}
                  onClose={() => setDiscussDraft(null)}
                />
              ) : null}

              {pipelines.length === 0 ? (
                <p className="text-sm text-muted-foreground">No pipelines observed for this head SHA.</p>
              ) : (
                <ul className="divide-y rounded-lg border bg-card px-3">
                  {pipelines.map((pipeline) => {
                    const jobs = jobsByPipeline[pipeline.pipeline];
                    return (
                      <li key={pipeline.pipeline} className="flex flex-col gap-2 py-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <StateRing state={PIPELINE_RING[pipeline.state]} label={PIPELINE_STATUS[pipeline.state]} />
                          <span className="font-mono">{pipelineText(pipeline)}</span>
                          <span>{PIPELINE_STATUS[pipeline.state]}</span>
                          <Button
                            size="sm"
                            variant="outline"
                            className="ml-auto"
                            onClick={() => void loadJobs(pipeline.pipeline)}
                          >
                            {jobs === undefined ? "Inspect jobs" : "Reload jobs"}
                          </Button>
                          {pipeline.state === "failed" ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => openDiscussFailedCheck(pipeline.pipeline)}
                            >
                              Discuss
                            </Button>
                          ) : null}
                        </div>

                        {jobs !== undefined ? (
                          <ul className="ml-5 divide-y rounded border bg-background px-2">
                            {jobs.map((job) => (
                              <li key={job.job} className="flex flex-wrap items-center gap-2 py-1.5 text-xs">
                                <StateRing state={PIPELINE_RING[job.state]} label={PIPELINE_STATUS[job.state]} />
                                <span className="font-medium">{job.name}</span>
                                <span className="text-muted-foreground">{job.stage}</span>
                                <span>{PIPELINE_STATUS[job.state]}</span>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="ml-auto"
                                  onClick={() => void loadJobTail(job.job)}
                                >
                                  Tail log
                                </Button>
                                {job.state === "failed" ? (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => openDiscussFailedCheck(pipeline.pipeline, job)}
                                  >
                                    Discuss job
                                  </Button>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}

              {jobLog !== null ? (
                <div className="flex flex-col gap-1 rounded-lg border bg-background p-3">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>
                      Job #{jobLog.job} log tail{jobLog.truncated ? " (truncated)" : ""}
                    </span>
                    <Button size="sm" variant="outline" onClick={() => setJobLog(null)}>
                      Close log
                    </Button>
                  </div>
                  <pre className="max-h-72 overflow-auto whitespace-pre-wrap font-mono text-xs">{jobLog.log}</pre>
                </div>
              ) : null}
            </PageSection>
          ) : null}

          {activeSection === "overview" || activeSection === "reviews" ? (
            <PageSection title="Comments and reviews">
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant={unresolvedOnly ? "default" : "outline"}
                  onClick={() => setUnresolvedOnly((prev) => !prev)}
                >
                  {unresolvedOnly ? "Showing unresolved threads" : "Show unresolved only"}
                </Button>
              </div>

              {comments.length === 0 ? (
                <p className="text-sm text-muted-foreground">No comments match this filter.</p>
              ) : (
                <ul className="divide-y rounded-lg border bg-card px-3">
                  {comments.map((comment) => (
                    <li key={comment.comment} className="flex flex-col gap-1 py-2.5 text-sm">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">{comment.author || "unknown"}</span>
                        <DataValue value={comment.discussion} />
                        {comment.resolvable ? (
                          <Badge variant={comment.resolved ? "outline" : "secondary"}>
                            {comment.resolved ? "Resolved" : "Unresolved"}
                          </Badge>
                        ) : null}
                        <div className="ml-auto flex items-center gap-1">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setReplyDiscussion(comment.discussion);
                              setReplyBody("");
                            }}
                          >
                            Reply
                          </Button>
                          {comment.resolvable ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={resolveCommentAction.pending}
                              onClick={async () => {
                                await resolveCommentAction.call({
                                  repo: parsedRepo,
                                  number: coords.number,
                                  discussion: comment.discussion,
                                  resolved: !(comment.resolved === true),
                                });
                                await load();
                              }}
                            >
                              {comment.resolved ? "Reopen" : "Resolve"}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      <p className="whitespace-pre-wrap text-sm">{comment.body ?? comment.chunk?.text ?? ""}</p>
                      {replyDiscussion === comment.discussion ? (
                        <div className="mt-1 flex flex-col gap-2">
                          <Textarea
                            value={replyBody}
                            placeholder="Write a reply…"
                            onChange={(e) => setReplyBody(e.target.value)}
                          />
                          <div className="flex items-center gap-2">
                            <Button
                              size="sm"
                              disabled={replyBody.trim() === "" || replyCommentAction.pending}
                              onClick={async () => {
                                await replyCommentAction.call({
                                  repo: parsedRepo,
                                  number: coords.number,
                                  discussion: comment.discussion,
                                  body: replyBody.trim(),
                                });
                                setReplyDiscussion(null);
                                setReplyBody("");
                                await load();
                              }}
                            >
                              Send reply
                            </Button>
                            <Button size="sm" variant="outline" onClick={() => setReplyDiscussion(null)}>
                              Cancel
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}

              <div className="flex flex-col gap-2">
                <Textarea
                  value={newCommentBody}
                  placeholder="Post a new comment on this pull request…"
                  onChange={(e) => setNewCommentBody(e.target.value)}
                />
                <div>
                  <Button
                    size="sm"
                    disabled={newCommentBody.trim() === "" || createCommentAction.pending}
                    onClick={async () => {
                      await createCommentAction.call({
                        repo: parsedRepo,
                        number: coords.number,
                        body: newCommentBody.trim(),
                      });
                      setNewCommentBody("");
                      await load();
                    }}
                  >
                    Post comment
                  </Button>
                </div>
              </div>
            </PageSection>
          ) : null}

          {activeSection === "overview" || activeSection === "merge" ? (
            <PageSection title="Merge controls">
              {pendingMerge !== null ? (
                <div className="flex flex-col gap-2 rounded-lg border bg-card p-3">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <StateRing state="waiting" label="Merge armed" />
                    <span className="font-medium">{MODE_LABEL[pendingMerge.mode]}</span>
                    <CopyValue value={pendingMerge.expectHead} label={pendingMerge.expectHead.slice(0, 12)} />
                  </div>
                  {(() => {
                    const input = cancelInput(pendingMerge);
                    if (input === undefined) return null;
                    return (
                      <div>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={cancelMergeAction.pending}
                          onClick={async () => {
                            await cancelMergeAction.call(input);
                            await load();
                          }}
                        >
                          Cancel pending merge
                        </Button>
                      </div>
                    );
                  })()}
                </div>
              ) : null}

              <div className="flex flex-col gap-3 rounded-lg border bg-card p-3">
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  Conditional head SHA guard (must match live head {pr.head.slice(0, 12)})
                  <input
                    className="h-8 rounded-md border bg-background px-2 font-mono text-xs text-foreground"
                    value={expectedHeadInput}
                    onChange={(e) => setExpectedHeadInput(e.target.value)}
                  />
                </label>
                {!headMatches ? (
                  <Alert>
                    Head SHA mismatch: expected {expectedHeadInput.slice(0, 12) || "(empty)"}, live head is{" "}
                    {pr.head.slice(0, 12)}. Refresh or update the head guard before merging.
                  </Alert>
                ) : null}

                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <label className="flex items-center gap-1.5">
                    Method
                    <select
                      className="h-8 rounded-md border bg-background px-2 text-xs text-foreground"
                      value={mergeMethod}
                      onChange={(e) => setMergeMethod(e.target.value as MergeMethod)}
                    >
                      <option value="squash">squash</option>
                      <option value="merge">merge</option>
                      <option value="rebase">rebase</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5">
                    When
                    <select
                      className="h-8 rounded-md border bg-background px-2 text-xs text-foreground"
                      value={mergeWhen}
                      onChange={(e) => setMergeWhen(e.target.value as MergeWhen)}
                    >
                      <option value="pipeline">on pipeline success</option>
                      <option value="train">merge train</option>
                      <option value="now">now</option>
                    </select>
                  </label>
                  <Button
                    size="sm"
                    disabled={pr.state !== "open" || !headMatches || mergeAction.pending}
                    onClick={async () => {
                      await mergeAction.call({
                        repo: parsedRepo,
                        number: coords.number,
                        expectHead: expectedHeadInput.trim().toLowerCase(),
                        method: mergeMethod,
                        when: mergeWhen,
                      });
                      await load();
                    }}
                  >
                    {mergeAction.pending ? "Merging…" : "Merge PR"}
                  </Button>
                </div>

                {mergeAction.error !== null ? (
                  <p role="alert" className="text-xs text-destructive">
                    Merge error: {mergeAction.error.message}
                  </p>
                ) : null}
                {mergeAction.data !== null ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    Merge outcome: {mergeAction.data.outcome}
                    {mergeAction.data.outcome === "refused" ? ` — ${mergeAction.data.why}` : ""}
                  </p>
                ) : null}
              </div>
            </PageSection>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export const forgePrScreen = defineScreen<ForgePrParams>({
  id: "forge.pr",
  title: "Pull Request",
  layouts: ["full", "pane", "card"],
  component: ForgePrView,
});
