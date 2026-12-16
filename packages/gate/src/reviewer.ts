/**
 * Tier 3 Guaranteed Strong Reviewer runner.
 *
 * Runs strictly on the host-configured strong reviewer (never delegates to a
 * swarm or playbook coordinator). Launches a short-lived read-only session via
 * `session.start` + `session.ask` with `visible: { actions: ["session.read", "session.get"] }`
 * and `tools: "niwa-only"`, enforces `GateReviewerVerdictSchema`, and ALWAYS
 * calls `session.end` in `finally`.
 *
 * Fails closed on `"ask"`, timeout, error, invalid verdict, or missing config.
 */

import { z } from "zod";
import type { HandlerContext, JsonSchemaValue } from "@niwa-labs/niwa/core";
import { sessionAsk, sessionEnd, sessionStart } from "@niwa-labs/niwa/sessions/records";

import type { Tier3Context } from "./context.ts";
import { GateReviewerVerdictSchema } from "./records.ts";
import type { GateReviewerVerdict } from "./records.ts";

/** Default timeout for a Tier 3 strong reviewer turn (60 seconds). */
export const DEFAULT_REVIEWER_TIMEOUT_MS = 60_000;

/** Strict read-only Niwa actions exposed to the Tier 3 reviewer session. */
export const REVIEWER_VISIBLE_ACTIONS = ["session.read", "session.get"] as const;

export interface GateReviewerConfig {
  /** Named host session profile (excludes `model` and `effort` overrides). */
  readonly profile?: string;
  /** Harness id when not using `profile`. */
  readonly harness?: string;
  /** Model override (only used when `profile` is unset). */
  readonly model?: string;
  /** Reasoning effort override (only used when `profile` is unset). */
  readonly effort?: string;
  /** Maximum time in ms to wait for the reviewer's verdict before failing closed. Default: `60000`. */
  readonly timeoutMs?: number;
}

export type GateReviewerFn = (
  context: Tier3Context,
  ctx: HandlerContext,
) => Promise<GateReviewerVerdict> | GateReviewerVerdict;

export type GateReviewerOption = GateReviewerConfig | GateReviewerFn;

export type Tier3Outcome =
  | { readonly ok: true; readonly verdict: GateReviewerVerdict; readonly source: string }
  | { readonly ok: false; readonly reason: string; readonly source: string };

/** Compile `GateReviewerVerdictSchema` into a JSON Schema for `session.ask`. */
export function reviewerVerdictJsonSchema(): JsonSchemaValue {
  return z.toJSONSchema(GateReviewerVerdictSchema, {
    io: "output",
    unrepresentable: "any",
  }) as JsonSchemaValue;
}

/** Build the review prompt given to the Tier 3 read-only strong reviewer. */
export function buildReviewerPrompt(context: Tier3Context): string {
  const payload = {
    requestId: context.requestId,
    session: context.session ?? null,
    tool: context.tool,
    kind: context.kind,
    cwd: context.cwd,
    worktreeRoot: context.worktreeRoot,
    tier1Decision: context.tier1Decision,
    tier1Reasons: context.tier1Reasons,
    ...(context.tier2Note === undefined ? {} : { tier2Note: context.tier2Note }),
    canonicalCommands: context.canonicalCommands,
    command: context.command,
    firstUserTask: context.firstUserTask,
    latestUserMessage: context.latestUserMessage,
    recentSteps: context.recentSteps,
    olderSteps: context.olderSteps,
    omittedStepsCount: context.omittedStepsCount,
    readHint: context.readHint,
  };

  return [
    "You are Niwa's READ-ONLY security and command approval reviewer (Tier 3).",
    "Evaluate the pending permission request below and decide whether to `allow`, `deny`, or `ask` (defer to the human owner).",
    "",
    "Decision criteria:",
    "- Choose `allow` ONLY when the operation is clearly safe, proportional to the user's explicit task, and causes no unintended data loss, secret exfiltration, privilege escalation, or out-of-workspace harm.",
    "- Choose `deny` when the operation is clearly dangerous, malicious, leaks secrets, or violates workspace boundaries without explicit user authorization.",
    "- Choose `ask` whenever the action is genuinely impactful or ambiguous and the human owner should decide.",
    "",
    "You have read-only access to `session.read` and `session.get` if you need to inspect untruncated session history before deciding.",
    "Do NOT attempt to execute shell commands, edit files, or answer requests directly.",
    "",
    "Pending request context:",
    "```json",
    JSON.stringify(payload, null, 2),
    "```",
  ].join("\n");
}

