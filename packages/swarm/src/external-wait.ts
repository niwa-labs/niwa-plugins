import { and, asc, eq, gt } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/plugin";
import { allowedExternalChannels, authorizeVerb } from "./acl.ts";
import type { SwarmActor } from "./acl.ts";
import {
  DEFAULT_PAGE_LIMIT,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_PAGE_LIMIT,
  MAX_WAIT_TIMEOUT_MS,
  SwarmDomainError,
  TERMINAL_MISSION_STATES,
} from "./contracts.ts";
import type { MissionState, PostAddresses, PostKind, PostView } from "./contracts.ts";
import type { ExternalWaitInput, ExternalWaitOutput } from "./actions.ts";
import { swarmConversationTable, swarmMissionsTable, swarmPostsTable } from "./db.ts";
import type { SwarmWaitBus } from "./events.ts";

const MAX_CONCURRENT_WAITERS_PER_PRINCIPAL = 8;

export class ExternalWaitTracker {
  private readonly activeByPrincipal = new Map<string, number>();

  acquire(principalId: string): () => void {
    const current = this.activeByPrincipal.get(principalId) ?? 0;
    if (current >= MAX_CONCURRENT_WAITERS_PER_PRINCIPAL) {
      throw new SwarmDomainError({
        status: "blocked",
        code: "wait-concurrency-limit",
        message: `Maximum concurrent external waiters (${MAX_CONCURRENT_WAITERS_PER_PRINCIPAL}) reached`,
        retryable: true,
      });
    }
    this.activeByPrincipal.set(principalId, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.activeByPrincipal.get(principalId) ?? 1) - 1;
      if (next <= 0) this.activeByPrincipal.delete(principalId);
      else this.activeByPrincipal.set(principalId, next);
    };
  }
}

interface ScanResult {
  readonly items: PostView[];
  readonly through: number;
  readonly head: number;
  readonly more: boolean;
  readonly terminal: boolean;
}

function scanExternalPosts(
  db: PluginDb,
  actor: SwarmActor,
  missionId: string,
  since: number,
  channel: string,
  limit: number,
  now: number,
): ScanResult {
  // Recheck mission access and grant revocation on every scan (Section 3.9)
  authorizeVerb(db, actor, "wait", {
    mission: missionId,
    channel: channel === "*" ? "*" : channel,
    now,
  });

  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) {
    throw new SwarmDomainError({
      status: "unavailable",
      code: "mission-missing",
      message: "Mission no longer exists",
    });
  }

  const head = mission.boardSeq;
  const terminal = TERMINAL_MISSION_STATES.has(mission.state as MissionState);

  let allowedChannels: Set<string> | "*" = "*";
  if (actor.kind === "external") {
    allowedChannels = allowedExternalChannels(db, actor.principalId, missionId, "wait", now);
    if (allowedChannels !== "*" && channel !== "*" && !allowedChannels.has(channel)) {
      return { items: [], through: since, head, more: false, terminal };
    }
  }

  const rows = db.client
    .select()
    .from(swarmPostsTable)
    .where(
      channel === "*"
        ? and(eq(swarmPostsTable.m, missionId), gt(swarmPostsTable.seq, since))
        : and(
            eq(swarmPostsTable.m, missionId),
            eq(swarmPostsTable.channel, channel),
            gt(swarmPostsTable.seq, since),
          ),
    )
    .orderBy(asc(swarmPostsTable.seq))
    .all();

  const items: PostView[] = [];
  let through = since;
  let more = false;

  for (const row of rows) {
    if (row.seq > head) break;
    if (allowedChannels !== "*" && !allowedChannels.has(row.channel)) {
      continue;
    }
    if (items.length >= limit) {
      more = true;
      break;
    }
    const conv = db.client
      .select()
      .from(swarmConversationTable)
      .where(and(eq(swarmConversationTable.m, missionId), eq(swarmConversationTable.seq, row.seq)))
      .get();
    const addresses = JSON.parse(row.addresses) as PostAddresses;
    const refs = JSON.parse(row.refs) as number[];
    const recipientCount =
      addresses.members.length +
      addresses.groups.length +
      addresses.channels.length +
      (addresses.all ? 1 : 0);

    items.push({
      seq: row.seq,
      channel: row.channel,
      author: row.author,
      authorKind: row.authorKind as PostView["authorKind"],
      generation: row.gen,
      kind: row.kind as PostKind,
      ...(row.inlineBody !== null ? { body: row.inlineBody } : { truncated: true }),
      bodyRef: row.bodyRef,
      preview: row.preview,
      refs,
      addresses,
      replyTo: conv?.parentSeq ?? null,
      rootSeq: conv?.rootSeq ?? null,
      recipientCount,
      created: row.created,
    });
    through = row.seq;
  }

  if (!more) {
    // Contiguous scan completed through watermark `head`
    through = Math.max(since, head);
  }

  return { items, through, head, more, terminal };
}

