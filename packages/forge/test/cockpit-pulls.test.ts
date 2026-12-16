// The forge UI helpers: PR naming, grouping, merge cancellation, and failed-check discuss drafts.

import { expect, test } from "bun:test";

import { formatTarget } from "@niwa-labs/niwa/surface/contract";

import type { ObservedPr, PendingMerge, PrPipeline } from "../src/actions.ts";
import type { PrRef } from "../src/record-types.ts";
import {
  armedBy,
  byRepo,
  cancelInput,
  failedCheckDiscussDraft,
  fetchAllPages,
  isDraft,
  parseRepoString,
  pipelineText,
  pipelinesOfPr,
  prKey,
  prLabel,
  prListInput,
  repoLabel,
} from "../src/ui/pulls.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);

const ref = (path: string, projectId: number, number: number): PrRef => ({ repo: { host: "gitlab.example.com", path, projectId }, number });

const entry = (pr: PrRef): ObservedPr => ({ pr, state: "open", title: "t", branch: "topic", base: "main", checks: "none" });

const pending = (pr: PrRef, action = "forge.pr.merge.cancel"): PendingMerge => ({
  pr,
  mode: "auto-merge",
  externalId: `${pr.repo.host}/${pr.repo.path}!${String(pr.number)}`,
  expectHead: A,
  cancel: { action, input: { repo: { host: pr.repo.host, path: pr.repo.path }, number: pr.number } },
});

test("a pull request is named as the server names it", () => {
  expect(prLabel(ref("acme/billing", 42, 7))).toBe("acme/billing!7");
  expect(repoLabel({ host: "gitlab.example.com", path: "acme/billing" })).toBe("gitlab.example.com/acme/billing");
  expect(parseRepoString("gitlab.example.com/acme/billing")).toEqual({ host: "gitlab.example.com", path: "acme/billing" });
  expect(parseRepoString("invalid")).toBeNull();
});

test("a renamed project keeps its pull requests apart from another project's of the same number", () => {
  expect(prKey(ref("acme/billing", 42, 7))).toBe(prKey(ref("acme/invoicing", 42, 7)));
  expect(prKey(ref("acme/billing", 42, 7))).not.toBe(prKey(ref("acme/billing", 43, 7)));
});

test("a pipeline is told by its number, what it ran on, and for a merge result the pair of commits", () => {
  const head: PrPipeline = { pipeline: 5, kind: "head", state: "running", sourceSha: A };
  expect(pipelineText(head)).toBe("#5 head aaaaaaaa");
  expect(pipelineText({ pipeline: 6, kind: "merge-result", state: "success", sourceSha: A, targetSha: B, mergeSha: A })).toBe("#6 merge-result aaaaaaaa → bbbbbbbb");
  expect(pipelineText({ pipeline: 7, kind: "train", state: "success", sourceSha: A, targetSha: B })).toBe("#7 merge-train aaaaaaaa → bbbbbbbb");
});

test("pull requests are grouped by project and keep the order they came in", () => {
  const groups = byRepo([entry(ref("acme/billing", 42, 9)), entry(ref("acme/payroll", 43, 1)), entry(ref("acme/billing", 42, 7))]);
  expect(groups.map((group) => [group.repo.path, group.prs.map((one) => one.pr.number)])).toEqual([
    ["acme/billing", [9, 7]],
    ["acme/payroll", [1]],
  ]);
});

test("the merges the server holds are found by the pull request they are for", () => {
  const held = pending(ref("acme/billing", 42, 7));
  const map = armedBy([held]);
  expect(map.get(prKey(ref("acme/billing", 42, 7)))).toBe(held);
  expect(map.get(prKey(ref("acme/billing", 42, 8)))).toBeUndefined();
});

test("a merge is called off with the host's own input, and only through the action the page knows", () => {
  expect(cancelInput(pending(ref("acme/billing", 42, 7)))).toEqual({ repo: { host: "gitlab.example.com", path: "acme/billing" }, number: 7 });
  expect(cancelInput(pending(ref("acme/billing", 42, 7), "forge.pr.merge.dequeue"))).toBeUndefined();
});

test("PR filter builds valid paginated requests with includePipelines and handles omitted draft/pipelines", () => {
  expect(prListInput("open", 20)).toEqual({ state: "open", includePipelines: true, limit: 20 });
  expect(prListInput("all", 20, "cur-1")).toEqual({ allStates: true, includePipelines: true, limit: 20, cursor: "cur-1" });
  expect(prListInput("merged", 10)).toEqual({ state: "merged", includePipelines: true, limit: 10 });
  expect(isDraft(entry(ref("acme/billing", 42, 7)))).toBe(false);
  expect(isDraft({ ...entry(ref("acme/billing", 42, 7)), draft: true })).toBe(true);
  expect(pipelinesOfPr(entry(ref("acme/billing", 42, 7)))).toEqual([]);
});

test("failedCheckDiscussDraft targets the PR checks section with head and job metadata", () => {
  const draft = failedCheckDiscussDraft({
    repo: "gitlab.example.com/acme/billing",
    number: 7,
    head: A,
    pipeline: 88,
    job: { job: 901, name: "unit-tests", stage: "test", state: "failed" },
  });
  expect(draft.target).toBeDefined();
  expect(formatTarget(draft.target!)).toBe("niwa://entity/pr/gitlab.example.com%2Facme%2Fbilling/7?section=checks");
  expect(draft.refs).toEqual([{ kind: "pr", repo: "gitlab.example.com/acme/billing", number: 7 }]);
  expect(draft.text).toContain("unit-tests");
  expect(draft.text).toContain(A);
});

test("fetchAllPages walks cursor pages until nextCursor is absent", async () => {
  const seenCursors: Array<string | undefined> = [];
  const pages: Record<string, { items: number[]; nextCursor?: string }> = {
    first: { items: [1, 2], nextCursor: "p2" },
    p2: { items: [3, 4], nextCursor: "p3" },
    p3: { items: [5] },
  };
  const all = await fetchAllPages(async (cursor) => {
    seenCursors.push(cursor);
    return pages[cursor ?? "first"]!;
  });
  expect(all).toEqual([1, 2, 3, 4, 5]);
  expect(seenCursors).toEqual([undefined, "p2", "p3"]);
});
