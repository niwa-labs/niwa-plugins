// Compact contracts for forge: plugin summary, internal forge.push.config, streaming upstream
// continuation, comment/pipeline/job/repo/pending pagination, and job log backward paging.

import { afterEach, expect, test } from "bun:test";
import { workflow } from "@niwa-labs/niwa/testing";

import {
  forgeCommentCreate,
  forgeCommentRead,
  forgeCommentReply,
  forgeCommentResolve,
  forgeJobLog,
  forgeJobRead,
  forgePipelineRead,
  forgePrList,
  forgePrMerge,
  forgePrMergePending,
  forgePushConfig,
  forgeRepoList,
  forgeRepoStatus,
  forgeRepoSync,
  forgeRepoWatch,
} from "../src/index.ts";
import { sha } from "./fake-gitlab.ts";
import { BILLING, forgeHost, openMr } from "./support.ts";
import type { ForgeHost } from "./support.ts";

const PAYROLL = { host: "gitlab.example.com", path: "acme/payroll" };

const hosts: ForgeHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});

async function served(opts: Parameters<typeof forgeHost>[0] = {}): Promise<ForgeHost> {
  const host = await forgeHost(opts);
  hosts.push(host);
  return host;
}

test("forge plugin advertises its summary and marks forge.push.config internal with paginated checkouts", async () => {
  const checkouts: Record<string, string[]> = {
    "gitlab.example.com/acme/alpha": ["/tmp/a"],
    "gitlab.example.com/acme/billing": ["/tmp/b1", "/tmp/b2"],
    "gitlab.example.com/acme/gamma": ["/tmp/g"],
  };
  const host = await served({ after: [workflow()], forge: { pushReaction: { checkouts } } });

  const description = await host.niwa.describe();
  const pluginEntry = description.plugins?.find((p) => p.name === "forge");
  expect(pluginEntry?.summary).toBe("GitLab and GitHub PRs, checks, pipelines, jobs, and logs");
  expect(pluginEntry?.skill).toBe("niwa-forge");

  // Wire describe exposes internal: true; default niwa.describe hides internal actions.
  expect(forgePushConfig.internal).toBe(true);
  expect(description.actions.find((a) => a.name === "forge.push.config")?.internal).toBe(true);
  const publicCatalog = (await host.niwa.call("niwa.describe" as never, { prefix: "forge." } as never)) as {
    actions?: Array<{ name: string }>;
  };
  expect((publicCatalog.actions ?? []).some((a) => a.name === "forge.push.config")).toBe(false);

  // Paginated read of checkouts and repo filter work directly.
  const page1 = await host.niwa.call(forgePushConfig, { limit: 2 });
  expect(Object.keys(page1.checkouts)).toEqual(["gitlab.example.com/acme/alpha", "gitlab.example.com/acme/billing"]);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).toBeDefined();

  const page2 = await host.niwa.call(forgePushConfig, { limit: 2, cursor: page1.nextCursor });
  expect(Object.keys(page2.checkouts)).toEqual(["gitlab.example.com/acme/gamma"]);
  expect(page2.hasMore).toBeUndefined();
  expect(page2.nextCursor).toBeUndefined();

  const single = await host.niwa.call(forgePushConfig, { repo: "gitlab.example.com/acme/billing" });
  expect(Object.keys(single.checkouts)).toEqual(["gitlab.example.com/acme/billing"]);
  expect(single.checkouts["gitlab.example.com/acme/billing"]).toHaveLength(2);
});

