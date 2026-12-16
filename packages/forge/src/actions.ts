/**
 * The actions of the forge module, as typed references with the targets their rules name.
 *
 * The module builds its real actions from the same references, so the schemas here are the ones
 * the host checks against. Every action that touches a repository takes it as `repo: { host, path }`,
 * which is what a target template fills: `forge.pr.merge@{repo.host}/{repo.path}/pr/*`.
 */

import { FieldChunkSchema, actionRef } from "@niwa-labs/niwa/core";
import { z } from "zod";

import { ChecksState, MergeMethod, MergeWhen, Pipeline, PipelineKind, PrRef, Repo, RunState, Sha } from "./record-types.ts";
import { RefName, RepoName, prTarget, refTarget, repoTarget } from "./targets.ts";

/** The name of a secret: letters, digits and underscores, as the host's secrets are named. */
export const SecretName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "a secret name is letters, digits and underscores");

/**
 * A reference to a secret. The value is the owner's: the host resolves it where the call runs, from
 * `<home>/secrets/<name>` (mode 0600) or the variable `NIWA_SECRET_<name>`, and it is never written down.
 */
export const SecretRef = z.strictObject({ secret: SecretName });
export type SecretRef = z.infer<typeof SecretRef>;

/** The reference to the secret called `name`. */
export function secret(name: string): SecretRef {
  return SecretRef.parse({ secret: name });
}

const Number_ = z.number().int().positive();
const CursorField = z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor");
const PageLimit = (defaultLimit: number, maxLimit: number, label: string) =>
  z.number().int().min(1).max(maxLimit).optional().describe(`Max ${label} per page (default ${String(defaultLimit)}, max ${String(maxLimit)})`);

/** A pull request as `forge.pr.read` answers it. */
export const PullRequest = z.strictObject({
  pr: PrRef,
  state: z.enum(["open", "merged", "closed", "locked"]),
  title: z.string(),
  branch: z.string().min(1),
  base: z.string().min(1),
  head: Sha,
  /** Live target tip and latest MR-specific head and merged-result pipelines when requested. */
  landing: z.strictObject({ targetSha: Sha, pipelines: z.array(Pipeline), conditionalMerge: z.boolean() }).optional(),
  draft: z.boolean(),
  author: z.string().optional(),
  /** The commit the merge made, for a merged pull request. */
  mergeSha: Sha.optional(),
  /** A merge the server will make by itself when the pipeline succeeds. */
  autoMerge: z.boolean(),
  webUrl: z.string().optional(),
});
export type PullRequest = z.infer<typeof PullRequest>;

// --- Repositories -------------------------------------------------------------------------------

export const forgeRepoWatch = actionRef("forge.repo.watch", {
  description: "Start polling a GitLab repository and recording its pushes, pull requests (MRs), pipelines, jobs, and checks.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
  }),
  output: Repo,
  target: (input) => repoTarget(input.repo),
});

export const forgeRepoUnwatch = actionRef("forge.repo.unwatch", {
  description: "Stop polling a watched GitLab repository while preserving its recorded journal history.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
  }),
  output: z.strictObject({ unwatched: z.boolean() }),
  target: (input) => repoTarget(input.repo),
});

