/**
 * Data-calibrated telescopic context builders for Tier 2 (Decision Engine) and
 * Tier 3 (Strong Reviewer).
 *
 * Enforces Niwa's "No silent truncation" invariant: every clipped command,
 * user prompt, or historical tool step emits exact `totalChars` AND an
 * explicit `readHint` retrieval pointer (e.g. `session.read` or `request.get`).
 */

import type { z } from "zod";
import type { sessionRead } from "@niwa-labs/niwa/sessions/records";

export const TIER2_LIMITS = {
  commandMaxChars: 2000,
  commandHeadChars: 1200,
  commandTailChars: 600,
  recentSteps: 3,
  recentCommandMaxChars: 600,
  recentResultMaxChars: 300,
  olderSteps: 7,
  olderSummaryMaxChars: 160,
  userTaskMaxChars: 1200,
} as const;

export const TIER3_LIMITS = {
  commandMaxChars: 6000,
  commandHeadChars: 3600,
  commandTailChars: 1800,
  userPromptMaxChars: 4000,
  recentSteps: 5,
  recentCommandMaxChars: 1200,
  recentResultMaxChars: 600,
  olderSteps: 10,
  olderSummaryMaxChars: 200,
} as const;

export interface ClippedText {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalChars: number;
  readonly readHint?: string;
}

export interface SessionHistoryStep {
  readonly tool: string;
  readonly command: string;
  readonly result?: string;
  readonly status: string;
  readonly locator?: string;
}

export interface SessionHistorySnapshot {
  readonly firstUserTask?: string;
  readonly latestUserMessage?: string;
  readonly steps: readonly SessionHistoryStep[];
  readonly omittedEarlierSteps?: number;
  readonly unavailableReason?: string;
}

export interface Tier2Step {
  readonly tool: string;
  readonly command: string;
  readonly commandTotalChars: number;
  readonly commandTruncated: boolean;
  readonly result: string | null;
  readonly resultTotalChars: number;
  readonly resultTruncated: boolean;
  readonly status: string;
  readonly readHint?: string;
}

export interface Tier2Context {
  readonly requestId: string;
  readonly session?: string;
  readonly tool: string;
  readonly kind: string;
  readonly command: ClippedText;
  readonly cwd: string;
  readonly worktreeRoot: string;
  readonly tier1Reasons: readonly string[];
  readonly canonicalCommands: readonly string[];
  readonly userTask: ClippedText | null;
  readonly recentSteps: readonly Tier2Step[];
  readonly olderSteps: readonly ClippedText[];
  readonly omittedStepsCount: number;
  readonly readHint: string;
}

export interface Tier3Context {
  readonly requestId: string;
  readonly session?: string;
  readonly tool: string;
  readonly kind: string;
  readonly command: ClippedText;
  readonly cwd: string;
  readonly worktreeRoot: string;
  readonly tier1Decision: "gray" | "high-risk";
  readonly tier1Reasons: readonly string[];
  readonly tier2Note?: string;
  readonly canonicalCommands: readonly string[];
  readonly firstUserTask: ClippedText | null;
  readonly latestUserMessage: ClippedText | null;
  readonly recentSteps: readonly Tier2Step[];
  readonly olderSteps: readonly ClippedText[];
  readonly omittedStepsCount: number;
  readonly readHint: string;
}

/** Build an explicit retrieval pointer for full session or request content. */
export function buildReadHint(opts: {
  readonly session?: string;
  readonly requestId?: string;
  readonly locator?: string;
}): string {
  if (opts.session && opts.locator) {
    return `read full via session.read({ session: ${JSON.stringify(opts.session)}, atLocator: ${JSON.stringify(opts.locator)} })`;
  }
  if (opts.session) {
    return `read full via session.read({ session: ${JSON.stringify(opts.session)}, mode: "full" })`;
  }
  if (opts.requestId) {
    return `read full via request.get({ id: ${JSON.stringify(opts.requestId)}, detail: "full" })`;
  }
  return "read full via session.read({ mode: \"full\" })";
}

/**
 * Clip text with head+tail preservation and an explicit `totalChars` +
 * `readHint` marker. Never silently drops content.
 */
export function clipHeadTail(
  text: string,
  maxChars: number,
  headChars: number,
  tailChars: number,
  readHint: string,
): ClippedText {
  const totalChars = text.length;
  if (totalChars <= maxChars) {
    return { text, truncated: false, totalChars };
  }
  const safeHead = Math.min(headChars, Math.max(1, Math.floor(totalChars / 2)));
  const safeTail = Math.min(tailChars, Math.max(0, totalChars - safeHead));
  const omitted = Math.max(0, totalChars - safeHead - safeTail);
  const head = text.slice(0, safeHead);
  const tail = safeTail > 0 ? text.slice(totalChars - safeTail) : "";
  const marker = `\n[… omitted ${omitted} of ${totalChars} chars; ${readHint}]\n`;
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    totalChars,
    readHint,
  };
}