test("forge.repo.list, forge.repo.status, and forge.pr.merge.pending support filters and cursor pagination", async () => {
  const host = await served();
  const alpha = host.server.project(44, "acme/alpha");
  const zebra = host.server.project(45, "beta/zebra");
  const ALPHA = { host: BILLING.host, path: alpha.path_with_namespace };
  const ZEBRA = { host: BILLING.host, path: zebra.path_with_namespace };

  await host.niwa.call(forgeRepoWatch, { repo: ZEBRA });
  await host.niwa.call(forgeRepoWatch, { repo: BILLING });
  await host.niwa.call(forgeRepoWatch, { repo: PAYROLL });
  await host.niwa.call(forgeRepoWatch, { repo: ALPHA });

  // Lexicographical order + pagination on forge.repo.list.
  const r1 = await host.niwa.call(forgeRepoList, { limit: 2 });
  expect(r1.items.map((r) => r.path)).toEqual(["acme/alpha", "acme/billing"]);
  expect(r1.hasMore).toBe(true);
  const r2 = await host.niwa.call(forgeRepoList, { limit: 2, cursor: r1.nextCursor });
  expect(r2.items.map((r) => r.path)).toEqual(["acme/payroll", "beta/zebra"]);
  expect(r2.hasMore).toBeUndefined();
  expect(r2.nextCursor).toBeUndefined();

  // Prefix filter on forge.repo.list.
  const prefixed = await host.niwa.call(forgeRepoList, { prefix: "gitlab.example.com/acme/" });
  expect(prefixed.items.map((r) => r.path)).toEqual(["acme/alpha", "acme/billing", "acme/payroll"]);

  // Repo status preserves errors and paginates.
  host.server.queue("GET", /\/projects\/42\/events$/, 500, { message: "boom" });
  await expect(host.niwa.call(forgeRepoSync, { repo: BILLING })).rejects.toThrow(/500/);
  const s1 = await host.niwa.call(forgeRepoStatus, { limit: 2 });
  expect(s1.items.map((s) => s.repo.path)).toEqual(["acme/alpha", "acme/billing"]);
  expect(s1.items[1]?.lastError).toContain("500");
  expect(s1.hasMore).toBe(true);
  const s2 = await host.niwa.call(forgeRepoStatus, { limit: 2, cursor: s1.nextCursor });
  expect(s2.items.map((s) => s.repo.path)).toEqual(["acme/payroll", "beta/zebra"]);
  expect(s2.hasMore).toBeUndefined();
  const sOne = await host.niwa.call(forgeRepoStatus, { repo: BILLING });
  expect(sOne.items).toHaveLength(1);
  expect(sOne.items[0]?.lastError).toContain("500");

  // Pending merges support repo filter and pagination.
  const mr7 = openMr(host, 7, "topic-7", host.billing);
  const mr8 = openMr(host, 8, "topic-8", host.billing);
  const mr3 = openMr(host, 3, "topic-3", host.payroll);
  await host.niwa.call(forgePrMerge, { repo: BILLING, number: 7, expectHead: mr7.sha, method: "merge", when: "pipeline" });
  await host.niwa.call(forgePrMerge, { repo: BILLING, number: 8, expectHead: mr8.sha, method: "merge", when: "pipeline" });
  await host.niwa.call(forgePrMerge, { repo: PAYROLL, number: 3, expectHead: mr3.sha, method: "merge", when: "pipeline" });

  const p1 = await host.niwa.call(forgePrMergePending, { limit: 2 });
  expect(p1.items.map((m) => [m.pr.repo.path, m.pr.number])).toEqual([
    ["acme/billing", 7],
    ["acme/billing", 8],
  ]);
  expect(p1.hasMore).toBe(true);
  const p2 = await host.niwa.call(forgePrMergePending, { limit: 2, cursor: p1.nextCursor });
  expect(p2.items.map((m) => [m.pr.repo.path, m.pr.number])).toEqual([["acme/payroll", 3]]);
  expect(p2.hasMore).toBeUndefined();

  const pFiltered = await host.niwa.call(forgePrMergePending, { repo: PAYROLL });
  expect(pFiltered.items.map((m) => m.pr.number)).toEqual([3]);
});

