// The pull requests the module observed: folded from its records, open by default, paginated,
// omitting draft: false and pipelines unless requested, and nothing asked of the server.

import { afterEach, expect, test } from "bun:test";

import { forgePrList, forgeRepoSync, forgeRepoWatch } from "../src/index.ts";
import { PIPELINES_SHOWN } from "../src/prs.ts";
import { sha } from "./fake-gitlab.ts";
import { BILLING, forgeHost, openMr } from "./support.ts";
import type { ForgeHost } from "./support.ts";

const PAYROLL = { host: "gitlab.example.com", path: "acme/payroll" };

const hosts: ForgeHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});

async function watched(): Promise<ForgeHost> {
  const host = await forgeHost();
  hosts.push(host);
  await host.niwa.call(forgeRepoWatch, { repo: BILLING });
  await host.niwa.call(forgeRepoWatch, { repo: PAYROLL });
  return host;
}

const syncAll = async (host: ForgeHost) => {
  await host.niwa.call(forgeRepoSync, { repo: BILLING });
  await host.niwa.call(forgeRepoSync, { repo: PAYROLL });
};

test("an open pull request is listed with its head and checks, omitting draft: false and pipelines by default", async () => {
  const host = await watched();
  openMr(host);
  const head = host.server.pipeline(host.billing, { sha: sha("topic-1"), ref: "refs/merge-requests/7/head", source: "merge_request_event" });
  await syncAll(host);

  expect(await host.niwa.call(forgePrList, {})).toEqual({
    items: [
      {
        pr: { repo: { ...BILLING, projectId: 42 }, number: 7 },
        state: "open",
        title: "MR 7",
        branch: "topic",
        base: "main",
        author: "dev",
        head: sha("topic-1"),
        checks: "pending",
      },
    ],
  });

  expect((await host.niwa.call(forgePrList, { includePipelines: true })).items).toEqual([
    {
      pr: { repo: { ...BILLING, projectId: 42 }, number: 7 },
      state: "open",
      title: "MR 7",
      branch: "topic",
      base: "main",
      author: "dev",
      head: sha("topic-1"),
      checks: "pending",
      pipelines: [{ pipeline: head.id, kind: "head", state: "running", sourceSha: sha("topic-1") }],
      pipelinesTotal: 1,
    },
  ]);

  head.status = "success";
  await syncAll(host);
  const [listed] = (await host.niwa.call(forgePrList, { includePipelines: true })).items;
  expect(listed?.checks).toBe("green");
  expect(listed?.pipelines).toEqual([expect.objectContaining({ pipeline: head.id, state: "success" })]);
});

test("a merge result is listed with the pair of commits it was made of, newest pipeline first", async () => {
  const host = await watched();
  openMr(host);
  const first = host.server.pipeline(host.billing, { sha: sha("topic-1"), ref: "refs/merge-requests/7/head", source: "merge_request_event" });
  const mergeSha = sha("merge-result-1");
  host.billing.commits.set(mergeSha, [sha("main-1"), sha("topic-1")]);
  const second = host.server.pipeline(host.billing, { sha: mergeSha, ref: "refs/merge-requests/7/merge", source: "merge_request_event" });
  await syncAll(host);
  const [listed] = (await host.niwa.call(forgePrList, { includePipelines: true })).items;
  expect(listed?.pipelines?.map((one) => one.pipeline)).toEqual([second.id, first.id]);
  expect(listed?.pipelinesTotal).toBe(2);
  expect(listed?.pipelines?.[0]).toEqual({ pipeline: second.id, kind: "merge-result", state: "running", sourceSha: sha("topic-1"), targetSha: sha("main-1"), mergeSha });
});

test("a pipeline of no pull request is not listed under one, and includePipelines caps recent pipelines with pipelinesTotal", async () => {
  const host = await watched();
  openMr(host);
  host.server.pipeline(host.billing, { sha: sha("main-1"), ref: "main", source: "push" });
  const total = PIPELINES_SHOWN + 3;
  const made = Array.from({ length: total }, (_, at) =>
    host.server.pipeline(host.billing, { sha: sha("topic-1"), ref: "refs/merge-requests/7/head", source: "merge_request_event", status: at % 2 === 0 ? "success" : "failed" }),
  );
  await syncAll(host);
  const [listed] = (await host.niwa.call(forgePrList, { includePipelines: true })).items;
  expect(listed?.pipelines).toHaveLength(PIPELINES_SHOWN);
  expect(listed?.pipelinesTotal).toBe(total);
  expect(listed?.pipelines?.[0]?.pipeline).toBe(made.at(-1)?.id);
});

