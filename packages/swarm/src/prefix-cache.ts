import type { ModelSpec } from "./contracts.ts";

/** Hard upper bound for one leader TTFT wait inside `PrefixCacheGate` (15 seconds). */
export const PREFIX_CACHE_GATE_TIMEOUT_MS = 15_000;

/** Canonical sibling-batch cache key grouped by `harness/model`. */
export function prefixCacheGroupKey(model: Pick<ModelSpec, "harness" | "model">): string {
  return `${model.harness}/${model.model}`;
}

/** Partition items into ungrouped items and `harness/model` sibling groups (preserving order). */
export function partitionSiblingProvisionBatches<T>(
  items: readonly T[],
  getGroupKey: (item: T) => string | null,
): { ungrouped: T[]; groups: Map<string, T[]> } {
  const ungrouped: T[] = [];
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = getGroupKey(item);
    if (!key) {
      ungrouped.push(item);
      continue;
    }
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return { ungrouped, groups };
}

export interface PrefixCacheGateOptions {
  /** TTFT wait cap in ms; strictly clamped to `[0, PREFIX_CACHE_GATE_TIMEOUT_MS]`. */
  readonly timeoutMs?: number;
}

export interface PrefixCacheBatchResult<TItem, TResult> {
  readonly item: TItem;
  readonly result: TResult;
  readonly groupKey: string | null;
  readonly role: "ungrouped" | "solo" | "leader" | "follower";
  readonly ttftWaitMs?: number;
  readonly timedOut?: boolean;
}

/**
 * Coordinates sibling provision batches grouped by `harness/model` so at most one leader pays the
 * cold prefix-cache TTFT cost before followers launch in parallel. Wait time is strictly capped at
 * 15 seconds and fails open on timeout so sibling followers are never deadlocked.
 */
export class PrefixCacheGate {
  readonly timeoutMs: number;

  constructor(options?: PrefixCacheGateOptions) {
    const raw = options?.timeoutMs ?? PREFIX_CACHE_GATE_TIMEOUT_MS;
    this.timeoutMs = Math.min(PREFIX_CACHE_GATE_TIMEOUT_MS, Math.max(0, raw));
  }

  async runBatch<TItem, TResult>(
    items: readonly TItem[],
    handlers: {
      getGroupKey: (item: TItem) => string | null;
      startItem: (item: TItem, role: "ungrouped" | "solo" | "leader" | "follower") => Promise<TResult>;
      waitForLeaderTtft: (leaderResult: TResult, item: TItem, signal: AbortSignal) => Promise<void>;
      now?: () => number;
    },
  ): Promise<Array<PrefixCacheBatchResult<TItem, TResult>>> {
    const now = handlers.now ?? (() => Date.now());
    const { ungrouped, groups } = partitionSiblingProvisionBatches(items, handlers.getGroupKey);

    const tasks: Array<Promise<Array<PrefixCacheBatchResult<TItem, TResult>>>> = [];

    // Ungrouped items run immediately without any cache gate wait.
    for (const item of ungrouped) {
      tasks.push(
        handlers.startItem(item, "ungrouped").then((result) => [
          { item, result, groupKey: null, role: "ungrouped" as const },
        ]),
      );
    }

    // Independent harness/model groups run in parallel with each other.
    for (const [groupKey, siblings] of groups) {
      if (siblings.length === 1) {
        const solo = siblings[0]!;
        tasks.push(
          handlers.startItem(solo, "solo").then((result) => [
            { item: solo, result, groupKey, role: "solo" as const },
          ]),
        );
        continue;
      }

      tasks.push(
        (async () => {
          const [leader, ...followers] = siblings;
          const leaderResult = await handlers.startItem(leader!, "leader");

          // Wait once for leader TTFT, strictly capped at <= 15s; fail open on timeout or wait error.
          const waitStart = now();
          let timedOut = false;
          const ac = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const timeoutPromise = new Promise<"timeout">((resolve) => {
              timer = setTimeout(() => {
                timedOut = true;
                ac.abort();
                resolve("timeout");
              }, this.timeoutMs);
            });
            const waitPromise = handlers
              .waitForLeaderTtft(leaderResult, leader!, ac.signal)
              .then(() => "ready" as const)
              .catch(() => "ready" as const);
            await Promise.race([waitPromise, timeoutPromise]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
          const ttftWaitMs = Math.max(0, now() - waitStart);

          const followerResults = await Promise.all(
            followers.map((f) =>
              handlers.startItem(f, "follower").then((result) => ({
                item: f,
                result,
                groupKey,
                role: "follower" as const,
              })),
            ),
          );

          return [
            {
              item: leader!,
              result: leaderResult,
              groupKey,
              role: "leader" as const,
              ttftWaitMs,
              timedOut,
            },
            ...followerResults,
          ];
        })(),
      );
    }

    const nested = await Promise.all(tasks);
    return nested.flat();
  }
}

export interface NativeForkSuccess {
  readonly mode: "native";
  readonly session: string;
  readonly mark?: string;
  readonly ref?: string;
  readonly bundleRef: null;
}

export interface WarmBundleForkFallback {
  readonly mode: "replayed";
  readonly session: null;
  readonly bundleRef: string;
  readonly fallbackReason: string;
}

export type ForkAttemptResult = NativeForkSuccess | WarmBundleForkFallback;

/**
 * Defensively attempt native `session.fork` when supported by the host; otherwise fall back cleanly
 * to a sanitized warm bundle without failing or leaking hidden reasoning/tokens.
 */
export async function tryNativeSessionForkOrFallback(opts: {
  sourceSession: string | null | undefined;
  sourceSettled: boolean;
  hasNativeForkAction: boolean;
  callNativeFork?: (sourceSession: string) => Promise<{ session?: string; mark?: string; ref?: string } | null | undefined>;
  buildFallbackBundle: () => string;
}): Promise<ForkAttemptResult> {
  const fallback = (reason: string): WarmBundleForkFallback => ({
    mode: "replayed",
    session: null,
    bundleRef: opts.buildFallbackBundle(),
    fallbackReason: reason,
  });

  if (!opts.sourceSession || opts.sourceSession.trim().length === 0) {
    return fallback("no-source-session");
  }
  if (!opts.sourceSettled) {
    return fallback("source-not-settled");
  }
  if (!opts.hasNativeForkAction) {
    return fallback("session-fork-unavailable");
  }
  if (!opts.callNativeFork) {
    return fallback("session-fork-caller-unavailable");
  }

  try {
    const res = await opts.callNativeFork(opts.sourceSession);
    if (!res || typeof res.session !== "string" || res.session.trim().length === 0) {
      return fallback("session-fork-invalid-response");
    }
    return {
      mode: "native",
      session: res.session.trim(),
      ...(typeof res.mark === "string" && res.mark.length > 0 ? { mark: res.mark } : {}),
      ...(typeof res.ref === "string" && res.ref.length > 0 ? { ref: res.ref } : {}),
      bundleRef: null,
    };
  } catch {
    return fallback("session-fork-error");
  }
}