/**
 * Clip text from the end while always embedding exact `totalChars` and
 * `readHint` so no caller or model ever sees silent truncation.
 */
export function clipWithPointer(
  text: string,
  maxChars: number,
  readHint: string,
): ClippedText {
  const totalChars = text.length;
  if (totalChars <= maxChars) {
    return { text, truncated: false, totalChars };
  }
  // Reserve room for the marker where possible while preserving a useful prefix.
  const probeMarker = ` [… omitted ${totalChars} of ${totalChars} chars; ${readHint}]`;
  const keep = Math.max(24, maxChars - probeMarker.length);
  const actualKeep = Math.min(keep, totalChars - 1);
  const omitted = totalChars - actualKeep;
  const marker = ` [… omitted ${omitted} of ${totalChars} chars; ${readHint}]`;
  return {
    text: `${text.slice(0, actualKeep)}${marker}`,
    truncated: true,
    totalChars,
    readHint,
  };
}

/** Extract user prompts and historical tool steps from a `session.read` response. */
export function extractHistoryFromSessionRead(
  response: z.output<typeof sessionRead.output> | undefined,
): SessionHistorySnapshot {
  if (response === undefined) {
    return { steps: [] };
  }

  let firstUserTask: string | undefined;
  let latestUserMessage: string | undefined;
  const steps: SessionHistoryStep[] = [];
  let omittedEarlierSteps = 0;

  if (response.digest?.view.mode === "digest") {
    omittedEarlierSteps = response.digest.omitted;
    for (const entry of response.digest.view.entries) {
      if (entry.kind === "user") {
        if (firstUserTask === undefined) firstUserTask = entry.text;
        latestUserMessage = entry.text;
      } else if (entry.kind === "tool") {
        const cmd = entry.args ?? entry.target ?? entry.name;
        steps.push({
          tool: entry.name,
          command: cmd,
          ...(entry.result === undefined ? {} : { result: entry.result }),
          status: entry.status,
          ...(entry.source?.locator === undefined ? {} : { locator: String(entry.source.locator) }),
        });
      }
    }
  } else if (response.records !== undefined) {
    const byCallId = new Map<string, number>();
    for (const rec of response.records) {
      if (rec.kind === "user") {
        if (firstUserTask === undefined) firstUserTask = rec.text;
        latestUserMessage = rec.text;
      } else if (rec.kind === "tool-call") {
        const command =
          rec.target ??
          (typeof rec.input === "string"
            ? rec.input
            : rec.input !== undefined
              ? JSON.stringify(rec.input)
              : rec.name);
        byCallId.set(rec.callId, steps.length);
        steps.push({
          tool: rec.name,
          command,
          status: "pending",
          ...(rec.locator === undefined ? {} : { locator: String(rec.locator) }),
        });
      } else if (rec.kind === "tool-result") {
        const idx = byCallId.get(rec.callId);
        const resultText =
          typeof rec.output === "string"
            ? rec.output
            : rec.output !== undefined
              ? JSON.stringify(rec.output)
              : undefined;
        if (idx !== undefined) {
          const prev = steps[idx]!;
          steps[idx] = {
            ...prev,
            status: rec.ok === false ? "failed" : "done",
            ...(resultText === undefined ? {} : { result: resultText }),
          };
        }
      }
    }
  }

  return {
    ...(firstUserTask === undefined ? {} : { firstUserTask }),
    ...(latestUserMessage === undefined ? {} : { latestUserMessage }),
    steps,
    ...(omittedEarlierSteps > 0 ? { omittedEarlierSteps } : {}),
  };
}

function buildSteps(
  history: SessionHistorySnapshot,
  limits: {
    recentSteps: number;
    recentCommandMaxChars: number;
    recentResultMaxChars: number;
    olderSteps: number;
    olderSummaryMaxChars: number;
  },
  session: string | undefined,
  requestId: string,
): {
  recentSteps: Tier2Step[];
  olderSteps: ClippedText[];
  omittedStepsCount: number;
} {
  const all = history.steps;
  const recentStart = Math.max(0, all.length - limits.recentSteps);
  const olderStart = Math.max(0, recentStart - limits.olderSteps);
  const omittedStepsCount = olderStart + (history.omittedEarlierSteps ?? 0);

  const recentSlice = all.slice(recentStart);
  const olderSlice = all.slice(olderStart, recentStart);

  const recentSteps: Tier2Step[] = recentSlice.map((step) => {
    const stepHint = buildReadHint({ session, requestId, locator: step.locator });
    const clippedCmd = clipWithPointer(step.command, limits.recentCommandMaxChars, stepHint);
    const clippedRes =
      step.result !== undefined
        ? clipWithPointer(step.result, limits.recentResultMaxChars, stepHint)
        : undefined;
    return {
      tool: step.tool,
      command: clippedCmd.text,
      commandTotalChars: clippedCmd.totalChars,
      commandTruncated: clippedCmd.truncated,
      result: clippedRes ? clippedRes.text : null,
      resultTotalChars: clippedRes ? clippedRes.totalChars : 0,
      resultTruncated: clippedRes ? clippedRes.truncated : false,
      status: step.status,
      ...(clippedCmd.truncated || clippedRes?.truncated ? { readHint: stepHint } : {}),
    };
  });

  const olderSteps: ClippedText[] = olderSlice.map((step) => {
    const stepHint = buildReadHint({ session, requestId, locator: step.locator });
    const oneLine = `${step.tool}: ${step.command.replace(/\s+/g, " ").trim()} [${step.status}]`;
    return clipWithPointer(oneLine, limits.olderSummaryMaxChars, stepHint);
  });

  return { recentSteps, olderSteps, omittedStepsCount };
}