test("forge.comment.read filters system/unresolved/author, previews in summary, chunks huge notes, and paginates within discussions", async () => {
  const host = await served();
  openMr(host);

  const d1 = await host.niwa.call(forgeCommentCreate, { repo: BILLING, number: 7, body: "First comment in thread 1" });
  const r1 = await host.niwa.call(forgeCommentReply, { repo: BILLING, number: 7, discussion: d1.discussion, body: "Second note in thread 1" });
  const r2 = await host.niwa.call(forgeCommentReply, { repo: BILLING, number: 7, discussion: d1.discussion, body: "A".repeat(320) });

  // Add a resolved discussion, a system note, and another author's note directly in FakeGitLab.
  const d2 = await host.niwa.call(forgeCommentCreate, { repo: BILLING, number: 7, body: "Resolved thread" });
  await host.niwa.call(forgeCommentResolve, { repo: BILLING, number: 7, discussion: d2.discussion, resolved: true });
  host.billing.discussions.push({
    id: "sys-disc",
    mr: 7,
    notes: [
      { id: 9001, body: "assigned to @dev", author: "gitlab-bot", resolvable: false, resolved: false, system: true },
      { id: 9002, body: "Review comment by Alice", author: "alice", resolvable: false, resolved: false, system: false },
    ],
  });

  // Default excludes system notes, omits false booleans, previews long bodies to 240 chars.
  const summary = await host.niwa.call(forgeCommentRead, { repo: BILLING, number: 7 });
  expect(summary.items.map((c) => c.comment)).toEqual([d1.comment, r1.comment, r2.comment, d2.comment, 9002]);
  const longNote = summary.items.find((c) => c.comment === r2.comment)!;
  expect(longNote.truncated).toBe(true);
  expect(longNote.totalChars).toBe(320);
  expect(Array.from(longNote.body!).length).toBe(240);
  expect(summary.items.find((c) => c.comment === 9002)).toEqual({
    comment: 9002,
    discussion: "sys-disc",
    author: "alice",
    body: "Review comment by Alice",
  });

  // includeSystem: true brings system note back with system: true.
  const withSys = await host.niwa.call(forgeCommentRead, { repo: BILLING, number: 7, includeSystem: true });
  expect(withSys.items.find((c) => c.comment === 9001)).toMatchObject({ system: true, author: "gitlab-bot" });

  // unresolvedOnly: true excludes resolved thread and non-resolvable notes.
  const unresolved = await host.niwa.call(forgeCommentRead, { repo: BILLING, number: 7, unresolvedOnly: true });
  expect(unresolved.items.map((c) => c.comment)).toEqual([d1.comment, r1.comment, r2.comment]);

  // author filter.
  const byAlice = await host.niwa.call(forgeCommentRead, { repo: BILLING, number: 7, author: "alice" });
  expect(byAlice.items.map((c) => c.comment)).toEqual([9002]);

  // Cursor tracks (discussionId, noteIndexInDiscussion) mid-discussion without skipping or duplicating.
  const cPage1 = await host.niwa.call(forgeCommentRead, { repo: BILLING, number: 7, limit: 2 });
  expect(cPage1.items.map((c) => c.comment)).toEqual([d1.comment, r1.comment]);
  expect(cPage1.hasMore).toBe(true);
  const cPage2 = await host.niwa.call(forgeCommentRead, { repo: BILLING, number: 7, limit: 2, cursor: cPage1.nextCursor });
  expect(cPage2.items.map((c) => c.comment)).toEqual([r2.comment, d2.comment]);
  expect(cPage2.hasMore).toBe(true);
  const cPage3 = await host.niwa.call(forgeCommentRead, { repo: BILLING, number: 7, limit: 2, cursor: cPage2.nextCursor });
  expect(cPage3.items.map((c) => c.comment)).toEqual([9002]);
  expect(cPage3.hasMore).toBeUndefined();
  expect(cPage3.nextCursor).toBeUndefined();

  // Single comment lookup by string or number returns full body.
  const single = await host.niwa.call(forgeCommentRead, { repo: BILLING, number: 7, comment: String(r2.comment) });
  expect(single.items).toHaveLength(1);
  expect(single.items[0]?.body).toBe("A".repeat(320));
  expect(single.items[0]?.truncated).toBeUndefined();

  // Huge comment chunked via offsetBytes / maxBytes reconstructs exact UTF-8 text.
  const hugeBody = `${"привет-".repeat(400)}END`;
  host.billing.discussions.push({
    id: "huge-disc",
    mr: 7,
    notes: [{ id: 9500, body: hugeBody, author: "bob", resolvable: false, resolved: false, system: false }],
  });
  let assembled = "";
  let offsetBytes: number | undefined = 0;
  while (offsetBytes !== undefined) {
    const res: { items: Array<{ chunk?: { field: string; text: string; nextOffsetBytes?: number } }> } =
      await host.niwa.call(forgeCommentRead, {
        repo: BILLING,
        number: 7,
        comment: 9500,
        offsetBytes,
        maxBytes: 1024,
      });
    expect(res.items).toHaveLength(1);
    const chunk = res.items[0]!.chunk!;
    expect(chunk.field).toBe("body");
    assembled += chunk.text;
    offsetBytes = chunk.nextOffsetBytes;
  }
  expect(assembled).toBe(hugeBody);
});