export const forgeRepoList = actionRef("forge.repo.list", {
  description: "List watched GitLab repositories with resolved project ids (default limit 20).",
  input: z.strictObject({
    prefix: z.string().min(1).optional().describe('Filter by "<host>/<path>" prefix'),
    limit: PageLimit(20, 100, "repositories"),
    cursor: CursorField,
  }),
  output: z.strictObject({
    items: z.array(Repo),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const forgeRepoSync = actionRef("forge.repo.sync", {
  description: "Poll a watched GitLab repository immediately and record observed events, PRs, pipelines, jobs, and checks.",
  input: z.strictObject({
    repo: RepoName.describe("Watched GitLab repository ({ host, path })"),
  }),
  output: z.strictObject({ written: z.number().int().nonnegative() }),
  target: (input) => repoTarget(input.repo),
});

/** How the polls of one watched repository have gone since the host started. */
export const RepoStatus = z.strictObject({
  repo: Repo,
  /** When the last pass ended, in milliseconds since the epoch; absent before the first pass. */
  lastPassAt: z.number().int().nonnegative().optional(),
  /** When a pass last ended without an error: a pass that found nothing new counts. */
  lastOkAt: z.number().int().nonnegative().optional(),
  /** What the last pass failed with, while it did: a lost token, a spent limit, a server that is down. */
  lastError: z.string().optional(),
  /** True when the last pass could not read the event log back to the last event it had: older events were not seen. */
  eventsMissed: z.boolean().optional(),
});
export type RepoStatus = z.infer<typeof RepoStatus>;

export const forgeRepoStatus = actionRef("forge.repo.status", {
  description: "Read polling health, last sync timestamps, errors, and missed-event flags for watched GitLab repositories (default limit 20).",
  input: z.strictObject({
    repo: RepoName.optional().describe("Filter to one GitLab repository ({ host, path })"),
    limit: PageLimit(20, 100, "status rows"),
    cursor: CursorField,
  }),
  output: z.strictObject({
    items: z.array(RepoStatus),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

// --- Reads --------------------------------------------------------------------------------------

export const forgePrRead = actionRef("forge.pr.read", {
  description: "Read live GitLab pull request (MR) state, branches, head SHA, draft/auto-merge status, and optional landing pipelines.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.describe("Pull request (MR) IID number"),
    landing: z.boolean().optional().describe("Include targetSha, conditionalMerge, and landing pipelines"),
  }),
  output: PullRequest,
  target: (input) => repoTarget(input.repo),
});

/** A pull request as the module observed it: where it stands and the pipelines seen for it. */
export const PrState = z.enum(["open", "merged", "closed"]);
export type PrState = z.infer<typeof PrState>;

/** A pipeline of a pull request, in the state the module last saw it. */
export const PrPipeline = z.strictObject({
  pipeline: Number_,
  kind: PipelineKind,
  state: RunState,
  sourceSha: Sha,
  targetSha: Sha.optional(),
  mergeSha: Sha.optional(),
});
export type PrPipeline = z.infer<typeof PrPipeline>;

export const ObservedPr = z.strictObject({
  pr: PrRef,
  state: PrState,
  title: z.string(),
  branch: z.string().min(1),
  base: z.string().min(1),
  /** Present only when the pull request is a draft (`false` omitted). */
  draft: z.literal(true).optional(),
  author: z.string().optional(),
  /** The head last seen; absent while no observation of it was written. */
  head: Sha.optional(),
  /** What the pipelines of the head say, as of the last check the module made. */
  checks: ChecksState,
  /** The latest pipelines of the pull request, newest first; included when `includePipelines: true`. */
  pipelines: z.array(PrPipeline).optional(),
  /** Total observed pipelines for this pull request; included when `includePipelines: true`. */
  pipelinesTotal: z.number().int().nonnegative().optional(),
});
export type ObservedPr = z.infer<typeof ObservedPr>;

export const forgePrList = actionRef("forge.pr.list", {
  description:
    "List observed GitLab pull requests (MRs), newest changed first. Defaults to open PRs without pipelines (limit 10); pass state/allStates or includePipelines.",
  input: z
    .strictObject({
      repo: RepoName.optional().describe("Filter to one GitLab repository ({ host, path })"),
      state: PrState.optional().describe('Filter by state ("open" default, "merged", or "closed")'),
      allStates: z.boolean().optional().describe("Include open, merged, and closed PRs (conflicts with state)"),
      includePipelines: z.boolean().optional().describe("Attach recent head pipelines per PR (default false)"),
      limit: PageLimit(10, 100, "PRs"),
      cursor: CursorField,
    })
    .superRefine((value, ctx) => {
      if (value.state !== undefined && value.allStates === true) {
        ctx.addIssue({
          code: "custom",
          path: ["allStates"],
          message: "state and allStates: true cannot be combined",
        });
      }
    }),
  output: z.strictObject({
    items: z.array(ObservedPr),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const forgeChecksRead = actionRef("forge.checks.read", {
  description: "Read aggregate CI check status (none, pending, green, red) and latest head pipeline id for a GitLab pull request.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.describe("Pull request (MR) IID number"),
  }),
  output: z.strictObject({ pr: PrRef, head: Sha, state: ChecksState, pipeline: Number_.optional() }),
  target: (input) => repoTarget(input.repo),
});

/** One pipeline item returned by `forge.pipeline.read`, with `repo` hoisted to the response root. */
export const PipelineItem = Pipeline.omit({ repo: true });
export type PipelineItem = z.infer<typeof PipelineItem>;

export const forgePipelineRead = actionRef("forge.pipeline.read", {
  description: "Read GitLab CI pipelines by pipeline id or commit SHA and kind (default limit 10).",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    pipeline: Number_.optional().describe("Exact GitLab pipeline id"),
    sha: Sha.optional().describe("Commit SHA to list pipelines for"),
    kind: PipelineKind.optional().describe('Pipeline kind ("head", "merge-result", "train", "branch", "tag", "schedule")'),
    state: RunState.optional().describe("Filter pipelines by CI run state"),
    limit: PageLimit(10, 100, "pipelines"),
    cursor: CursorField,
  }),
  output: z.strictObject({
    repo: Repo,
    items: z.array(PipelineItem),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
  target: (input) => repoTarget(input.repo),
});

export const Job = z.strictObject({
  job: Number_,
  pipeline: Number_,
  name: z.string(),
  stage: z.string(),
  ref: z.string(),
  state: RunState,
  /** Present only when the job is a manual job (`false` omitted). */
  manual: z.literal(true).optional(),
});
export type Job = z.infer<typeof Job>;

export const forgeJobRead = actionRef("forge.job.read", {
  description: "Read GitLab CI jobs for a pipeline or one job by id (default limit 10; filter by stage or state).",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    pipeline: Number_.optional().describe("Pipeline id whose jobs to list"),
    job: Number_.optional().describe("Single GitLab job id"),
    stage: z.string().min(1).optional().describe("Filter jobs by CI stage name"),
    state: RunState.optional().describe('Filter jobs by run state (e.g. "failed", "running")'),
    limit: PageLimit(10, 100, "jobs"),
    cursor: CursorField,
  }),
  output: z.strictObject({
    items: z.array(Job),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
  target: (input) => repoTarget(input.repo),
});

export const forgeJobLog = actionRef("forge.job.log", {
  description: "Read the tail of a GitLab CI job log. Defaults to last 4 KiB with ANSI stripped; pass bytes, beforeBytes, lines, or query for more.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    job: Number_.describe("GitLab job id"),
    bytes: z.number().int().min(1).max(65_536).optional().describe("Max UTF-8 bytes to read (default 4096, max 65536)"),
    beforeBytes: z.number().int().nonnegative().optional().describe("Exclusive byte offset to page backward through earlier log"),
    lines: z.number().int().min(1).max(500).optional().describe("Max lines returned from selected byte range"),
    query: z.string().min(1).optional().describe("Literal substring filter on log lines"),
    stripAnsi: z.boolean().optional().describe("Strip ANSI escape sequences (default true)"),
  }),
  output: z.strictObject({
    job: Number_,
    log: z.string(),
    startByte: z.number().int().nonnegative(),
    endByte: z.number().int().nonnegative(),
    size: z.number().int().nonnegative(),
    truncated: z.literal(true).optional(),
    earlierCall: z.strictObject({ beforeBytes: z.number().int().nonnegative() }).optional(),
  }),
  target: (input) => repoTarget(input.repo),
});

export const Comment = z.strictObject({
  comment: Number_,
  discussion: z.string(),
  author: z.string(),
  body: z.string().optional(),
  truncated: z.literal(true).optional(),
  totalChars: z.number().int().nonnegative().optional(),
  chunk: FieldChunkSchema.optional(),
  resolvable: z.literal(true).optional(),
  resolved: z.literal(true).optional(),
  system: z.literal(true).optional(),
});
export type Comment = z.infer<typeof Comment>;

export const forgeCommentRead = actionRef("forge.comment.read", {
  description:
    "Read discussion comments on a GitLab pull request. Excludes system activity notes by default (limit 20); pass unresolvedOnly, includeSystem, or comment/detail.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.describe("Pull request (MR) IID number"),
    unresolvedOnly: z.boolean().optional().describe("Only unresolved resolvable threads (default false)"),
    includeSystem: z.boolean().optional().describe("Include GitLab system activity notes (default false)"),
    author: z.string().min(1).optional().describe("Filter comments by author username"),
    comment: z.union([Number_, z.string().regex(/^[1-9]\d*$/, "a positive comment id")]).optional().describe("Read one specific comment id in full"),
    detail: z.enum(["summary", "full"]).optional().describe("Include untruncated comment bodies"),
    offsetBytes: z.number().int().nonnegative().optional().describe("UTF-8 byte offset when chunking one comment"),
    maxBytes: z.number().int().min(1024).max(65_536).optional().describe("Max UTF-8 bytes per comment chunk (1024-65536)"),
    limit: PageLimit(20, 100, "comments"),
    cursor: CursorField,
  }),
  output: z.strictObject({
    items: z.array(Comment),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
  target: (input) => repoTarget(input.repo),
});

// --- Writes on a pull request -------------------------------------------------------------------

export const forgePrEnsure = actionRef("forge.pr.ensure", {
  description: "Open or update a GitLab pull request (MR) from branch into base, reopening a closed PR when number is specified.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.optional().describe("Existing PR number to update or reopen"),
    branch: RefName.describe("Source branch name"),
    base: RefName.describe("Target base branch name"),
    title: z.string().min(1).describe("Pull request title"),
    description: z.string().optional().describe("Pull request Markdown description"),
    draft: z.boolean().optional().describe("Mark pull request as draft"),
  }),
  output: z.strictObject({ pr: PrRef, created: z.boolean(), head: Sha }),
  target: (input) => prTarget(input.repo, input.number ?? "new"),
});

export const forgePrRetarget = actionRef("forge.pr.retarget", {
  description: "Change the target base branch of a GitLab pull request.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.describe("Pull request (MR) IID number"),
    base: RefName.describe("Target base branch name"),
  }),
  output: z.strictObject({ pr: PrRef, base: z.string() }),
  target: (input) => prTarget(input.repo, input.number),
});

export const forgePrClose = actionRef("forge.pr.close", {
  description: "Close a GitLab pull request without merging it.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.describe("Pull request (MR) IID number"),
  }),
  output: z.strictObject({ pr: PrRef, closed: z.boolean() }),
  target: (input) => prTarget(input.repo, input.number),
});

