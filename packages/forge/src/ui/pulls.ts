/** Pure UI helpers for the forge screens: PR formatting, grouping, filters, and failed-check discuss drafts. */

import type { DiscussDraftInput } from "@niwa-labs/niwa/surface/contract";
import { target } from "@niwa-labs/niwa/surface/contract";
import type { WorkState } from "@niwa-labs/niwa/ui-kit";

import { forgePrMergeCancel } from "../actions.ts";
import type { Job, ObservedPr, PendingMerge, PrPipeline } from "../actions.ts";
import type { ChecksState, PipelineKind, PrRef, Repo, RunState } from "../record-types.ts";
import type { RepoName } from "../targets.ts";

/** A pull request as the server names it: `acme/billing!7`. */
export function prLabel(pr: PrRef): string {
  return `${pr.repo.path}!${String(pr.number)}`;
}

/** One text for one pull request: projects are told apart by their id, which a rename keeps. */
export function prKey(pr: PrRef): string {
  return `${pr.repo.host}/${String(pr.repo.projectId)}!${String(pr.number)}`;
}

export function repoLabel(repo: Pick<Repo, "host" | "path">): string {
  return `${repo.host}/${repo.path}`;
}

/** Split `<host>/<path>` into `{ host, path }`, or null when invalid. */
export function parseRepoString(raw: string): RepoName | null {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return null;
  return { host: trimmed.slice(0, slash), path: trimmed.slice(slash + 1) };
}

export const CHECKS_RING: Readonly<Record<ChecksState, WorkState>> = {
  none: "pending",
  pending: "running",
  green: "done",
  red: "failed",
};

export const CHECKS_LABEL: Readonly<Record<ChecksState, string>> = {
  none: "No checks",
  pending: "Checks running",
  green: "Checks green",
  red: "Checks failed",
};

export const PIPELINE_RING: Readonly<Record<RunState, WorkState>> = {
  created: "pending",
  waiting_for_resource: "waiting",
  preparing: "running",
  pending: "pending",
  running: "running",
  success: "done",
  failed: "failed",
  canceled: "stopped",
  skipped: "skipped",
  manual: "waiting",
  scheduled: "pending",
};

export const PR_STATUS: Readonly<Record<ObservedPr["state"], string>> = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
};

export const PIPELINE_STATUS: Readonly<Record<RunState, string>> = {
  created: "Created",
  waiting_for_resource: "Waiting",
  preparing: "Preparing",
  pending: "Pending",
  running: "Running",
  success: "Success",
  failed: "Failed",
  canceled: "Canceled",
  skipped: "Skipped",
  manual: "Manual",
  scheduled: "Scheduled",
};

const KIND_LABEL: Readonly<Record<PipelineKind, string>> = {
  head: "head",
  "merge-result": "merge-result",
  train: "merge-train",
  branch: "branch",
  tag: "tag",
  schedule: "schedule",
};

const short = (sha: string): string => sha.slice(0, 8);

/** A pipeline in a line: its number, what it ran on, and for a merge result the pair of commits it was made of. */
export function pipelineText(pipeline: PrPipeline): string {
  const what = KIND_LABEL[pipeline.kind];
  const pair =
    pipeline.targetSha === undefined
      ? short(pipeline.sourceSha)
      : `${short(pipeline.sourceSha)} → ${short(pipeline.targetSha)}`;
  return `#${String(pipeline.pipeline)} ${what} ${pair}`;
}

/** The merges the server holds, by the pull request they are for. */
export function armedBy(pending: readonly PendingMerge[]): Map<string, PendingMerge> {
  return new Map(pending.map((one) => [prKey(one.pr), one]));
}

export const MODE_LABEL: Readonly<Record<PendingMerge["mode"], string>> = {
  "auto-merge": "Auto-merge on pipeline success",
  train: "Queued in merge train",
};

/**
 * What cancelling a merge sends: the input the host gave with it, as it is, and only when the action it names is the one
 * the screen knows how to call.
 */
export function cancelInput(pending: PendingMerge): { repo: RepoName; number: number } | undefined {
  return pending.cancel.action === forgePrMergeCancel.name ? pending.cancel.input : undefined;
}

/** Pull request state filter shown on the forge list screen. */
export type PrFilter = "open" | "all" | "merged" | "closed";

export const PR_FILTER_LABELS: Readonly<Record<PrFilter, string>> = {
  open: "Open",
  all: "All",
  merged: "Merged",
  closed: "Closed",
};

/** Build the paginated `forge.pr.list` input for a filter with pipelines enabled. */
export function prListInput(
  filter: PrFilter,
  limit = 20,
  cursor?: string,
  repo?: RepoName,
): {
  repo?: RepoName;
  state?: ObservedPr["state"];
  allStates?: boolean;
  includePipelines: true;
  limit: number;
  cursor?: string;
} {
  return {
    ...(repo === undefined ? {} : { repo }),
    ...(filter === "all" ? { allStates: true } : { state: filter }),
    includePipelines: true,
    limit,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

/** Whether an observed pull request is marked as draft (`false` when omitted). */
export function isDraft(pr: Pick<ObservedPr, "draft">): boolean {
  return pr.draft ?? false;
}

/** Observed pipelines attached to a pull request (empty when omitted). */
export function pipelinesOfPr(pr: Pick<ObservedPr, "pipelines">): readonly PrPipeline[] {
  return pr.pipelines ?? [];
}

/** Walk every cursor page of a paginated action until `nextCursor` is absent. */
export async function fetchAllPages<T>(
  loadPage: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string }>,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (;;) {
    const page = await loadPage(cursor);
    items.push(...page.items);
    if (page.nextCursor === undefined || seen.has(page.nextCursor)) return items;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

/** The pull requests by repository, in the order they came, and each repository where its first pull request stands. */
export function byRepo(prs: readonly ObservedPr[]): Array<{ repo: Repo; prs: ObservedPr[] }> {
  const groups = new Map<string, { repo: Repo; prs: ObservedPr[] }>();
  for (const one of prs) {
    const key = `${one.pr.repo.host}/${String(one.pr.repo.projectId)}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { repo: one.pr.repo, prs: [one] });
    else group.prs.push(one);
  }
  return [...groups.values()];
}

/** Build a pre-populated `DiscussDraftInput` for investigating a failed CI check or job on a PR. */
export function failedCheckDiscussDraft(opts: {
  readonly repo: string;
  readonly number: number;
  readonly head?: string;
  readonly pipeline?: number;
  readonly job?: Pick<Job, "job" | "name" | "stage" | "state">;
}): DiscussDraftInput {
  const lines = [
    `Investigate failed CI checks on ${opts.repo}!${String(opts.number)}.`,
    ...(opts.head === undefined ? [] : [`Head SHA: ${opts.head}`]),
    ...(opts.pipeline === undefined ? [] : [`Pipeline: #${String(opts.pipeline)}`]),
    ...(opts.job === undefined
      ? []
      : [`Failed job: ${opts.job.name} (stage: ${opts.job.stage}, job #${String(opts.job.job)}, state: ${opts.job.state})`]),
    "Inspect the job log and propose a targeted fix.",
  ];
  return {
    target: target.pr(opts.repo, opts.number, { section: "checks" }),
    refs: [{ kind: "pr", repo: opts.repo, number: opts.number }],
    text: lines.join("\n"),
  };
}