test("forge.comment.read emits upstream continuation cursor when rare filter hits per-call scan budget", async () => {
  const host = await served();
  openMr(host);

  // Queue 11 upstream pages: pages 1..10 have only system notes; page 11 has the real comment!
  for (let p = 1; p <= 10; p += 1) {
    host.server.queue(
      "GET",
      /\/merge_requests\/7\/discussions$/,
      200,
      [{ id: `sys-${String(p)}`, notes: [{ id: p, body: "sys", author: { username: "bot" }, system: true, resolvable: false, resolved: false }] }],
      { "X-Next-Page": String(p + 1) },
    );
  }
  host.server.queue(
    "GET",
    /\/merge_requests\/7\/discussions$/,
    200,
    [{ id: "real-11", notes: [{ id: 11, body: "Found on page 11", author: { username: "alice" }, system: false, resolvable: true, resolved: false }] }],
    {},
  );

  const first = await host.niwa.call(forgeCommentRead, { repo: BILLING, number: 7 });
  expect(first.items).toEqual([]);
  expect(first.hasMore).toBe(true);
  expect(first.nextCursor).toBeDefined();

  const second = await host.niwa.call(forgeCommentRead, { repo: BILLING, number: 7, cursor: first.nextCursor });
  expect(second.items).toEqual([
    { comment: 11, discussion: "real-11", author: "alice", body: "Found on page 11", resolvable: true },
  ]);
  expect(second.hasMore).toBeUndefined();
  expect(second.nextCursor).toBeUndefined();
});