export const forgeCommentCreate = actionRef("forge.comment.create", {
  description: "Post a top-level discussion comment on a GitLab pull request.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.describe("Pull request (MR) IID number"),
    body: z.string().min(1).describe("Markdown comment body"),
  }),
  output: z.strictObject({ comment: Number_, discussion: z.string() }),
  target: (input) => prTarget(input.repo, input.number),
});

export const forgeCommentReply = actionRef("forge.comment.reply", {
  description: "Reply to an existing discussion thread on a GitLab pull request.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.describe("Pull request (MR) IID number"),
    discussion: z.string().min(1).describe("Discussion thread id from forge.comment.read"),
    body: z.string().min(1).describe("Markdown reply body"),
  }),
  output: z.strictObject({ comment: Number_, discussion: z.string() }),
  target: (input) => prTarget(input.repo, input.number),
});

export const forgeCommentResolve = actionRef("forge.comment.resolve", {
  description: "Resolve a discussion thread on a GitLab pull request, or reopen it with resolved=false.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.describe("Pull request (MR) IID number"),
    discussion: z.string().min(1).describe("Discussion thread id from forge.comment.read"),
    resolved: z.boolean().optional().describe("Set true to resolve (default) or false to unresolve"),
  }),
  output: z.strictObject({ discussion: z.string(), resolved: z.boolean() }),
  target: (input) => prTarget(input.repo, input.number),
});

