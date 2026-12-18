import { beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";

import {
  Scoreboard,
  diffScoreboards,
  renderScoreboardJson,
  renderScoreboardMarkdown,
} from "@niwa-labs/niwa/testing";
import type { ScoreboardCase, ScoreboardSnapshot } from "@niwa-labs/niwa/testing";

import {
  TIMELINE_CHECK_IDS,
  describeChecks,
  failingChecks,
  runTimelineSuite,
} from "./timeline-support.ts";
import type { SuiteRun } from "./timeline-support.ts";

let working: SuiteRun;
let holdout: SuiteRun;

function combinedSnapshot(runs: readonly SuiteRun[], label: string): ScoreboardSnapshot {
  const board = new Scoreboard({ label });
  for (const run of runs) {
    for (const item of run.scoreboard.cases()) {
      board.record(item.id, item.suite, item.outcome === "pass", item.detail);
    }
  }
  return board.snapshot();
}

beforeAll(async () => {
  working = await runTimelineSuite("working");
  holdout = await runTimelineSuite("holdout");
}, 180_000);

describe("Continuity timeline verification", () => {
  test("working deterministic timeline passes every invariant on the real plugin", () => {
    const failed = failingChecks(working);
    if (failed.length > 0) {
      throw new Error(`working timeline checks failed:\n${describeChecks(failed)}`);
    }
    expect(working.observation.kind).toBe("working");
    expect(working.observation.childCount).toBe(12);
    expect(working.observation.sessions.filter((entry) => entry.installation === "main").length).toBe(13);
    expect(working.checks.map((item) => item.id).sort()).toEqual([...TIMELINE_CHECK_IDS].sort());
    expect(working.scoreboard.cases().every((item) => item.outcome === "pass")).toBe(true);
  }, 120_000);

  test("holdout deterministic timeline passes every invariant on the real plugin", () => {
    const failed = failingChecks(holdout);
    if (failed.length > 0) {
      throw new Error(`holdout timeline checks failed:\n${describeChecks(failed)}`);
    }
    expect(holdout.observation.kind).toBe("holdout");
    expect(holdout.observation.childCount).toBe(12);
    expect(holdout.observation.sessions.filter((entry) => entry.installation === "main").length).toBe(13);
    expect(holdout.scoreboard.cases().every((item) => item.outcome === "pass")).toBe(true);
  }, 120_000);

  test("working and holdout scoreboards record all checks with stable details", () => {
    for (const run of [working, holdout]) {
      const cases = run.scoreboard.cases();
      expect(cases.map((item) => item.id)).toEqual([...TIMELINE_CHECK_IDS].sort());
      expect(cases.every((item) => item.suite === run.suite)).toBe(true);
      expect(cases.every((item) => typeof item.detail === "string" && item.detail.length > 0)).toBe(true);
      for (const item of cases) {
        expect(item.detail ?? "").not.toContain(tmpdir());
        expect(item.detail ?? "").not.toContain("wt-");
      }
      const reversed = new Scoreboard({ label: run.scoreboard.label });
      for (const item of [...cases].reverse()) {
        reversed.record(item.id, item.suite, item.outcome === "pass", item.detail);
      }
      expect(reversed.snapshot()).toEqual(run.scoreboard.snapshot());
    }
  });

  test("combined scoreboard diff is strict, stable, and rejects regressions, removals, and new failures", () => {
    const actual = combinedSnapshot([working, holdout], "timeline-actual");
    expect(actual.cases.length).toBe(TIMELINE_CHECK_IDS.length * 2);
    expect(actual.cases.filter((item) => item.suite === "working").length).toBe(TIMELINE_CHECK_IDS.length);
    expect(actual.cases.filter((item) => item.suite === "holdout").length).toBe(TIMELINE_CHECK_IDS.length);
    expect(actual.cases.every((item) => item.outcome === "pass")).toBe(true);

    const baseline = new Scoreboard({ label: "timeline-baseline" });
    for (const item of actual.cases) baseline.pass(item.id, item.suite);
    const baselineSnapshot = baseline.snapshot();

    const clean = diffScoreboards(baselineSnapshot, actual);
    expect(clean.verdict.ok).toBe(true);
    expect(clean.verdict.reasons).toEqual([]);
    expect(clean.counts).toEqual({
      regressed: 0,
      improved: 0,
      added: 0,
      removed: 0,
      unchanged: TIMELINE_CHECK_IDS.length * 2,
    });

    const json = renderScoreboardJson(clean);
    const markdown = renderScoreboardMarkdown(clean);
    expect(renderScoreboardJson(clean)).toBe(json);
    expect(renderScoreboardMarkdown(clean)).toBe(markdown);
    const parsed = JSON.parse(json) as {
      readonly verdict: { readonly ok: boolean; readonly reasons: readonly string[] };
      readonly counts: { readonly unchanged: number };
      readonly cases: ReadonlyArray<{ readonly suite: string; readonly id: string }>;
    };
    expect(parsed.verdict.ok).toBe(true);
    expect(parsed.verdict.reasons).toEqual([]);
    expect(parsed.counts.unchanged).toBe(TIMELINE_CHECK_IDS.length * 2);
    expect(markdown).toContain("Verdict: PASS");
    expect(json).not.toContain(tmpdir());
    expect(markdown).not.toContain(tmpdir());
    const firstSuiteOrder = parsed.cases.map((item) => item.suite);
    expect(firstSuiteOrder.lastIndexOf("working")).toBeLessThan(firstSuiteOrder.indexOf("holdout"));

    const regressedCases: ScoreboardCase[] = actual.cases.map((item, index) =>
      index === 0 ? { ...item, outcome: "fail" } : item,
    );
    const regressed = diffScoreboards(actual, { label: "regressed", cases: regressedCases });
    expect(regressed.verdict.ok).toBe(false);
    expect(regressed.counts.regressed).toBe(1);
    expect(regressed.verdict.reasons[0]).toContain("regressed: working/");

    const removed = diffScoreboards(baselineSnapshot, {
      label: "removed",
      cases: actual.cases.slice(1),
    });
    expect(removed.verdict.ok).toBe(false);
    expect(removed.counts.removed).toBe(1);
    expect(removed.verdict.reasons[0]).toContain("removed: working/");

    const addedFailure = diffScoreboards(baselineSnapshot, {
      label: "added-failure",
      cases: [
        ...actual.cases,
        { id: "extra-regression-probe", suite: "holdout", outcome: "fail", detail: "synthetic" },
      ],
    });
    expect(addedFailure.verdict.ok).toBe(false);
    expect(addedFailure.verdict.addedFailures.length).toBe(1);
    expect(addedFailure.verdict.reasons[0]).toContain("added failure: holdout/extra-regression-probe");
  });
});