test("forge.pipeline.read hoists repo, fetches single pipeline without scanning, paginates, and continues upstream", async () => {
  const host = await served();
  const commit = sha("c1");
  const ids: number[] = [];
  for (let i = 0; i < 12; i += 1) {
    const p = host.server.pipeline(host.billing, {
      sha: commit,
      ref: "main",
      status: i % 2 === 0 ? "success" : "failed",
    });
    ids.push(p.id);
  }

  // Exact pipeline lookup fetches one object without listing /pipelines.
  host.server.requests.length = 0;
  const one = await host.niwa.call(forgePipelineRead, { repo: BILLING, pipeline: ids[0] });
  expect(one.repo).toEqual({ ...BILLING, projectId: 42 });
  expect(one.items).toHaveLength(1);
  expect(one.items[0]).toMatchObject({ pipeline: ids[0], kind: "branch", sourceSha: commit, state: "success", ref: "main" });
  expect(one.items[0]).not.toHaveProperty("repo");
  expect(host.server.seen("GET", /\/pipelines$/)).toHaveLength(0);

  // SHA listing paginates with default limit 10 + state filter.
  const page1 = await host.niwa.call(forgePipelineRead, { repo: BILLING, sha: commit });
  expect(page1.items).toHaveLength(10);
  expect(page1.hasMore).toBe(true);
  const page2 = await host.niwa.call(forgePipelineRead, { repo: BILLING, sha: commit, cursor: page1.nextCursor });
  expect(page2.items).toHaveLength(2);
  expect(page2.hasMore).toBeUndefined();

  const onlyFailed = await host.niwa.call(forgePipelineRead, { repo: BILLING, sha: commit, state: "failed" });
  expect(onlyFailed.items).toHaveLength(6);
  expect(onlyFailed.items.every((p) => p.state === "failed")).toBe(true);

  // Upstream continuation when rare filter in project listing spans > 10 upstream pages.
  for (let p = 1; p <= 10; p += 1) {
    host.server.queue(
      "GET",
      /\/pipelines$/,
      200,
      [{ id: 5000 - p, sha: sha(`p-${String(p)}`), ref: "main", status: "success", source: "push", tag: false }],
      { "X-Next-Page": String(p + 1) },
    );
  }
  host.server.queue(
    "GET",
    /\/pipelines$/,
    200,
    [{ id: 4989, sha: sha("rare"), ref: "main", status: "failed", source: "schedule", tag: false }],
    {},
  );

  const scan1 = await host.niwa.call(forgePipelineRead, { repo: BILLING, kind: "schedule", state: "failed" });
  expect(scan1.items).toEqual([]);
  expect(scan1.hasMore).toBe(true);
  expect(scan1.nextCursor).toBeDefined();

  const scan2 = await host.niwa.call(forgePipelineRead, { repo: BILLING, kind: "schedule", state: "failed", cursor: scan1.nextCursor });
  expect(scan2.items).toEqual([
    { pipeline: 4989, kind: "schedule", ref: "main", sourceSha: sha("rare"), state: "failed" },
  ]);
  expect(scan2.hasMore).toBeUndefined();
});

test("forge.job.read filters stage/state before pagination, omits manual: false, and continues upstream", async () => {
  const host = await served();
  const pipeline = host.server.pipeline(host.billing, { sha: sha("jobs"), ref: "main" });
  for (let i = 0; i < 15; i += 1) {
    host.server.job(host.billing, {
      pipeline: pipeline.id,
      ref: "main",
      name: `job-${String(i)}`,
      stage: i < 5 ? "build" : "test",
      status: i === 14 ? "manual" : i % 3 === 0 ? "failed" : "success",
    });
  }

  // Filter stage + state BEFORE pagination.
  const failedTests = await host.niwa.call(forgeJobRead, { repo: BILLING, pipeline: pipeline.id, stage: "test", state: "failed", limit: 2 });
  expect(failedTests.items).toHaveLength(2);
  expect(failedTests.items.every((j) => j.stage === "test" && j.state === "failed")).toBe(true);
  expect(failedTests.items[0]).not.toHaveProperty("manual");
  expect(failedTests.hasMore).toBe(true);

  const failedTests2 = await host.niwa.call(forgeJobRead, {
    repo: BILLING,
    pipeline: pipeline.id,
    stage: "test",
    state: "failed",
    limit: 2,
    cursor: failedTests.nextCursor,
  });
  expect(failedTests2.items).toHaveLength(1);
  expect(failedTests2.hasMore).toBeUndefined();

  // Manual job keeps manual: true.
  const manualJobs = await host.niwa.call(forgeJobRead, { repo: BILLING, pipeline: pipeline.id, state: "manual" });
  expect(manualJobs.items).toHaveLength(1);
  expect(manualJobs.items[0]?.manual).toBe(true);

  // Upstream continuation across > 10 pages for a rare job filter.
  for (let p = 1; p <= 10; p += 1) {
    host.server.queue(
      "GET",
      /\/jobs$/,
      200,
      [{ id: 7000 + p, name: `ok-${String(p)}`, stage: "build", status: "success", ref: "main", pipeline: { id: pipeline.id } }],
      { "X-Next-Page": String(p + 1) },
    );
  }
  host.server.queue(
    "GET",
    /\/jobs$/,
    200,
    [{ id: 7011, name: "deploy-prod", stage: "deploy", status: "failed", ref: "main", pipeline: { id: pipeline.id } }],
    {},
  );

  const jScan1 = await host.niwa.call(forgeJobRead, { repo: BILLING, pipeline: pipeline.id, stage: "deploy", state: "failed" });
  expect(jScan1.items).toEqual([]);
  expect(jScan1.hasMore).toBe(true);
  const jScan2 = await host.niwa.call(forgeJobRead, {
    repo: BILLING,
    pipeline: pipeline.id,
    stage: "deploy",
    state: "failed",
    cursor: jScan1.nextCursor,
  });
  expect(jScan2.items).toEqual([
    { job: 7011, pipeline: pipeline.id, name: "deploy-prod", stage: "deploy", ref: "main", state: "failed" },
  ]);
  expect(jScan2.hasMore).toBeUndefined();
});