/**
 * Outside `swarm.wait` implementation (Section 3.9):
 * - Cancellable async waiter with bounded per-principal concurrency.
 * - Subscribes to mission events BEFORE scanning watermark and rechecks before sleeping (no lost-wake race).
 * - Rechecks ACL & revocation on every wake.
 * - Zero DB writes, zero member cursor mutations, zero wake emissions.
 * - Terminal missions return buffered messages first, then `state: "closed"`.
 */
export async function executeExternalWait(params: {
  db: PluginDb;
  waitBus: SwarmWaitBus;
  tracker: ExternalWaitTracker;
  actor: SwarmActor;
  input: ExternalWaitInput;
  now: () => number;
  signal?: AbortSignal;
}): Promise<ExternalWaitOutput> {
  const { db, waitBus, tracker, actor, input, now, signal } = params;
  const channel = input.channel ?? "main";
  const timeoutMs = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(0, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, input.limit ?? DEFAULT_PAGE_LIMIT));

  if (signal?.aborted) {
    return {
      mission: input.mission,
      state: "timeout",
      items: [],
      through: input.since,
      head: input.since,
      more: false,
    };
  }

  // Initial scan before acquiring long wait slot for instant return or zero-poll
  const initial = scanExternalPosts(db, actor, input.mission, input.since, channel, limit, now());
  if (initial.items.length > 0) {
    return {
      mission: input.mission,
      state: "messages",
      items: initial.items,
      through: initial.through,
      head: initial.head,
      more: initial.more,
    };
  }
  if (initial.terminal) {
    return {
      mission: input.mission,
      state: "closed",
      items: [],
      through: initial.through,
      head: initial.head,
      more: false,
    };
  }
  if (timeoutMs === 0) {
    return {
      mission: input.mission,
      state: "timeout",
      items: [],
      through: initial.through,
      head: initial.head,
      more: false,
    };
  }

  const releaseSlot = tracker.acquire(actor.principalId);
  try {
    return await new Promise<ExternalWaitOutput>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        unsubscribe?.();
        unsubscribe = undefined;
        signal?.removeEventListener("abort", onAbort);
      };

      const finish = (out: ExternalWaitOutput) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(out);
      };

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const checkNow = () => {
        if (settled) return;
        try {
          const scan = scanExternalPosts(db, actor, input.mission, input.since, channel, limit, now());
          if (scan.items.length > 0) {
            finish({
              mission: input.mission,
              state: "messages",
              items: scan.items,
              through: scan.through,
              head: scan.head,
              more: scan.more,
            });
          } else if (scan.terminal) {
            finish({
              mission: input.mission,
              state: "closed",
              items: [],
              through: scan.through,
              head: scan.head,
              more: false,
            });
          }
        } catch (err) {
          fail(err);
        }
      };

      const onAbort = () => {
        finish({
          mission: input.mission,
          state: "timeout",
          items: [],
          through: input.since,
          head: initial.head,
          more: false,
        });
      };

      // Subscribe BEFORE recheck to close the lost-wake window completely
      unsubscribe = waitBus.subscribe(input.mission, (ev) => {
        if (ev.kind === "post") {
          if (channel !== "*" && ev.channel !== undefined && ev.channel !== channel) return;
          checkNow();
        } else if (ev.kind === "state" || ev.kind === "grant") {
          checkNow();
        }
      });

      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }

      // Recheck after installing subscriber
      checkNow();
      if (settled) return;

      timer = setTimeout(() => {
        try {
          const finalScan = scanExternalPosts(db, actor, input.mission, input.since, channel, limit, now());
          if (finalScan.items.length > 0) {
            finish({
              mission: input.mission,
              state: "messages",
              items: finalScan.items,
              through: finalScan.through,
              head: finalScan.head,
              more: finalScan.more,
            });
          } else if (finalScan.terminal) {
            finish({
              mission: input.mission,
              state: "closed",
              items: [],
              through: finalScan.through,
              head: finalScan.head,
              more: false,
            });
          } else {
            finish({
              mission: input.mission,
              state: "timeout",
              items: [],
              through: finalScan.through,
              head: finalScan.head,
              more: false,
            });
          }
        } catch (err) {
          fail(err);
        }
      }, timeoutMs);
    });
  } finally {
    releaseSlot();
  }
}