test("a title, a base and a draft flag that changed are read as they stand now", async () => {
  const host = await watched();
  const mr = openMr(host);
  await syncAll(host);
  Object.assign(mr, { title: "Draft: rework", target_branch: "release", draft: true });
  await syncAll(host);
  const [listed] = (await host.niwa.call(forgePrList, {})).items;
  expect(listed).toMatchObject({ title: "Draft: rework", base: "release", draft: true, state: "open" });
});

test("default state is open; allStates lists open first then latest changed; state + allStates conflict is rejected", async () => {
  const host = await watched();
  openMr(host, 7);
  openMr(host, 8, "topic-8");
  openMr(host, 3, "topic-3", host.payroll);
  await syncAll(host);
  Object.assign(host.billing.mrs.get(7)!, { state: "merged", merge_commit_sha: sha("merge-7") });
  host.server.event(host.billing, { action_name: "accepted", target_type: "MergeRequest", target_iid: 7 });
  await syncAll(host);

  expect((await host.niwa.call(forgePrList, {})).items.map((one) => [one.pr.repo.path, one.pr.number, one.state])).toEqual([
    ["acme/payroll", 3, "open"],
    ["acme/billing", 8, "open"],
  ]);
  const all = (await host.niwa.call(forgePrList, { allStates: true })).items.map((one) => [one.pr.repo.path, one.pr.number, one.state]);
  expect(all).toEqual([
    ["acme/payroll", 3, "open"],
    ["acme/billing", 8, "open"],
    ["acme/billing", 7, "merged"],
  ]);
  expect((await host.niwa.call(forgePrList, { repo: BILLING, allStates: true })).items.map((one) => one.pr.number)).toEqual([8, 7]);
  expect((await host.niwa.call(forgePrList, { state: "merged" })).items.map((one) => one.pr.number)).toEqual([7]);
  expect((await host.niwa.call(forgePrList, { repo: PAYROLL, state: "merged" })).items).toEqual([]);
  await expect(host.niwa.call(forgePrList, { state: "open", allStates: true })).rejects.toThrow();
});

test("a pull request closed without a merge is listed under state: closed and allStates", async () => {
  const host = await watched();
  openMr(host);
  host.server.event(host.billing, { action_name: "opened", target_type: "MergeRequest", target_iid: 7 });
  await syncAll(host);
  host.billing.mrs.get(7)!.state = "closed";
  host.server.event(host.billing, { action_name: "closed", target_type: "MergeRequest", target_iid: 7 });
  await syncAll(host);
  expect((await host.niwa.call(forgePrList, {})).items).toEqual([]);
  expect((await host.niwa.call(forgePrList, { state: "closed" })).items.map((one) => one.state)).toEqual(["closed"]);
  expect((await host.niwa.call(forgePrList, { allStates: true })).items.map((one) => one.state)).toEqual(["closed"]);
});

test("forge.pr.list paginates with default limit 10, cursor lookahead, and rejects invalid limits or mismatched cursors", async () => {
  const host = await watched();
  for (let i = 1; i <= 12; i += 1) {
    openMr(host, i, `topic-${String(i)}`);
  }
  await syncAll(host);

  const page1 = await host.niwa.call(forgePrList, {});
  expect(page1.items).toHaveLength(10);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).toBeDefined();

  const page2 = await host.niwa.call(forgePrList, { cursor: page1.nextCursor });
  expect(page2.items).toHaveLength(2);
  expect(page2.hasMore).toBeUndefined();
  expect(page2.nextCursor).toBeUndefined();

  const seenNumbers = [...page1.items, ...page2.items].map((one) => one.pr.number).sort((a, b) => a - b);
  expect(seenNumbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

  // Mismatched filter cursor is rejected.
  await expect(host.niwa.call(forgePrList, { allStates: true, cursor: page1.nextCursor })).rejects.toThrow(/cursor/i);
  // Strict limit bounds.
  expect(forgePrList.input.safeParse({ limit: 0 }).success).toBe(false);
  expect(forgePrList.input.safeParse({ limit: -1 }).success).toBe(false);
  expect(forgePrList.input.safeParse({ limit: 1.5 }).success).toBe(false);
  expect(forgePrList.input.safeParse({ limit: 101 }).success).toBe(false);
});