test("forge.job.log strips ANSI by default, pages backward via beforeBytes, and filters with query and lines", async () => {
  const host = await served();
  const pipeline = host.server.pipeline(host.billing, { sha: sha("log"), ref: "main" });
  const rawTrace = [
    "\x1b[32mstep 1 ok\x1b[0m",
    "\x1b[31mERROR: first failure\x1b[0m",
    "middle line café",
    "\x1b[31mERROR: second failure\x1b[0m",
    "done",
  ].join("\n") + "\n";
  const job = host.server.job(host.billing, { pipeline: pipeline.id, ref: "main", trace: rawTrace });

  // ANSI stripped by default, preserved with stripAnsi: false.
  const clean = await host.niwa.call(forgeJobLog, { repo: BILLING, job: job.id });
  expect(clean.log).not.toContain("\x1b[");
  expect(clean.log).toContain("ERROR: first failure");
  const raw = await host.niwa.call(forgeJobLog, { repo: BILLING, job: job.id, stripAnsi: false });
  expect(raw.log).toBe(rawTrace);

  // Query + lines filter.
  const errs = await host.niwa.call(forgeJobLog, { repo: BILLING, job: job.id, query: "ERROR:" });
  expect(errs.log).toBe("ERROR: first failure\nERROR: second failure\n");
  const lastErr = await host.niwa.call(forgeJobLog, { repo: BILLING, job: job.id, query: "ERROR:", lines: 1 });
  expect(lastErr.log).toBe("ERROR: second failure\n");
  expect(lastErr.truncated).toBe(true);

  // Backward byte paging reconstructs the exact raw UTF-8 trace with zero lost/duplicated bytes.
  const chunks: string[] = [];
  let beforeBytes: number | undefined;
  for (;;) {
    const part = await host.niwa.call(forgeJobLog, {
      repo: BILLING,
      job: job.id,
      bytes: 24,
      ...(beforeBytes === undefined ? {} : { beforeBytes }),
      stripAnsi: false,
    });
    chunks.unshift(part.log);
    if (part.earlierCall === undefined) {
      expect(part.startByte).toBe(0);
      expect(part.truncated).toBeUndefined();
      break;
    }
    expect(part.truncated).toBe(true);
    expect(part.earlierCall.beforeBytes).toBe(part.startByte);
    beforeBytes = part.earlierCall.beforeBytes;
  }
  expect(chunks.join("")).toBe(rawTrace);
});

test("strict integer limit validation rejects 0, negative, float, and > max across all paginated forge actions", () => {
  const badLimits = [0, -1, 1.5, 101];
  for (const limit of badLimits) {
    expect(forgeRepoList.input.safeParse({ limit }).success).toBe(false);
    expect(forgeRepoStatus.input.safeParse({ limit }).success).toBe(false);
    expect(forgePrList.input.safeParse({ limit }).success).toBe(false);
    expect(forgePrMergePending.input.safeParse({ limit }).success).toBe(false);
    expect(forgePipelineRead.input.safeParse({ repo: BILLING, limit }).success).toBe(false);
    expect(forgeJobRead.input.safeParse({ repo: BILLING, pipeline: 1, limit }).success).toBe(false);
    expect(forgeCommentRead.input.safeParse({ repo: BILLING, number: 1, limit }).success).toBe(false);
    expect(forgePushConfig.input.safeParse({ limit }).success).toBe(false);
  }
});