/** Build the compact, data-calibrated context payload for Tier 2 (Decision Engine). */
export function buildTier2Context(input: {
  readonly requestId: string;
  readonly session?: string;
  readonly tool: string;
  readonly kind: string;
  readonly command: string;
  readonly cwd: string;
  readonly worktreeRoot: string;
  readonly tier1Reasons: readonly string[];
  readonly canonicalCommands: readonly string[];
  readonly history: SessionHistorySnapshot;
}): Tier2Context {
  const readHint = buildReadHint({ session: input.session, requestId: input.requestId });
  const command = clipHeadTail(
    input.command,
    TIER2_LIMITS.commandMaxChars,
    TIER2_LIMITS.commandHeadChars,
    TIER2_LIMITS.commandTailChars,
    readHint,
  );
  const userTaskSource = input.history.firstUserTask ?? input.history.latestUserMessage;
  const userTask =
    userTaskSource !== undefined
      ? clipWithPointer(userTaskSource, TIER2_LIMITS.userTaskMaxChars, readHint)
      : null;

  const { recentSteps, olderSteps, omittedStepsCount } = buildSteps(
    input.history,
    TIER2_LIMITS,
    input.session,
    input.requestId,
  );

  return {
    requestId: input.requestId,
    ...(input.session === undefined ? {} : { session: input.session }),
    tool: input.tool,
    kind: input.kind,
    command,
    cwd: input.cwd,
    worktreeRoot: input.worktreeRoot,
    tier1Reasons: [...input.tier1Reasons],
    canonicalCommands: [...input.canonicalCommands],
    userTask,
    recentSteps,
    olderSteps,
    omittedStepsCount,
    readHint,
  };
}

/** Build the wider initial context payload for Tier 3 (Strong Reviewer). */
export function buildTier3Context(input: {
  readonly requestId: string;
  readonly session?: string;
  readonly tool: string;
  readonly kind: string;
  readonly command: string;
  readonly cwd: string;
  readonly worktreeRoot: string;
  readonly tier1Decision: "gray" | "high-risk";
  readonly tier1Reasons: readonly string[];
  readonly tier2Note?: string;
  readonly canonicalCommands: readonly string[];
  readonly history: SessionHistorySnapshot;
}): Tier3Context {
  const readHint = buildReadHint({ session: input.session, requestId: input.requestId });
  const command = clipHeadTail(
    input.command,
    TIER3_LIMITS.commandMaxChars,
    TIER3_LIMITS.commandHeadChars,
    TIER3_LIMITS.commandTailChars,
    readHint,
  );

  const hasDistinctLatest =
    input.history.latestUserMessage !== undefined &&
    input.history.latestUserMessage !== input.history.firstUserTask;

  // Split the 4000-char user prompt budget cleanly between first task and latest user message.
  const firstBudget = hasDistinctLatest
    ? Math.floor(TIER3_LIMITS.userPromptMaxChars * 0.6)
    : TIER3_LIMITS.userPromptMaxChars;
  const latestBudget = TIER3_LIMITS.userPromptMaxChars - firstBudget;

  const firstUserTask =
    input.history.firstUserTask !== undefined
      ? clipWithPointer(input.history.firstUserTask, firstBudget, readHint)
      : null;
  const latestUserMessage = hasDistinctLatest
    ? clipWithPointer(input.history.latestUserMessage!, latestBudget, readHint)
    : null;

  const { recentSteps, olderSteps, omittedStepsCount } = buildSteps(
    input.history,
    TIER3_LIMITS,
    input.session,
    input.requestId,
  );

  return {
    requestId: input.requestId,
    ...(input.session === undefined ? {} : { session: input.session }),
    tool: input.tool,
    kind: input.kind,
    command,
    cwd: input.cwd,
    worktreeRoot: input.worktreeRoot,
    tier1Decision: input.tier1Decision,
    tier1Reasons: [...input.tier1Reasons],
    ...(input.tier2Note === undefined ? {} : { tier2Note: input.tier2Note }),
    canonicalCommands: [...input.canonicalCommands],
    firstUserTask,
    latestUserMessage,
    recentSteps,
    olderSteps,
    omittedStepsCount,
    readHint,
  };
}
