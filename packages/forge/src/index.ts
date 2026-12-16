/**
 * The forge module: a GitLab server in the words of pull requests, pipelines, jobs, checks and
 * comments.
 *
 * - Reads (`forge.pr.read`, `forge.checks.read`, `forge.pipeline.read`, `forge.job.read`, `forge.job.log`,
 *   `forge.comment.read`) target the repository, `<host>/<path>`.
 * - Writes on a pull request (`forge.pr.ensure`, `.retarget`, `.close`, `forge.comment.*`) target it,
 *   `<host>/<path>/pr/<n>`, and land in the external world.
 * - `forge.pr.merge` is irreversible and is not repeated after a cut: its check reads the pull request
 *   back. A merge the server takes for later is shown by `forge.pr.merge.pending` with the action that
 *   calls it off, because a hold of niwa cannot stop it.
 * - Pipelines and jobs (`forge.pipeline.trigger`, `.retry`, `.cancel`, `forge.job.retry`, `.cancel`,
 *   `.run`) target the ref they run on, `<host>/<path>/ref/<ref>`. The module does not know what a
 *   pipeline does, and one on a protected branch or a tag may publish, so they are irreversible: a
 *   grant names each of them, and a hold refuses them.
 *
 * The token of a server is a secret reference resolved by the host where the call runs; it reaches a
 * request header and nothing else. `fetch` may be given, so a test speaks to a fake server.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { z } from "zod";

import {
  SUMMARY_DEFAULT_MAX_BYTES,
  ValidationError,
  action,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  packPageWithinBytes,
  previewText,
  sliceFieldUtf8,
} from "@niwa-labs/niwa/core";
import { BUILTIN_WORKFLOW, SCRIPT_PACKAGE, plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";

import {
  forgeChecksRead,
  forgeCommentCreate,
  forgeCommentRead,
  forgeCommentReply,
  forgeCommentResolve,
  forgeJobCancel,
  forgeJobLog,
  forgeJobRead,
  forgeJobRetry,
  forgeJobRun,
  forgePipelineCancel,
  forgePipelineRead,
  forgePipelineRetry,
  forgePipelineTrigger,
  forgePrClose,
  forgePrEnsure,
  forgePrMerge,
  forgePrMergeCancel,
  forgePrList,
  forgePrMergePending,
  forgePrRead,
  forgePrRetarget,
  forgePushConfig,
  forgeRepoList,
  forgeRepoStatus,
  forgeRepoSync,
  forgeRepoUnwatch,
  forgeRepoWatch,
} from "./actions.ts";
import type { Comment, Job, PipelineItem, RepoStatus } from "./actions.ts";
import {
  FORGE_MIGRATIONS,
  forgeReposTable,
  queryObservedPrs,
} from "./db.ts";
import { ForgeError } from "./gitlab.ts";
import type { FetchLike, GitLab } from "./gitlab.ts";
import { cancelMerge, checkCancel, checkMerge, merge, pendingMerges, pendingMergesPage, settleMerges, unresolvedClaims } from "./merge.ts";
import type { CheckPlace } from "./merge.ts";
import { checksOf, kindOf, lookupsOf, pipelineOf, pullRequestOf, runStateOf } from "./normalize.ts";
import { DEFAULT_INTERVALS, Poller, Seen, sync } from "./observe.ts";
import type { PollIntervals } from "./observe.ts";
import { PIPELINES_SHOWN } from "./prs.ts";
import type { GitLabJob, GitLabMr, GitLabPipeline } from "./normalize.ts";
import { FORGE_TYPES, MergeStarted, Pushed, RepoUnwatched, RepoWatched } from "./record-types.ts";
import type { Pipeline, Repo } from "./record-types.ts";
import { resolveSecret } from "./secrets.ts";
import { Servers, projectPath, repoKey, watchedReposDb, watchingDb } from "./servers.ts";
import type { ForgeServer } from "./servers.ts";
import { ForgePollNotifier, createForgeSurface } from "./surface.ts";

export * from "./records.ts";
export { ForgeError } from "./gitlab.ts";
export type { FetchLike, ForgeErrorCode, GitLabPage } from "./gitlab.ts";
export { GitHub, apiRoot } from "./github.ts";
export type { GitHubOptions, GitHubPage } from "./github.ts";
export { githubReleaseReader } from "./github-release.ts";
export type {
  CheckResult,
  CiEvidence,
  GitHubReleaseReader,
  GitHubReleaseState,
  ReleaseRepository,
  RequiredCi,
  WorkflowEvidence,
} from "./github-release.ts";
export { checksStateOf as githubChecksStateOf, pullRequestOf as githubPullRequestOf, runStateOf as githubRunStateOf } from "./github-normalize.ts";
export type { GitHubPull } from "./github-normalize.ts";
export type { ForgeServer, ForgeServerKind } from "./servers.ts";
export { Servers } from "./servers.ts";
export { DEFAULT_INTERVALS, Poller, pollInterval } from "./observe.ts";
export type { PollIntervals } from "./observe.ts";

/** What the forge module is given. */
export interface ForgeOptions {
  /**
   * The servers it speaks to: GitLab servers, and GitHub servers — of `kind: "github"` — whose
   * repositories it looks up and whose releases a release workflow reads through
   * `githubReleaseReader`.
   */
  readonly servers: readonly ForgeServer[];
  /** How it reaches a server. Default: the global `fetch`. */
  readonly fetch?: FetchLike;
  /** Where `NIWA_SECRET_<name>` is read. Default: the environment of the host's process. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * How the watched repositories are polled: `false` polls them only when `forge.repo.sync` asks.
   * Default: every 20 seconds while a run reads one, every 2 minutes after a change, every 5 after an
   * hour of quiet.
   */
  readonly poll?: Partial<PollIntervals> | false;
  /**
   * The built-in workflow that tells, on a push to a branch, which git worktrees were made from it
   * and are now behind. A worktree belongs to the repository when the remote its base pushes to is that
   * repository; `checkouts` may add local checkouts of a repository, `<host>/<path>` to absolute paths,
   * for clones whose remote is not verified. Off by default: it needs the workflow and git modules on the host.
   */
  readonly pushReaction?: { readonly checkouts?: Readonly<Record<string, readonly string[]>> };
}