/** How a merge went: merged now, taken by a merge train, armed to merge when the pipeline succeeds, or refused. */
export const MergeOutcome = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("merged"), sha: Sha, externalId: z.string() }),
  z.strictObject({ outcome: z.literal("queued"), externalId: z.string(), cancel: z.string() }),
  z.strictObject({ outcome: z.literal("armed"), externalId: z.string(), cancel: z.string() }),
  z.strictObject({ outcome: z.literal("refused"), why: z.string() }),
]);
export type MergeOutcome = z.infer<typeof MergeOutcome>;

export const forgePrMerge = actionRef("forge.pr.merge", {
  description: "Merge a GitLab pull request immediately, on pipeline success, or via merge train if head matches expectHead (irreversible).",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.describe("Pull request (MR) IID number"),
    expectHead: Sha.describe("Required current head commit SHA guard"),
    /** Refuse unless the server can atomically compare the target SHA too. */
    expectTarget: Sha.optional().describe("Optional required target branch SHA guard"),
    method: MergeMethod.describe('Merge strategy ("merge", "squash", or "rebase")'),
    when: MergeWhen.optional().describe('Timing ("now", "pipeline", or "train")'),
  }),
  output: MergeOutcome,
  target: (input) => prTarget(input.repo, input.number),
});

export const forgePrMergeCancel = actionRef("forge.pr.merge.cancel", {
  description: "Cancel a pending auto-merge or merge-train entry on a GitLab pull request.",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    number: Number_.describe("Pull request (MR) IID number"),
  }),
  output: z.strictObject({ cancelled: z.boolean() }),
  target: (input) => prTarget(input.repo, input.number),
});

