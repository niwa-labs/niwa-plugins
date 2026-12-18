import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  Scoreboard,
  diffScoreboards,
  live,
  renderScoreboardJson,
  renderScoreboardMarkdown,
} from "@niwa-labs/niwa/testing";

import {
  TIMELINE_CHECK_IDS,
  createOfflineObserverBinding,
  describeChecks,
  evaluateHybridProbeChecks,
  failingChecks,
  runHybridObserverProbe,
  runTimelineSuite,
} from "./timeline-support.ts";
import type { OfflineObserverBinding, SuiteRun } from "./timeline-support.ts";

let offlineWorking: OfflineObserverBinding;
let offlineHoldout: OfflineObserverBinding;
let hybridWorking: SuiteRun;
let hybridHoldout: SuiteRun;

beforeAll(async () => {
  offlineWorking = createOfflineObserverBinding("working", "offline-observer-working");
  offlineHoldout = createOfflineObserverBinding("holdout", "offline-observer-holdout");
  hybridWorking = await runTimelineSuite("working", { observerBinding: offlineWorking.binding });
  hybridHoldout = await runTimelineSuite("holdout", { observerBinding: offlineHoldout.binding });
}, 300_000);

afterAll(async () => {
  await offlineWorking?.harness.dispose();
  await offlineHoldout?.harness.dispose();
});