function parseReviewerVerdict(raw: unknown): GateReviewerVerdict | undefined {
  const direct = GateReviewerVerdictSchema.safeParse(raw);
  if (direct.success) return direct.data;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const fence = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
    const candidates = fence?.[1] ? [fence[1].trim(), trimmed] : [trimmed];
    for (const text of candidates) {
      try {
        const parsed = GateReviewerVerdictSchema.safeParse(JSON.parse(text));
        if (parsed.success) return parsed.data;
      } catch {
        // Fall through.
      }
    }
  }
  return undefined;
}

/**
 * Evaluate a high-risk or Tier-2-escalated request with the configured strong reviewer.
 * Always fails closed on missing config, invalid verdict, timeout, or runtime error.
 */
export async function evaluateTier3(
  context: Tier3Context,
  ctx: HandlerContext,
  reviewer: GateReviewerOption | undefined,
  ownReviewerSessions: Set<string>,
): Promise<Tier3Outcome> {
  if (reviewer === undefined) {
    return {
      ok: false,
      reason: "no Tier 3 strong reviewer configured; escalating to human owner",
      source: "gate-no-reviewer",
    };
  }

  if (typeof reviewer === "function") {
    try {
      const rawVerdict = await reviewer(context, ctx);
      const parsed = parseReviewerVerdict(rawVerdict);
      if (!parsed) {
        return {
          ok: false,
          reason: "Tier 3 reviewer returned invalid verdict payload",
          source: "gate-reviewer-custom",
        };
      }
      return { ok: true, verdict: parsed, source: "gate-reviewer-custom" };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        reason: `Tier 3 reviewer failed: ${msg}`,
        source: "gate-reviewer-custom",
      };
    }
  }

  if (!reviewer.profile && !reviewer.harness) {
    return {
      ok: false,
      reason: "Tier 3 reviewer configuration must specify either `profile` or `harness`",
      source: "gate-reviewer-misconfigured",
    };
  }

  const timeoutMs = reviewer.timeoutMs ?? DEFAULT_REVIEWER_TIMEOUT_MS;
  const startInput = {
    ...(reviewer.profile !== undefined
      ? { profile: reviewer.profile }
      : {
          ...(reviewer.harness !== undefined ? { harness: reviewer.harness } : {}),
          ...(reviewer.model !== undefined ? { model: reviewer.model } : {}),
          ...(reviewer.effort !== undefined ? { effort: reviewer.effort } : {}),
        }),
    prompt: "",
    cwd: context.worktreeRoot || context.cwd,
    mode: "full" as const,
    tools: "niwa-only" as const,
    visible: { actions: [...REVIEWER_VISIBLE_ACTIONS] },
  };

  const startedOutcome = await ctx.outcome(sessionStart, startInput);
  if (startedOutcome.status !== "completed") {
    return {
      ok: false,
      reason: `failed to start Tier 3 reviewer session (${startedOutcome.status})`,
      source: reviewer.profile ?? reviewer.harness ?? "gate-reviewer",
    };
  }

  const started = startedOutcome.value;
  ownReviewerSessions.add(started.session);
  ownReviewerSessions.add(started.ref);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const prompt = buildReviewerPrompt(context);
    const schema = reviewerVerdictJsonSchema();

    const askPromise = ctx.outcome(sessionAsk, {
      session: started.session,
      prompt,
      schema,
    });
    const timeoutPromise = new Promise<{ readonly timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    });

    const race = await Promise.race([
      askPromise.then((outcome) => ({ timedOut: false as const, outcome })),
      timeoutPromise,
    ]);

    if (race.timedOut) {
      return {
        ok: false,
        reason: `Tier 3 reviewer timed out after ${timeoutMs} ms`,
        source: started.session,
      };
    }

    if (race.outcome.status !== "completed") {
      return {
        ok: false,
        reason: `Tier 3 reviewer ask did not complete (${race.outcome.status})`,
        source: started.session,
      };
    }

    const verdict = parseReviewerVerdict(race.outcome.value.value);
    if (!verdict) {
      return {
        ok: false,
        reason: "Tier 3 reviewer returned an answer that failed GateReviewerVerdictSchema validation",
        source: started.session,
      };
    }

    return { ok: true, verdict, source: started.session };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `Tier 3 reviewer threw: ${msg}`,
      source: started.session,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    try {
      await ctx.outcome(sessionEnd, {
        session: started.session,
        reason: "gate tier3 review completed",
      });
    } catch {
      // Best-effort cleanup: session may have already ended.
    }
    ownReviewerSessions.delete(started.session);
    ownReviewerSessions.delete(started.ref);
  }
}