/** A merge the server took and has not made or dropped yet, as niwa recorded it. */
export const PendingMerge = z.strictObject({
  pr: PrRef,
  mode: z.enum(["auto-merge", "train"]),
  externalId: z.string(),
  expectHead: Sha,
  /** The action that calls it off, and its input. */
  cancel: z.strictObject({ action: z.string(), input: z.strictObject({ repo: RepoName, number: Number_ }) }),
});
export type PendingMerge = z.infer<typeof PendingMerge>;

export const forgePrMergePending = actionRef("forge.pr.merge.pending", {
  description: "List GitLab pull requests armed for auto-merge or queued in a merge train (default limit 20).",
  input: z.strictObject({
    repo: RepoName.optional().describe("Filter to one GitLab repository ({ host, path })"),
    limit: PageLimit(20, 100, "pending merges"),
    cursor: CursorField,
  }),
  output: z.strictObject({
    items: z.array(PendingMerge),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

// --- Pipelines and jobs -------------------------------------------------------------------------

/** A variable of a pipeline: text, or a secret the host resolves when the call runs. */
export const PipelineVariable = z.union([z.string(), SecretRef]);

export const forgePipelineTrigger = actionRef("forge.pipeline.trigger", {
  description: "Trigger a GitLab CI pipeline on a branch or tag with optional secret-aware variables (irreversible).",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    ref: RefName.describe("Branch or tag name to run pipeline on"),
    variables: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), PipelineVariable)
      .optional()
      .describe('CI variables map (strings or secret("name") refs)'),
  }),
  output: z.strictObject({ pipeline: Number_, ref: z.string(), sha: Sha, state: RunState }),
  target: (input) => refTarget(input.repo, input.ref),
});

export const forgePipelineRetry = actionRef("forge.pipeline.retry", {
  description: "Retry failed jobs in a GitLab CI pipeline on the specified ref (irreversible).",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    ref: RefName.describe("Branch or tag the pipeline ran on"),
    pipeline: Number_.describe("GitLab pipeline id"),
  }),
  output: z.strictObject({ pipeline: Number_, state: RunState }),
  target: (input) => refTarget(input.repo, input.ref),
});

export const forgePipelineCancel = actionRef("forge.pipeline.cancel", {
  description: "Cancel running jobs in a GitLab CI pipeline on the specified ref (irreversible).",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    ref: RefName.describe("Branch or tag the pipeline ran on"),
    pipeline: Number_.describe("GitLab pipeline id"),
  }),
  output: z.strictObject({ pipeline: Number_, state: RunState }),
  target: (input) => refTarget(input.repo, input.ref),
});

export const forgeJobRetry = actionRef("forge.job.retry", {
  description: "Retry a GitLab CI job on the specified ref (irreversible).",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    ref: RefName.describe("Branch or tag the job ran on"),
    job: Number_.describe("GitLab job id"),
  }),
  output: z.strictObject({ job: Number_, state: RunState }),
  target: (input) => refTarget(input.repo, input.ref),
});

export const forgeJobCancel = actionRef("forge.job.cancel", {
  description: "Cancel a running GitLab CI job on the specified ref (irreversible).",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    ref: RefName.describe("Branch or tag the job ran on"),
    job: Number_.describe("GitLab job id"),
  }),
  output: z.strictObject({ job: Number_, state: RunState }),
  target: (input) => refTarget(input.repo, input.ref),
});

export const forgeJobRun = actionRef("forge.job.run", {
  description: "Start a manual GitLab CI job on the specified ref (irreversible).",
  input: z.strictObject({
    repo: RepoName.describe("GitLab repository ({ host, path })"),
    ref: RefName.describe("Branch or tag the manual job belongs to"),
    job: Number_.describe("GitLab manual job id"),
  }),
  output: z.strictObject({ job: Number_, state: RunState }),
  target: (input) => refTarget(input.repo, input.ref),
});

// --- The push reaction ---------------------------------------------------------------------------

export const forgePushConfig = actionRef("forge.push.config", {
  internal: true,
  description: "Read configured local checkout paths per watched GitLab repository for push reactions (default limit 20).",
  input: z.strictObject({
    repo: z.string().min(1).optional().describe('Filter to one GitLab repository ("<host>/<path>")'),
    limit: PageLimit(20, 100, "entries"),
    cursor: CursorField,
  }),
  output: z.strictObject({
    checkouts: z.record(z.string(), z.array(z.string())),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});
