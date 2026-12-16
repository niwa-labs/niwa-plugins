import { describe, expect, test } from "bun:test";

import {
  TIER2_LIMITS,
  TIER3_LIMITS,
  buildTier2Context,
  buildTier3Context,
  clipHeadTail,
  clipWithPointer,
  extractHistoryFromSessionRead,
} from "../src/context.ts";
import type { SessionHistorySnapshot } from "../src/context.ts";

describe("telescopic context builder & no silent truncation", () => {
  test("clipHeadTail preserves exact head+tail lengths and emits totalChars + readHint when exceeded", () => {
    const short = "git status";
    const resShort = clipHeadTail(short, 2000, 1200, 600, 'read full via session.read({ session: "s-1", mode: "full" })');
    expect(resShort.truncated).toBe(false);
    expect(resShort.text).toBe(short);
    expect(resShort.totalChars).toBe(short.length);

    const long = `${"A".repeat(1200)}${"M".repeat(2500)}${"Z".repeat(600)}`;
    const hint = 'read full via session.read({ session: "s-1", mode: "full" })';
    const resLong = clipHeadTail(long, TIER2_LIMITS.commandMaxChars, TIER2_LIMITS.commandHeadChars, TIER2_LIMITS.commandTailChars, hint);
    expect(resLong.truncated).toBe(true);
    expect(resLong.totalChars).toBe(long.length);
    expect(resLong.readHint).toBe(hint);
    expect(resLong.text.startsWith("A".repeat(1200))).toBe(true);
    expect(resLong.text.endsWith("Z".repeat(600))).toBe(true);
    expect(resLong.text).toContain(`omitted 2500 of ${long.length} chars`);
    expect(resLong.text).toContain("session.read");
  });

  test("clipWithPointer always includes exact totalChars and retrieval pointer", () => {
    const text = "x".repeat(500);
    const hint = 'read full via session.read({ session: "s-abc", mode: "full" })';
    const clipped = clipWithPointer(text, 200, hint);
    expect(clipped.truncated).toBe(true);
    expect(clipped.totalChars).toBe(500);
    expect(clipped.readHint).toBe(hint);
    expect(clipped.text).toContain("of 500 chars");
    expect(clipped.text).toContain("session.read");
  });

  test("buildTier2Context enforces TIER2_LIMITS and carries retrieval pointers on every clipped field", () => {
    const steps = Array.from({ length: 15 }, (_, idx) => ({
      tool: "Bash",
      command: `cmd-${idx} ${"c".repeat(800)}`,
      result: `res-${idx} ${"r".repeat(500)}`,
      status: "done",
      locator: `loc-${idx}`,
    }));

    const history: SessionHistorySnapshot = {
      firstUserTask: `Task: ${"t".repeat(1800)}`,
      latestUserMessage: "Latest message",
      steps,
    };

    const ctx = buildTier2Context({
      requestId: "req-123456",
      session: "claude sess-1",
      tool: "Bash",
      kind: "execute",
      command: "b".repeat(3500),
      cwd: "/work/proj",
      worktreeRoot: "/work/proj",
      tier1Reasons: ["custom script"],
      canonicalCommands: ["bun run custom"],
      history,
    });

    expect(ctx.command.truncated).toBe(true);
    expect(ctx.command.totalChars).toBe(3500);
    expect(ctx.command.text).toContain("of 3500 chars");
    expect(ctx.command.text).toContain("session.read");

    expect(ctx.userTask?.truncated).toBe(true);
    expect(ctx.userTask?.totalChars).toBe(1806);
    expect(ctx.userTask?.text).toContain("of 1806 chars");
    expect(ctx.userTask?.text).toContain("session.read");

    expect(ctx.recentSteps).toHaveLength(TIER2_LIMITS.recentSteps);
    expect(ctx.olderSteps).toHaveLength(TIER2_LIMITS.olderSteps);
    expect(ctx.omittedStepsCount).toBe(15 - TIER2_LIMITS.recentSteps - TIER2_LIMITS.olderSteps);

    for (const step of ctx.recentSteps) {
      expect(step.commandTruncated).toBe(true);
      expect(step.command).toContain(`of ${step.commandTotalChars} chars`);
      expect(step.command).toContain("session.read");
      expect(step.resultTruncated).toBe(true);
      expect(step.result).toContain(`of ${step.resultTotalChars} chars`);
      expect(step.result).toContain("session.read");
    }

    for (const old of ctx.olderSteps) {
      expect(old.truncated).toBe(true);
      expect(old.text).toContain(`of ${old.totalChars} chars`);
      expect(old.text).toContain("session.read");
    }
  });

  test("buildTier3Context provides wider window with both firstUserTask and latestUserMessage", () => {
    const steps = Array.from({ length: 20 }, (_, idx) => ({
      tool: "Bash",
      command: `cmd-${idx} ${"c".repeat(1500)}`,
      result: `res-${idx} ${"r".repeat(900)}`,
      status: "done",
    }));

    const ctx = buildTier3Context({
      requestId: "req-999999",
      session: "codex sess-9",
      tool: "Bash",
      kind: "execute",
      command: "k".repeat(8000),
      cwd: "/work/proj",
      worktreeRoot: "/work/proj",
      tier1Decision: "high-risk",
      tier1Reasons: ["destructive rm -rf"],
      canonicalCommands: ["rm -rf dist"],
      history: {
        firstUserTask: "Original task: rebuild workspace artifacts cleanly.",
        latestUserMessage: "Go ahead and clear the stale dist folder before rebuilding.",
        steps,
      },
    });

    expect(ctx.command.truncated).toBe(true);
    expect(ctx.command.totalChars).toBe(8000);
    expect(ctx.command.text).toContain("of 8000 chars");
    expect(ctx.command.text).toContain("session.read");
    expect(ctx.firstUserTask?.text).toBe("Original task: rebuild workspace artifacts cleanly.");
    expect(ctx.latestUserMessage?.text).toBe("Go ahead and clear the stale dist folder before rebuilding.");
    expect(ctx.recentSteps).toHaveLength(TIER3_LIMITS.recentSteps);
    expect(ctx.olderSteps).toHaveLength(TIER3_LIMITS.olderSteps);
    expect(ctx.omittedStepsCount).toBe(20 - TIER3_LIMITS.recentSteps - TIER3_LIMITS.olderSteps);
  });

  test("extractHistoryFromSessionRead parses digest mode entries", () => {
    const snap = extractHistoryFromSessionRead({
      digest: {
        view: {
          mode: "digest",
          entries: [
            { kind: "user", text: "Fix the failing unit test" },
            {
              kind: "tool",
              callId: "c1",
              category: "shell",
              name: "Bash",
              args: "bun test",
              status: "failed",
              result: "1 test failed",
            },
            { kind: "user", text: "Now run the formatter" },
          ],
        },
        next: null,
        upto: null,
        omitted: 2,
        restarted: false,
      },
    });

    expect(snap.firstUserTask).toBe("Fix the failing unit test");
    expect(snap.latestUserMessage).toBe("Now run the formatter");
    expect(snap.steps).toEqual([
      { tool: "Bash", command: "bun test", status: "failed", result: "1 test failed" },
    ]);
    expect(snap.omittedEarlierSteps).toBe(2);
  });
});