/** Concise domain summary advertised by the forge plugin. */
const FORGE_SUMMARY = "GitLab and GitHub PRs, checks, pipelines, jobs, and logs";

/** The script of the push reaction, as it ships with the module. */
const PUSH_REACTION_SCRIPT = fileURLToPath(new URL("./workflows/push-reaction.ts", import.meta.url));

/** Default raw bytes read from the tail of a job log (`4 KiB`). */
const DEFAULT_LOG_BYTES = 4096;

/** Per-call upstream page scan budget before emitting an upstream continuation cursor. */
const UPSTREAM_SCAN_PAGES = 10;

/** ANSI escape sequences (CSI, OSC, and 2-byte ESC controls) stripped from job logs by default. */
const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

function stripAnsiEscapes(text: string): string {
  return text.replace(ANSI_ESCAPE, "");
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPipelineItem({ repo: _repo, ...item }: Pipeline): PipelineItem {
  return item;
}

const StringCursorKey = z.string().min(1);

const PipelineProjectCursorKey = z.strictObject({
  mode: z.literal("project"),
  upstreamPage: z.string().min(1),
  lastId: z.number().int().positive().optional(),
});

const PipelineShaCursorKey = z.strictObject({
  mode: z.literal("sha"),
  lastId: z.number().int().positive(),
});

const JobCursorKey = z.strictObject({
  upstreamPage: z.string().min(1),
  lastJobId: z.number().int().positive().optional(),
  indexInPage: z.number().int().nonnegative().optional(),
});

const CommentCursorKey = z.strictObject({
  upstreamPage: z.string().min(1),
  discussionId: z.string().optional(),
  noteIndex: z.number().int().nonnegative().optional(),
});

/** A discussion of a merge request, as much of it as the module reads. */
interface GitLabDiscussion {
  id: string;
  notes: Array<{ id: number; body: string; author?: { username?: string }; resolvable?: boolean; resolved?: boolean; system?: boolean }>;
}

/** A path with its links resolved, as the git module records a repository; the path itself when it does not exist. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The forge module. */
export function forge(options: ForgeOptions): Plugin {
  const fetchOf: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const env = options.env ?? process.env;

  const checkouts = Object.fromEntries(
    Object.entries(options.pushReaction?.checkouts ?? {}).map(([repo, paths]) => [repo, paths.map((path) => real(path))]),
  );

  return plugin("forge", (api) => {
    api.db.migrate(FORGE_MIGRATIONS);
    api.declare(...FORGE_TYPES);
    // A delivery script imports the flow helpers and builders by the name of this package: a stored copy finds it here.
    api.offer(SCRIPT_PACKAGE, { name: "@niwa-labs/niwa-forge", root: fileURLToPath(new URL("..", import.meta.url)) });
    if (options.pushReaction !== undefined) {
      api.offer(BUILTIN_WORKFLOW, {
        name: "push-reaction",
        file: PUSH_REACTION_SCRIPT,
        description: "Tell which worktrees a push to their base left behind",
        triggers: [Pushed],
      });
      api.action(
        action(forgePushConfig, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run(input) {
            const limit = input.limit ?? 20;
            const filterHash = hashCursorFilter({ repo: input.repo ?? null });
            const after =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, { action: forgePushConfig.name, filterHash, keySchema: StringCursorKey }).key;
            const entries = Object.entries(checkouts)
              .filter(([key]) => (input.repo === undefined || key === input.repo) && (after === undefined || key > after))
              .sort((a, b) => compareStrings(a[0], b[0]));
            const hasMore = entries.length > limit;
            const page = hasMore ? entries.slice(0, limit) : entries;
            if (!hasMore || page.length === 0) return { checkouts: Object.fromEntries(page) };
            const nextCursor = encodeCursor({ a: forgePushConfig.name, f: filterHash, k: page.at(-1)![0] });
            return { checkouts: Object.fromEntries(page), nextCursor, hasMore: true as const };
          },
        }),
      );
    }
    const servers = new Servers(options.servers, { home: () => api.home(), now: () => Date.now(), fetch: fetchOf, env });
    const gitlab = (host: string): GitLab => servers.client(host);
    const intervals: PollIntervals = options.poll === false ? DEFAULT_INTERVALS : { ...DEFAULT_INTERVALS, ...options.poll };
    const poller = new Poller(intervals);
    const mergeCheck: CheckPlace = { db: api.db, gitlab };
    const active = new Set<string>();
    const during = async <T>(operation: string, work: () => Promise<T>): Promise<T> => {
      active.add(operation);
      try { return await work(); }
      finally { active.delete(operation); }
    };
    const reconcile = async (repo: Repo) => {
      for (const claim of unresolvedClaims(api.db)) {
        if (active.has(claim.operation) || claim.pr.repo.host !== repo.host || claim.pr.repo.projectId !== repo.projectId) continue;
        const check = claim.cancel ? checkCancel : checkMerge;
        await check(mergeCheck, claim.operation);
      }
    };
    /** The repository of a name; a caller that reads it is waited on, so it is polled more often. */
    const repoOf = (name: { host: string; path: string }) => {
      poller.touch(repoKey(name), Date.now());
      return servers.repo(name, api.db);
    };
    /** What each repository's records hold, kept from pass to pass and hydrated from Drizzle on restart. */
    const projections = new Map<string, Seen>();
    /** How the polls of each repository have gone since the host started, by `<host>/<path>`. */
    const statuses = new Map<string, Omit<RepoStatus, "repo">>();
    const pollNotifier = new ForgePollNotifier();
    const surface = createForgeSurface({ db: api.db, statuses, pollNotifier });
    for (const src of surface.sources) api.offer(SURFACE_SOURCE, src);
    for (const slice of surface.slices) api.offer(GLANCE_SLICE, slice);
    api.offer(UI_MODULE, surface.uiModule);
    /** One pass over a watched repository at a time, so a version is never claimed twice. */
    const passes = new Map<string, Promise<number>>();
    const pass = (key: string): Promise<number> => {
      const watched = watchingDb(api.db).get(key);
      if (watched === undefined || !api.db.open) return Promise.reject(new ForgeError("not-watched", `${key} is not watched`));
      const before = passes.get(key) ?? Promise.resolve(0);
      let missed = false;
      const next = before
        .catch(() => 0)
        .then(async () => {
          await reconcile(watched.repo);
          if (!api.db.open) throw new ForgeError("not-watched", "the host is not serving");
          // A path that names another project than before (a rename, a new project under the old path) starts afresh.
          const known = projections.get(key);
          const seen = known?.repo.projectId === watched.repo.projectId ? known : Seen.fromDb(api.db, watched.repo);
          projections.set(key, seen);
          return sync(
            { gitlab: gitlab(watched.repo.host), db: api.db, seen, gap: () => (missed = true) },
            watched.repo,
            watched.since,
          );
        })
        .then(
          (written) => {
            const at = Date.now();
            statuses.set(key, { lastPassAt: at, lastOkAt: at, ...(missed ? { eventsMissed: true } : {}) });
            pollNotifier.notify(key);
            return written;
          },
          (error: unknown) => {
            statuses.set(key, { ...statuses.get(key), lastPassAt: Date.now(), lastError: error instanceof Error ? error.message : String(error) });
            pollNotifier.notify(key);
            throw error;
          },
        );
      passes.set(key, next);
      return next.finally(() => {
        if (passes.get(key) === next) passes.delete(key);
      });
    };

    /** Settle the pending merges of a repository that is not watched: the server is asked, nothing else is read. */
    const settle = async (key: string, repo: Repo | undefined): Promise<number> => {
      if (repo === undefined || !api.db.open) return 0;
      await reconcile(repo);
      const written = await settleMerges({ gitlab: gitlab(repo.host), db: api.db }, repo);
      const at = Date.now();
      statuses.set(key, { lastPassAt: at, lastOkAt: at });
      pollNotifier.notify(key);
      return written;
    };

    if (options.poll !== false) {
      api.service((ctx) => {
        let stopped = false;
        let cancel = () => {};
        const tick = async (): Promise<void> => {
          const now = Date.now();
          const watchedNow = watchingDb(api.db);
          // A merge armed in a repository nobody watches is still settled against the server.
          const unwatched = new Map<string, Repo>();
          for (const one of [...pendingMerges(api.db), ...unresolvedClaims(api.db)]) {
            const key = repoKey(one.pr.repo);
            if (!watchedNow.has(key)) unwatched.set(key, one.pr.repo);
          }
          const hostOf = (key: string) => key.slice(0, key.indexOf("/"));
          const due = poller.due([...watchedNow.keys(), ...unwatched.keys()], now, (one) => (servers.hosts().includes(hostOf(one)) ? gitlab(hostOf(one)).waitMs() : 1));
          for (const key of due) {
            if (stopped) return;
            const written = await (watchedNow.has(key) ? pass(key) : settle(key, unwatched.get(key))).catch(() => 0);
            poller.passed(key, Date.now(), written);
          }
        };
        const step = intervals.awaited;
        const again = () => {
          if (stopped) return;
          cancel = ctx.schedule(ctx.now() + step, () => tick().finally(again));
        };
        again();
        return () => {
          stopped = true;
          cancel();
        };
      });
    }
    const pipelinesOf = async (repo: Repo, raw: readonly GitLabPipeline[]): Promise<Pipeline[]> => {
      const lookups = lookupsOf(gitlab(repo.host), repo);
      const made = await Promise.all(raw.map((one) => pipelineOf(repo, one, lookups)));
      return made.filter((one): one is Pipeline => one !== undefined);
    };

    // --- Repositories ---------------------------------------------------------------------------

    api.action(
      action(forgeRepoWatch, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        idempotent: true,
        async run(input, ctx) {
          const key = repoKey(input.repo);
          const known = watchedReposDb(api.db).get(key);
          if (known !== undefined) return known;
          const repo = await servers.lookup(input.repo);
          const latest = await gitlab(repo.host).get<Array<{ id: number }>>(projectPath(repo, "/events"), { sort: "desc", per_page: 1 });
          const since = latest[0]?.id ?? 0;
          return ctx.db.transaction((tx) => {
            const again = tx.select().from(forgeReposTable).where(eq(forgeReposTable.repoKey, key)).get();
            if (again !== undefined) {
              return { host: again.host, path: again.path, projectId: again.projectId };
            }
            tx.emit(RepoWatched, { repo, since });
            tx.insert(forgeReposTable)
              .values({ repoKey: key, host: repo.host, path: repo.path, projectId: repo.projectId, since })
              .run();
            return repo;
          });
        },
      }),
    );

    api.action(
      action(forgeRepoUnwatch, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        idempotent: true,
        run(input, ctx) {
          const key = repoKey(input.repo);
          return ctx.db.transaction((tx) => {
            const known = tx.select().from(forgeReposTable).where(eq(forgeReposTable.repoKey, key)).get();
            if (known === undefined) return { unwatched: false };
            tx.emit(RepoUnwatched, { repo: { host: known.host, path: known.path, projectId: known.projectId } });
            tx.delete(forgeReposTable).where(eq(forgeReposTable.repoKey, key)).run();
            return { unwatched: true };
          });
        },
      }),
    );

    api.action(
      action(forgeRepoList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run(input) {
          const limit = input.limit ?? 20;
          const filterHash = hashCursorFilter({ prefix: input.prefix ?? null });
          const after =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, { action: forgeRepoList.name, filterHash, keySchema: StringCursorKey }).key;
          const entries = [...watchedReposDb(api.db)]
            .filter(([key]) => (input.prefix === undefined || key.startsWith(input.prefix)) && (after === undefined || key > after))
            .sort((a, b) => compareStrings(a[0], b[0]));
          const hasMore = entries.length > limit;
          const page = hasMore ? entries.slice(0, limit) : entries;
          const items = page.map(([, repo]) => repo);
          if (!hasMore || page.length === 0) return { items };
          const nextCursor = encodeCursor({ a: forgeRepoList.name, f: filterHash, k: page.at(-1)![0] });
          return { items, nextCursor, hasMore: true as const };
        },
      }),
    );

    api.action(
      action(forgeRepoSync, {
        // A pass writes each fact under an id of its own: a pass made again writes nothing twice.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        async run(input) {
          const key = repoKey(input.repo);
          const written = await pass(key);
          poller.passed(key, Date.now(), written);
          return { written };
        },
      }),
    );

    api.action(
      action(forgeRepoStatus, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run(input) {
          const limit = input.limit ?? 20;
          const filterHash = hashCursorFilter({ repo: input.repo === undefined ? null : repoKey(input.repo) });
          const after =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, { action: forgeRepoStatus.name, filterHash, keySchema: StringCursorKey }).key;
          const entries = [...watchingDb(api.db)]
            .filter(([key]) => (input.repo === undefined || key === repoKey(input.repo)) && (after === undefined || key > after))
            .sort((a, b) => compareStrings(a[0], b[0]));
          const hasMore = entries.length > limit;
          const page = hasMore ? entries.slice(0, limit) : entries;
          const items = page.map(([key, one]) => ({ repo: one.repo, ...statuses.get(key) }));
          if (!hasMore || page.length === 0) return { items };
          const nextCursor = encodeCursor({ a: forgeRepoStatus.name, f: filterHash, k: page.at(-1)![0] });
          return { items, nextCursor, hasMore: true as const };
        },
      }),
    );

    // --- Reads ----------------------------------------------------------------------------------

    api.action(
      action(forgePrRead, {
        recovery: "repeat",
        effect: "read",
        world: "external",
        async run(input) {
          const repo = await repoOf(input.repo);
          const client = gitlab(repo.host);
          const path = `/merge_requests/${String(input.number)}`;
          const mr = await client.get<GitLabMr>(projectPath(repo, path));
          const pr = pullRequestOf(repo, mr);
          if (!input.landing || pr.state !== "open") return pr;
          const raw = await client.list<GitLabPipeline>(projectPath(repo, `${path}/pipelines`));
          const ref = `refs/merge-requests/${input.number}`;
          const latest = new Map<string, GitLabPipeline>();
          for (const pipeline of raw) {
            if (pipeline.ref !== `${ref}/head` && pipeline.ref !== `${ref}/merge`) continue;
            if ((latest.get(pipeline.ref)?.id ?? 0) < pipeline.id) latest.set(pipeline.ref, pipeline);
          }
          const pipelines = (await pipelinesOf(repo, [...latest.values()])).filter(one => one.sourceSha === pr.head);
          const target = await client.get<{ commit: { id: string } }>(projectPath(repo, `/repository/branches/${encodeURIComponent(pr.base)}`)).catch((error: unknown) => {
            if (error instanceof ForgeError && error.code === "not-found") return undefined;
            throw error;
          });
          if (!target) return pr;
          return { ...pr, landing: { targetSha: target.commit.id, pipelines, conditionalMerge: false } };
        },
      }),
    );

    api.action(
      action(forgeChecksRead, {
        recovery: "repeat",
        effect: "read",
        world: "external",
        async run(input) {
          const repo = await repoOf(input.repo);
          const client = gitlab(repo.host);
          const mr = await client.get<GitLabMr>(projectPath(repo, `/merge_requests/${String(input.number)}`));
          const raw = await client.list<GitLabPipeline>(projectPath(repo, `/merge_requests/${String(input.number)}/pipelines`));
          const ofHead = (await pipelinesOf(repo, raw)).filter((one) => one.sourceSha === mr.sha);
          return { pr: { repo, number: input.number }, head: mr.sha, ...checksOf(ofHead) };
        },
      }),
    );

    api.action(
      action(forgePipelineRead, {
        recovery: "repeat",
        effect: "read",
        world: "external",
        async run(input) {
          const limit = input.limit ?? 10;
          const filterHash = hashCursorFilter({
            repo: repoKey(input.repo),
            pipeline: input.pipeline ?? null,
            sha: input.sha ?? null,
            kind: input.kind ?? null,
            state: input.state ?? null,
          });
          if (input.pipeline !== undefined && input.cursor !== undefined) {
            throw new ValidationError("cursor cannot be used when reading a single pipeline by id");
          }
          const repo = await repoOf(input.repo);
          const client = gitlab(repo.host);
          const lookups = lookupsOf(client, repo);

          const matchesPreFilter = (raw: GitLabPipeline): boolean => {
            if (input.state !== undefined && runStateOf(raw.status) !== input.state) return false;
            if (input.kind !== undefined) {
              const guessed = kindOf(raw).kind;
              if (input.kind === "branch" || input.kind === "tag") {
                if (guessed !== "branch" && guessed !== "tag") return false;
              } else if (guessed !== input.kind) {
                return false;
              }
            }
            return true;
          };

          const matchesNormalized = (one: Pipeline): boolean =>
            (input.sha === undefined || one.sourceSha === input.sha) &&
            (input.kind === undefined || one.kind === input.kind) &&
            (input.state === undefined || one.state === input.state);

          // Exact pipeline id: fetch one object without scanning history.
          if (input.pipeline !== undefined) {
            const raw = await client.get<GitLabPipeline>(projectPath(repo, `/pipelines/${String(input.pipeline)}`));
            const normalized = await pipelineOf(repo, raw, lookups);
            const items = normalized !== undefined && matchesNormalized(normalized) ? [toPipelineItem(normalized)] : [];
            return { repo, items };
          }

          // Pipelines for a commit SHA: include MR pipelines (merge-result / train run on a synthetic merge commit).
          if (input.sha !== undefined) {
            const afterId =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, { action: forgePipelineRead.name, filterHash, keySchema: PipelineShaCursorKey }).key.lastId;
            const seen = new Set<number>();
            const items: Pipeline[] = [];
            const absorbRaw = async (rawList: readonly GitLabPipeline[]) => {
              for (const raw of rawList) {
                if (seen.has(raw.id) || !matchesPreFilter(raw)) continue;
                const normalized = await pipelineOf(repo, raw, lookups);
                if (normalized === undefined || !matchesNormalized(normalized)) continue;
                seen.add(normalized.pipeline);
                items.push(normalized);
              }
            };

            if (input.kind !== "merge-result" && input.kind !== "train") {
              for await (const batch of client.iteratePages<GitLabPipeline>(projectPath(repo, "/pipelines"), { sha: input.sha })) {
                await absorbRaw(batch.items);
              }
            }
            for await (const mrBatch of client.iteratePages<GitLabMr>(projectPath(repo, `/repository/commits/${input.sha}/merge_requests`))) {
              for (const mr of mrBatch.items) {
                for await (const pBatch of client.iteratePages<GitLabPipeline>(projectPath(repo, `/merge_requests/${String(mr.iid)}/pipelines`))) {
                  await absorbRaw(pBatch.items);
                }
              }
            }

            items.sort((a, b) => b.pipeline - a.pipeline);
            const filtered = afterId === undefined ? items : items.filter((one) => one.pipeline < afterId);
            const hasMore = filtered.length > limit;
            const page = hasMore ? filtered.slice(0, limit) : filtered;
            if (!hasMore || page.length === 0) return { repo, items: page.map(toPipelineItem) };
            const nextCursor = encodeCursor({
              a: forgePipelineRead.name,
              f: filterHash,
              k: { mode: "sha" as const, lastId: page.at(-1)!.pipeline },
            });
            return { repo, items: page.map(toPipelineItem), nextCursor, hasMore: true as const };
          }

          // Project-wide pipeline stream with per-call scan budget and upstream continuation.
          const decoded =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, { action: forgePipelineRead.name, filterHash, keySchema: PipelineProjectCursorKey }).key;
          const startPage = decoded?.upstreamPage ?? "1";
          const afterId = decoded?.lastId;
          const collected: Array<{ item: PipelineItem; upstreamPage: string }> = [];
          const iter = client.iteratePages<GitLabPipeline>(projectPath(repo, "/pipelines"), {}, { startPage, maxPages: UPSTREAM_SCAN_PAGES });
          let truncatedByBudget = false;
          let nextUpstreamPage: string | undefined;

          for (;;) {
            const step = await iter.next();
            if (step.done) {
              truncatedByBudget = step.value.truncated;
              nextUpstreamPage = step.value.nextPage;
              break;
            }
            const batch = step.value;
            let hitLookahead = false;
            for (const raw of batch.items) {
              if (batch.page === startPage && afterId !== undefined && raw.id >= afterId) continue;
              if (!matchesPreFilter(raw)) continue;
              const normalized = await pipelineOf(repo, raw, lookups);
              if (normalized === undefined || !matchesNormalized(normalized)) continue;
              collected.push({ item: toPipelineItem(normalized), upstreamPage: batch.page });
              if (collected.length > limit) {
                hitLookahead = true;
                break;
              }
            }
            if (hitLookahead) {
              await iter.return({ truncated: false });
              break;
            }
          }

          if (collected.length > limit) {
            const page = collected.slice(0, limit);
            const last = page.at(-1)!;
            const nextCursor = encodeCursor({
              a: forgePipelineRead.name,
              f: filterHash,
              k: { mode: "project" as const, upstreamPage: last.upstreamPage, lastId: last.item.pipeline },
            });
            return { repo, items: page.map((e) => e.item), nextCursor, hasMore: true as const };
          }
          if (truncatedByBudget && nextUpstreamPage !== undefined) {
            const nextCursor = encodeCursor({
              a: forgePipelineRead.name,
              f: filterHash,
              k: { mode: "project" as const, upstreamPage: nextUpstreamPage },
            });
            return { repo, items: collected.map((e) => e.item), nextCursor, hasMore: true as const };
          }
          return { repo, items: collected.map((e) => e.item) };
        },
      }),
    );

    const jobOf = (job: GitLabJob): Job => ({
      job: job.id,
      pipeline: job.pipeline.id,
      name: job.name,
      stage: job.stage,
      ref: job.ref,
      state: runStateOf(job.status),
      ...(job.status === "manual" ? { manual: true as const } : {}),
    });

    api.action(
      action(forgeJobRead, {
        recovery: "repeat",
        effect: "read",
        world: "external",
        async run(input) {
          const limit = input.limit ?? 10;
          if (input.job !== undefined && input.cursor !== undefined) {
            throw new ValidationError("cursor cannot be used when reading a single job by id");
          }
          if (input.job === undefined && input.pipeline === undefined) {
            throw new ForgeError("refused", "forge.job.read needs a pipeline or a job");
          }
          const matchesFilter = (item: Job): boolean =>
            (input.stage === undefined || item.stage === input.stage) && (input.state === undefined || item.state === input.state);

          const repo = await repoOf(input.repo);
          const client = gitlab(repo.host);
          if (input.job !== undefined) {
            const one = jobOf(await client.get<GitLabJob>(projectPath(repo, `/jobs/${String(input.job)}`)));
            return { items: matchesFilter(one) ? [one] : [] };
          }

          const pipelineId = input.pipeline!;
          const filterHash = hashCursorFilter({
            repo: repoKey(input.repo),
            pipeline: pipelineId,
            stage: input.stage ?? null,
            state: input.state ?? null,
          });
          const decoded =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, { action: forgeJobRead.name, filterHash, keySchema: JobCursorKey }).key;
          const startPage = decoded?.upstreamPage ?? "1";
          const resumeJobId = decoded?.lastJobId;
          const resumeIndex = decoded?.indexInPage;

          const collected: Array<{ item: Job; upstreamPage: string; indexInPage: number }> = [];
          const iter = client.iteratePages<GitLabJob>(
            projectPath(repo, `/pipelines/${String(pipelineId)}/jobs`),
            {},
            { startPage, maxPages: UPSTREAM_SCAN_PAGES },
          );
          let truncatedByBudget = false;
          let nextUpstreamPage: string | undefined;

          for (;;) {
            const step = await iter.next();
            if (step.done) {
              truncatedByBudget = step.value.truncated;
              nextUpstreamPage = step.value.nextPage;
              break;
            }
            const batch = step.value;
            let startIdx = 0;
            if (batch.page === startPage && (resumeJobId !== undefined || resumeIndex !== undefined)) {
              if (resumeJobId !== undefined) {
                const found = batch.items.findIndex((raw) => raw.id === resumeJobId);
                startIdx = found !== -1 ? found + 1 : (resumeIndex ?? -1) + 1;
              } else {
                startIdx = (resumeIndex ?? -1) + 1;
              }
            }
            let hitLookahead = false;
            for (let i = startIdx; i < batch.items.length; i += 1) {
              const mapped = jobOf(batch.items[i]!);
              if (!matchesFilter(mapped)) continue;
              collected.push({ item: mapped, upstreamPage: batch.page, indexInPage: i });
              if (collected.length > limit) {
                hitLookahead = true;
                break;
              }
            }
            if (hitLookahead) {
              await iter.return({ truncated: false });
              break;
            }
          }

          if (collected.length > limit) {
            const page = collected.slice(0, limit);
            const last = page.at(-1)!;
            const nextCursor = encodeCursor({
              a: forgeJobRead.name,
              f: filterHash,
              k: { upstreamPage: last.upstreamPage, lastJobId: last.item.job, indexInPage: last.indexInPage },
            });
            return { items: page.map((e) => e.item), nextCursor, hasMore: true as const };
          }
          if (truncatedByBudget && nextUpstreamPage !== undefined) {
            const nextCursor = encodeCursor({
              a: forgeJobRead.name,
              f: filterHash,
              k: { upstreamPage: nextUpstreamPage },
            });
            return { items: collected.map((e) => e.item), nextCursor, hasMore: true as const };
          }
          return { items: collected.map((e) => e.item) };
        },
      }),
    );

    api.action(
      action(forgeJobLog, {
        recovery: "repeat",
        effect: "read",
        world: "external",
        async run(input) {
          const repo = await repoOf(input.repo);
          const keep = input.bytes ?? DEFAULT_LOG_BYTES;
          const { text, startByte, endByte, size } = await gitlab(repo.host).tail(
            projectPath(repo, `/jobs/${String(input.job)}/trace`),
            keep,
            input.beforeBytes,
          );
          let log = input.stripAnsi === false ? text : stripAnsiEscapes(text);
          let linesCut = false;
          if (input.query !== undefined || input.lines !== undefined) {
            const hadTrailingNewline = log.endsWith("\n");
            let rows = log.length === 0 ? [] : (hadTrailingNewline ? log.slice(0, -1) : log).split("\n");
            if (input.query !== undefined) {
              rows = rows.filter((line) => line.includes(input.query!));
            }
            if (input.lines !== undefined && rows.length > input.lines) {
              rows = rows.slice(-input.lines);
              linesCut = true;
            }
            log = rows.length === 0 ? "" : rows.join("\n") + (hadTrailingNewline ? "\n" : "");
          }
          const hasEarlier = startByte > 0;
          const truncated = hasEarlier || linesCut;
          return {
            job: input.job,
            log,
            startByte,
            endByte,
            size,
            ...(truncated ? { truncated: true as const } : {}),
            ...(hasEarlier ? { earlierCall: { beforeBytes: startByte } } : {}),
          };
        },
      }),
    );

    api.action(
      action(forgeCommentRead, {
        recovery: "repeat",
        effect: "read",
        world: "external",
        async run(input) {
          if (input.offsetBytes !== undefined && input.comment === undefined) {
            throw new ValidationError("offsetBytes requires specifying a single comment id");
          }
          const targetCommentId = input.comment === undefined ? undefined : Number(input.comment);
          const includeSystem = input.includeSystem === true;
          const unresolvedOnly = input.unresolvedOnly === true;
          const detail = input.detail ?? (targetCommentId !== undefined ? "full" : "summary");
          const limit = input.limit ?? 20;
          const byteBudget = input.maxBytes ?? SUMMARY_DEFAULT_MAX_BYTES;
          const filterHash = hashCursorFilter({
            repo: repoKey(input.repo),
            number: input.number,
            unresolvedOnly,
            includeSystem,
            author: input.author ?? null,
            comment: targetCommentId ?? null,
            detail,
            maxBytes: input.maxBytes ?? null,
          });
          const decoded =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, { action: forgeCommentRead.name, filterHash, keySchema: CommentCursorKey }).key;
          const startPage = decoded?.upstreamPage ?? "1";
          const resumeDiscussionId = decoded?.discussionId;
          const resumeNoteIndex = decoded?.noteIndex;

          const formatComment = (discussionId: string, note: GitLabDiscussion["notes"][number]): Comment => {
            const flags = {
              ...(note.resolvable === true ? { resolvable: true as const } : {}),
              ...(note.resolved === true ? { resolved: true as const } : {}),
              ...(note.system === true ? { system: true as const } : {}),
            };
            const base = {
              comment: note.id,
              discussion: discussionId,
              author: note.author?.username ?? "",
            };
            if (targetCommentId !== undefined) {
              const needsChunk =
                input.offsetBytes !== undefined ||
                input.maxBytes !== undefined ||
                Buffer.byteLength(note.body, "utf8") > SUMMARY_DEFAULT_MAX_BYTES;
              if (needsChunk) {
                const chunk = sliceFieldUtf8({
                  field: "body",
                  content: note.body,
                  offsetBytes: input.offsetBytes,
                  maxBytes: input.maxBytes,
                });
                return {
                  ...base,
                  chunk,
                  ...(chunk.nextOffsetBytes !== undefined ? { truncated: true as const } : {}),
                  ...flags,
                };
              }
              return { ...base, body: note.body, ...flags };
            }
            if (detail === "full") {
              if (Buffer.byteLength(note.body, "utf8") > byteBudget) {
                const chunk = sliceFieldUtf8({
                  field: "body",
                  content: note.body,
                  offsetBytes: 0,
                  maxBytes: byteBudget,
                });
                return {
                  ...base,
                  chunk,
                  ...(chunk.nextOffsetBytes !== undefined ? { truncated: true as const } : {}),
                  ...flags,
                };
              }
              return { ...base, body: note.body, ...flags };
            }
            const preview = previewText(note.body, 240);
            return {
              ...base,
              body: preview.text,
              ...(preview.truncated ? { truncated: true as const, totalChars: preview.totalChars } : {}),
              ...flags,
            };
          };

          const repo = await repoOf(input.repo);
          const client = gitlab(repo.host);
          const collected: Array<{ item: Comment; upstreamPage: string; discussionId: string; noteIndex: number }> = [];
          const iter = client.iteratePages<GitLabDiscussion>(
            projectPath(repo, `/merge_requests/${String(input.number)}/discussions`),
            {},
            { startPage, maxPages: UPSTREAM_SCAN_PAGES },
          );
          let truncatedByBudget = false;
          let nextUpstreamPage: string | undefined;
          let hasMoreAfterCollected = false;

          for (;;) {
            const step = await iter.next();
            if (step.done) {
              truncatedByBudget = step.value.truncated;
              nextUpstreamPage = step.value.nextPage;
              break;
            }
            const batch = step.value;
            let skippingDiscussion =
              batch.page === startPage &&
              resumeDiscussionId !== undefined &&
              batch.items.some((discussion) => discussion.id === resumeDiscussionId);
            let doneEarly = false;

            for (const discussion of batch.items) {
              let noteStart = 0;
              if (skippingDiscussion) {
                if (discussion.id !== resumeDiscussionId) continue;
                skippingDiscussion = false;
                noteStart = (resumeNoteIndex ?? -1) + 1;
              }
              for (let noteIdx = noteStart; noteIdx < discussion.notes.length; noteIdx += 1) {
                const note = discussion.notes[noteIdx]!;
                if (targetCommentId !== undefined) {
                  if (note.id !== targetCommentId) continue;
                  await iter.return({ truncated: false });
                  return { items: [formatComment(discussion.id, note)] };
                }
                if (!includeSystem && note.system === true) continue;
                if (unresolvedOnly && !(note.resolvable === true && note.resolved !== true)) continue;
                if (input.author !== undefined && (note.author?.username ?? "") !== input.author) continue;
                collected.push({
                  item: formatComment(discussion.id, note),
                  upstreamPage: batch.page,
                  discussionId: discussion.id,
                  noteIndex: noteIdx,
                });
                if (collected.length > limit) {
                  hasMoreAfterCollected = true;
                  doneEarly = true;
                  break;
                }
              }
              if (doneEarly) break;
            }
            if (doneEarly) {
              await iter.return({ truncated: false });
              break;
            }
          }

          if (targetCommentId !== undefined) {
            if (truncatedByBudget && nextUpstreamPage !== undefined) {
              const nextCursor = encodeCursor({
                a: forgeCommentRead.name,
                f: filterHash,
                k: { upstreamPage: nextUpstreamPage },
              });
              return { items: [], nextCursor, hasMore: true as const };
            }
            return { items: [] };
          }

          const candidates = collected.slice(0, limit);
          const hasMoreAfterCandidates = hasMoreAfterCollected || (truncatedByBudget && nextUpstreamPage !== undefined);
          const packed = packPageWithinBytes(
            candidates,
            byteBudget,
            (slice, more) => ({
              items: slice.map((entry) => entry.item),
              ...(more ? { nextCursor: "x".repeat(128), hasMore: true } : {}),
            }),
            hasMoreAfterCandidates,
          );
          const items = packed.items.map((entry) => entry.item);

          if ((packed.stoppedByBytes || hasMoreAfterCollected) && packed.items.length > 0) {
            const last = packed.items.at(-1)!;
            const nextCursor = encodeCursor({
              a: forgeCommentRead.name,
              f: filterHash,
              k: { upstreamPage: last.upstreamPage, discussionId: last.discussionId, noteIndex: last.noteIndex },
            });
            return { items, nextCursor, hasMore: true as const };
          }
          if (truncatedByBudget && nextUpstreamPage !== undefined) {
            const nextCursor = encodeCursor({
              a: forgeCommentRead.name,
              f: filterHash,
              k: { upstreamPage: nextUpstreamPage },
            });
            return { items, nextCursor, hasMore: true as const };
          }
          return { items };
        },
      }),
    );

    // --- Writes on a pull request ---------------------------------------------------------------

    api.action(
      action(forgePrEnsure, {
        // An open pull request of the branch is found again, so a repeat updates the one it made.
        recovery: "repeat",
        effect: "write",
        world: "external",
        idempotent: true,
        async run(input) {
          const repo = await repoOf(input.repo);
          const client = gitlab(repo.host);
          const fields = {
            title: input.draft === true && !input.title.startsWith("Draft:") ? `Draft: ${input.title}` : input.title,
            target_branch: input.base,
            ...(input.description === undefined ? {} : { description: input.description }),
          };
          const open =
            input.number !== undefined
              ? await client.get<GitLabMr>(projectPath(repo, `/merge_requests/${String(input.number)}`))
              : (await client.list<GitLabMr>(projectPath(repo, "/merge_requests"), { source_branch: input.branch, state: "opened" }))[0];
          if (open !== undefined) {
            if (open.source_branch !== input.branch) {
              throw new ForgeError("refused", `pull request ${String(open.iid)} is of the branch "${open.source_branch}", not "${input.branch}"`);
            }
            // Without a number the call is granted on pr/new: it may find the pull request it opened, never change one.
            if (input.number === undefined) {
              const same = open.title === fields.title && open.target_branch === fields.target_branch && (fields.description === undefined || open.description === fields.description);
              if (!same) throw new ForgeError("refused", `pull request ${String(open.iid)} of the branch "${input.branch}" is open: name it with number to change it`);
              return { pr: { repo, number: open.iid }, created: false, head: open.sha };
            }
            if (open.state === "merged") throw new ForgeError("merged", `pull request ${String(open.iid)} is merged: there is no open pull request to ensure`);
            if (open.state === "locked") throw new ForgeError("refused", `pull request ${String(open.iid)} is locked and cannot be changed now`);
            const mr = await client.send<GitLabMr>("PUT", projectPath(repo, `/merge_requests/${String(open.iid)}`), {
              ...fields,
              ...(open.state === "closed" ? { state_event: "reopen" } : {}),
            });
            if (mr.state !== "opened") throw new ForgeError("refused", `pull request ${String(mr.iid)} is ${mr.state} after the update, not open`);
            return { pr: { repo, number: mr.iid }, created: false, head: mr.sha };
          }
          const mr = await client.send<GitLabMr>("POST", projectPath(repo, "/merge_requests"), { source_branch: input.branch, ...fields });
          return { pr: { repo, number: mr.iid }, created: true, head: mr.sha };
        },
      }),
    );

    api.action(
      action(forgePrRetarget, {
        recovery: "repeat",
        effect: "write",
        world: "external",
        idempotent: true,
        async run(input) {
          const repo = await repoOf(input.repo);
          const mr = await gitlab(repo.host).send<GitLabMr>("PUT", projectPath(repo, `/merge_requests/${String(input.number)}`), { target_branch: input.base });
          return { pr: { repo, number: mr.iid }, base: mr.target_branch };
        },
      }),
    );

    api.action(
      action(forgePrClose, {
        recovery: "repeat",
        effect: "write",
        world: "external",
        idempotent: true,
        async run(input) {
          const repo = await repoOf(input.repo);
          const client = gitlab(repo.host);
          const path = projectPath(repo, `/merge_requests/${String(input.number)}`);
          const before = await client.get<GitLabMr>(path);
          if (before.state !== "opened") return { pr: { repo, number: input.number }, closed: false };
          await client.send("PUT", path, { state_event: "close" });
          return { pr: { repo, number: input.number }, closed: true };
        },
      }),
    );

    api.action(
      action(forgeCommentCreate, {
        // Two calls make two comments: a call that was cut off is not made again.
        recovery: "do-not-repeat",
        effect: "write",
        world: "external",
        async run(input) {
          const repo = await repoOf(input.repo);
          const made = await gitlab(repo.host).send<GitLabDiscussion>("POST", projectPath(repo, `/merge_requests/${String(input.number)}/discussions`), {
            body: input.body,
          });
          const note = made.notes[0];
          if (note === undefined) throw new ForgeError("server", "the server made a discussion with no comment");
          return { comment: note.id, discussion: made.id };
        },
      }),
    );

    api.action(
      action(forgeCommentReply, {
        recovery: "do-not-repeat",
        effect: "write",
        world: "external",
        async run(input) {
          const repo = await repoOf(input.repo);
          const note = await gitlab(repo.host).send<{ id: number }>(
            "POST",
            projectPath(repo, `/merge_requests/${String(input.number)}/discussions/${encodeURIComponent(input.discussion)}/notes`),
            { body: input.body },
          );
          return { comment: note.id, discussion: input.discussion };
        },
      }),
    );

    api.action(
      action(forgeCommentResolve, {
        recovery: "repeat",
        effect: "write",
        world: "external",
        idempotent: true,
        async run(input) {
          const repo = await repoOf(input.repo);
          const resolved = input.resolved ?? true;
          await gitlab(repo.host).send(
            "PUT",
            projectPath(repo, `/merge_requests/${String(input.number)}/discussions/${encodeURIComponent(input.discussion)}?resolved=${String(resolved)}`),
          );
          return { discussion: input.discussion, resolved };
        },
      }),
    );

    // --- Merging --------------------------------------------------------------------------------

    api.action(
      action(forgePrMerge, {
        terminalClaim: MergeStarted.name,
        recovery: "do-not-repeat",
        effect: "irreversible",
        world: "external",
        destructive: true,
        async run(input, ctx) {
          if (input.expectTarget !== undefined) return { outcome: "refused" as const, why: "GitLab cannot condition a merge on the target commit" };
          const repo = await repoOf(input.repo);
          return during(ctx.operationId, () => merge(
            gitlab(repo.host),
            { pr: { repo, number: input.number }, expectHead: input.expectHead, method: input.method, when: input.when ?? "now" },
            ctx,
          ));
        },
      }),
    );

    api.action(
      action(forgePrMergeCancel, {
        recovery: "do-not-repeat",
        effect: "write",
        world: "external",
        async run(input, ctx) {
          const repo = await repoOf(input.repo);
          const cancelled = await during(ctx.operationId, () => cancelMerge(gitlab(repo.host), { repo, number: input.number }, ctx));
          return { cancelled };
        },
      }),
    );

    api.action(
      action(forgePrList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => queryObservedPrs(api.db, input, PIPELINES_SHOWN),
      }),
    );

    api.action(
      action(forgePrMergePending, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => pendingMergesPage(api.db, input),
      }),
    );

    // --- Pipelines and jobs ---------------------------------------------------------------------

    /** The ref of a pipeline, which must be the one the call was granted for. */
    const onRef = async (client: GitLab, repo: Repo, what: string, path: string, ref: string): Promise<void> => {
      const found = await client.get<{ ref: string }>(path);
      if (found.ref !== ref) throw new ForgeError("wrong-ref", `${what} ran on "${found.ref}", not on "${ref}" the call names`);
    };

    api.action(
      action(forgePipelineTrigger, {
        recovery: "do-not-repeat",
        effect: "irreversible",
        world: "external",
        async run(input) {
          const repo = await repoOf(input.repo);
          // Every secret is resolved before the request: one that cannot be given stops the call.
          const variables = Object.entries(input.variables ?? {}).map(([key, value]) => ({
            key,
            value: typeof value === "string" ? value : resolveSecret(api.home(), value.secret, env),
          }));
          const secrets = Object.values(input.variables ?? {}).flatMap((value, at) => (typeof value === "string" ? [] : [variables[at]?.value ?? ""]));
          // The server may repeat what it was given: the client takes each secret value out of an error.
          const made = await gitlab(repo.host).send<GitLabPipeline>(
            "POST",
            projectPath(repo, "/pipeline"),
            { ref: input.ref, ...(variables.length === 0 ? {} : { variables }) },
            secrets,
          );
          return { pipeline: made.id, ref: made.ref, sha: made.sha, state: runStateOf(made.status) };
        },
      }),
    );

    for (const [ref, verb, recovery] of [
      [forgePipelineRetry, "retry", "do-not-repeat"],
      [forgePipelineCancel, "cancel", "repeat"],
    ] as const) {
      api.action(
        action(ref, {
          recovery,
          effect: "irreversible",
          world: "external",
          async run(input) {
            const repo = await repoOf(input.repo);
            const client = gitlab(repo.host);
            const path = projectPath(repo, `/pipelines/${String(input.pipeline)}`);
            await onRef(client, repo, `pipeline ${String(input.pipeline)}`, path, input.ref);
            const done = await client.send<GitLabPipeline>("POST", `${path}/${verb}`);
            return { pipeline: done.id, state: runStateOf(done.status) };
          },
        }),
      );
    }

    for (const [ref, verb, recovery] of [
      [forgeJobRetry, "retry", "do-not-repeat"],
      [forgeJobCancel, "cancel", "repeat"],
      [forgeJobRun, "play", "do-not-repeat"],
    ] as const) {
      api.action(
        action(ref, {
          recovery,
          effect: "irreversible",
          world: "external",
          async run(input) {
            const repo = await repoOf(input.repo);
            const client = gitlab(repo.host);
            const path = projectPath(repo, `/jobs/${String(input.job)}`);
            await onRef(client, repo, `job ${String(input.job)}`, path, input.ref);
            const done = await client.send<GitLabJob>("POST", `${path}/${verb}`);
            return { job: done.id, state: runStateOf(done.status) };
          },
        }),
      );
    }
  }, { summary: FORGE_SUMMARY, skill: "niwa-forge" });
}