describe("Continuity hybrid observer timeline", () => {
  test("missing injected observer binding fails with an actionable error", async () => {
    await expect(runHybridObserverProbe()).rejects.toThrow(/missing injected observer binding/i);
    await expect(runHybridObserverProbe({})).rejects.toThrow(/timeline\/README\.md/);
    await expect(runHybridObserverProbe({})).rejects.toThrow(/ncode/);
  });

  test("live invocation requires explicit NIWA_LIVE=1 and an injected binding", async () => {
    await expect(runTimelineSuite("working", { live: true })).rejects.toThrow(/missing injected observer binding/i);
    const guard = createOfflineObserverBinding("working", "guard-observer");
    try {
      await expect(runTimelineSuite("working", { observerBinding: guard.binding, live: true })).rejects.toThrow(
        /NIWA_LIVE=1/,
      );
    } finally {
      await guard.harness.dispose();
    }
  });

  test("an injected observer binding is adapted to the observer role and actually invoked (single-turn smoke)", async () => {
    const offline = createOfflineObserverBinding("working", "offline-observer-src");
    try {
      const observation = await runHybridObserverProbe({ observerBinding: offline.binding });
      const checks = evaluateHybridProbeChecks(observation);
      const failed = checks.filter((item) => !item.passed);
      if (failed.length > 0) {
        throw new Error(
          `hybrid observer probe checks failed:\n${failed.map((item) => `${item.id}: ${item.detail}`).join("\n")}`,
        );
      }
      // The inner binding keeps its own installation id; the router maps it to the observer role.
      expect(String(offline.harness.instance.id)).toBe("offline-observer-src");
      expect(observation.observerSessionRefs.length).toBeGreaterThanOrEqual(1);
      expect(observation.observerSessionRefs.every((ref) => ref.startsWith("observer "))).toBe(true);
      // Observer invocation is proven by the deterministic observer actor having played the turns.
      expect(offline.tracker.calls).toBeGreaterThanOrEqual(1);
      expect(offline.tracker.efforts.every((effort) => effort === "low")).toBe(true);
      expect(observation.capsulePath).toBe("observer");
      expect(observation.capsuleQuality).toBe("verified");
      expect(observation.capsuleExtractor ?? "").toStartWith("continuity-niwa-observer-v1:");
    } finally {
      await offline.harness.dispose();
    }
  }, 60_000);

  test("injected offline observer runs the full working workday and scores every invariant", () => {
    const failed = failingChecks(hybridWorking);
    if (failed.length > 0) {
      throw new Error(`hybrid working timeline checks failed:\n${describeChecks(failed)}`);
    }
    expect(hybridWorking.mode).toBe("hybrid");
    expect(hybridWorking.scoreboard.label).toBe("continuity-timeline-working-hybrid");
    expect(hybridWorking.checks.map((item) => item.id).sort()).toEqual([...TIMELINE_CHECK_IDS].sort());
    expect(hybridWorking.scoreboard.cases().every((item) => item.outcome === "pass")).toBe(true);
    expect(hybridWorking.observation.observerStarts.length).toBeGreaterThanOrEqual(1);
    expect(hybridWorking.observation.observerStarts.every((start) => start.effort === "low")).toBe(true);
    expect(hybridWorking.observation.observerSessionRefs.length).toBeGreaterThanOrEqual(1);
    expect(hybridWorking.observation.observerSessionRefs.every((ref) => ref.startsWith("observer "))).toBe(true);
    // Offline injected binding proof: inner actor played the observer role under the observer name.
    expect(String(offlineWorking.harness.instance.id)).toBe("offline-observer-working");
    expect(offlineWorking.tracker.calls).toBeGreaterThanOrEqual(1);
    expect(offlineWorking.tracker.efforts.every((effort) => effort === "low")).toBe(true);
    const mainCapsules = hybridWorking.observation.capsules.filter((capsule) => {
      const source = hybridWorking.observation.sources.find((row) => row.id === capsule.sourceId);
      return source?.installation === "main" && source.nativeId === "main-session-1";
    });
    expect(mainCapsules.length).toBeGreaterThanOrEqual(3);
    expect(
      mainCapsules.every(
        (capsule) => capsule.path === "observer" && capsule.extractor.startsWith("continuity-niwa-observer-v1:"),
      ),
    ).toBe(true);
  });

  test("injected offline observer runs the full holdout workday with high observer effort", () => {
    const failed = failingChecks(hybridHoldout);
    if (failed.length > 0) {
      throw new Error(`hybrid holdout timeline checks failed:\n${describeChecks(failed)}`);
    }
    expect(hybridHoldout.mode).toBe("hybrid");
    expect(hybridHoldout.scoreboard.label).toBe("continuity-timeline-holdout-hybrid");
    expect(hybridHoldout.checks.map((item) => item.id).sort()).toEqual([...TIMELINE_CHECK_IDS].sort());
    expect(hybridHoldout.scoreboard.cases().every((item) => item.outcome === "pass")).toBe(true);
    expect(hybridHoldout.observation.observerStarts.length).toBeGreaterThanOrEqual(1);
    expect(hybridHoldout.observation.observerStarts.every((start) => start.effort === "high")).toBe(true);
    expect(hybridHoldout.observation.observerSessionRefs.length).toBeGreaterThanOrEqual(1);
    expect(String(offlineHoldout.harness.instance.id)).toBe("offline-observer-holdout");
    expect(offlineHoldout.tracker.calls).toBeGreaterThanOrEqual(1);
    expect(offlineHoldout.tracker.efforts.every((effort) => effort === "high")).toBe(true);
  });

  test("hybrid scoreboards record every case and diff cleanly against an identical pass baseline", () => {
    const board = new Scoreboard({ label: "timeline-hybrid" });
    for (const run of [hybridWorking, hybridHoldout]) {
      for (const item of run.scoreboard.cases()) {
        board.record(item.id, item.suite, item.outcome === "pass", item.detail);
      }
    }
    const snapshot = board.snapshot();
    expect(snapshot.cases.length).toBe(TIMELINE_CHECK_IDS.length * 2);
    const baseline = new Scoreboard({ label: "timeline-hybrid-baseline" });
    for (const item of snapshot.cases) baseline.pass(item.id, item.suite);
    const diff = diffScoreboards(baseline.snapshot(), snapshot);
    expect(diff.verdict.ok).toBe(true);
    expect(diff.verdict.reasons).toEqual([]);
    expect(diff.counts.unchanged).toBe(TIMELINE_CHECK_IDS.length * 2);
    const json = renderScoreboardJson(diff);
    expect(renderScoreboardJson(diff)).toBe(json);
    expect(renderScoreboardMarkdown(diff)).toContain("Verdict: PASS");
    const parsed = JSON.parse(json) as { readonly verdict: { readonly ok: boolean } };
    expect(parsed.verdict.ok).toBe(true);
  });

  test.skipIf(live)("hybrid live mode is opt-in and stays off without NIWA_LIVE=1", () => {
    expect(live).toBe(false);
  });

  test.skipIf(!live)("live opt-in without an injected observer binding fails with an actionable error", async () => {
    await expect(runHybridObserverProbe({})).rejects.toThrow(/timeline\/README\.md/);
    await expect(runTimelineSuite("working", { live: true })).rejects.toThrow(/missing injected observer binding/i);
  });
});
