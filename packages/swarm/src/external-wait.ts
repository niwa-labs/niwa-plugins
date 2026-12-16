import { and, asc, eq, gt, isNull } from "drizzle-orm";
import type { Address } from "@niwa-labs/niwa/core";
import type { PluginApi, PluginDb } from "@niwa-labs/niwa/plugin";
import { RequestCreated, requestOpen } from "@niwa-labs/niwa/requests/records";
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
import type {
  ExternalWaitEvent,
  ExternalWaitOpenRequest,
  MissionState,
  PostAddresses,
  PostKind,
  PostView,
} from "./contracts.ts";
import type { ExternalWaitInput, ExternalWaitOutput } from "./actions.ts";
import {
  swarmConversationTable,
  swarmDecisionsTable,
  swarmGenerationsTable,
  swarmIncidentsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmPostsTable,
} from "./db.ts";
import {
  extractRequestOrigin,
  formatWaitSummary,
} from "./events.ts";
import type {
  SwarmJournalSignalTracker,
  SwarmSessionIndex,
  SwarmWaitBus,
} from "./events.ts";

const MAX_CONCURRENT_WAITERS_PER_PRINCIPAL = 8;
const MAX_REQUEST_OPEN_PAGES = 10;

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
  readonly missionRun: string | null;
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
      return { items: [], through: since, head, more: false, terminal, missionRun: mission.run };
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

  return { items, through, head, more, terminal, missionRun: mission.run };
}

interface MissionAttentionScan {
  readonly openRequests: ExternalWaitOpenRequest[];
  readonly requestEvents: ExternalWaitEvent[];
  readonly stallEvents: ExternalWaitEvent[];
}

/**
 * Pure read-only scan of open requests and active stalls scoped strictly to `missionId`.
 * Performs ZERO DB writes, ZERO cursor mutations, and ZERO journal emissions.
 */
async function collectMissionAttention(params: {
  api?: PluginApi;
  db: PluginDb;
  missionId: string;
  missionRun: string | null;
  sessionIndex?: SwarmSessionIndex;
  journalTracker?: SwarmJournalSignalTracker;
  now: number;
}): Promise<MissionAttentionScan> {
  const { api, db, missionId, missionRun, sessionIndex, journalTracker, now } = params;
  const journal = api?.journal?.();

  // Map every active member's session/mark aliases for strict mission-scoped matching
  const members = db.client
    .select()
    .from(swarmMembersTable)
    .where(eq(swarmMembersTable.m, missionId))
    .all();
  const memberById = new Map(members.map((m) => [m.id, m]));
  const currentGens = db.client
    .select()
    .from(swarmGenerationsTable)
    .where(and(eq(swarmGenerationsTable.m, missionId), eq(swarmGenerationsTable.isCurrent, 1)))
    .all();

  const memberBySessionKey = new Map<string, { member: string; session?: string }>();
  const registerMemberKeys = (keys: readonly string[], info: { member: string; session?: string }) => {
    for (const k of keys) {
      if (k.length > 0 && !memberBySessionKey.has(k)) {
        memberBySessionKey.set(k, info);
      }
    }
  };

  for (const gen of currentGens) {
    const member = memberById.get(gen.member);
    if (member === undefined || member.state === "killed") continue;
    const canonicalSession = gen.session ?? undefined;
    const info = { member: member.name, ...(canonicalSession === undefined ? {} : { session: canonicalSession }) };
    if (gen.session !== null) {
      const expanded = sessionIndex ? sessionIndex.expandCandidates(gen.session, journal) : [gen.session];
      registerMemberKeys(expanded, info);
    }
    if (gen.mark !== null) {
      const expanded = sessionIndex ? sessionIndex.expandCandidates(gen.mark, journal) : [gen.mark];
      registerMemberKeys(expanded, info);
    }
  }

  // Open mission decisions
  const openDecisions = db.client
    .select()
    .from(swarmDecisionsTable)
    .where(and(eq(swarmDecisionsTable.m, missionId), eq(swarmDecisionsTable.state, "open")))
    .all();
  const decisionByReqId = new Map<string, typeof swarmDecisionsTable.$inferSelect>();
  const decisionByQuestion = new Map<string, typeof swarmDecisionsTable.$inferSelect>();
  for (const d of openDecisions) {
    if (d.request !== null) decisionByReqId.set(d.request, d);
    decisionByQuestion.set(`swarm.decision.${d.id}`, d);
  }

  const matchMemberForRequest = (opts: {
    reqId: string;
    question: string;
    from?: Address;
    sessionRef?: string;
  }): { matched: boolean; member?: string; session?: string } => {
    if (opts.sessionRef !== undefined) {
      const candidates = sessionIndex
        ? sessionIndex.expandCandidates(opts.sessionRef, journal)
        : [opts.sessionRef];
      for (const c of candidates) {
        const hit = memberBySessionKey.get(c);
        if (hit !== undefined) {
          return { matched: true, member: hit.member, session: hit.session ?? opts.sessionRef };
        }
      }
    }
    if (opts.from !== undefined) {
      const candidates = sessionIndex
        ? sessionIndex.expandAddressCandidates(opts.from, journal)
        : opts.from.kind === "session"
          ? [`${opts.from.harness} ${opts.from.id}`, opts.from.id]
          : opts.from.kind === "client"
            ? [opts.from.id]
            : [];
      for (const c of candidates) {
        const hit = memberBySessionKey.get(c);
        if (hit !== undefined) {
          return { matched: true, member: hit.member, session: hit.session };
        }
      }
    }
    if (decisionByReqId.has(opts.reqId) || decisionByQuestion.has(opts.question)) {
      return { matched: true };
    }
    return { matched: false };
  };

  const openRequests: ExternalWaitOpenRequest[] = [];
  const requestEvents: ExternalWaitEvent[] = [];
  const seenReqIds = new Set<string>();

  const addRequest = (req: ExternalWaitOpenRequest, at: number) => {
    if (seenReqIds.has(req.id)) return;
    seenReqIds.add(req.id);
    openRequests.push(req);
    requestEvents.push({
      kind: "request-opened",
      ...(req.member === undefined ? {} : { member: req.member }),
      ...(req.session === undefined ? {} : { session: req.session }),
      summary: formatWaitSummary(`${req.title} (${req.id})`, `use request.get --id ${req.id}`),
      at,
    });
  };

  // Source 1: Authoritative `request.open` action when registered on the host
  if (api !== undefined && typeof api.actionMeta === "function" && api.actionMeta(requestOpen.name) !== undefined) {
    try {
      let cursor: string | undefined;
      for (let pageIdx = 0; pageIdx < MAX_REQUEST_OPEN_PAGES; pageIdx += 1) {
        const page = await api.call(requestOpen, {
          limit: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const req of page.requests) {
          if (req.deadline !== undefined && req.deadline <= now) continue;
          const createdRec = journal?.find({ type: RequestCreated.name, field: "id", equals: req.id })[0];
          const parsedCreated = createdRec ? RequestCreated.schema.safeParse(createdRec.data) : undefined;
          const origin =
            createdRec !== undefined && parsedCreated?.success
              ? extractRequestOrigin(createdRec, parsedCreated.data, journal)
              : { from: req.from };
          const hit = matchMemberForRequest({
            reqId: req.id,
            question: req.question,
            from: req.from ?? origin.from,
            sessionRef: origin.sessionRef,
          });
          if (!hit.matched) continue;
          addRequest(
            {
              id: req.id,
              ...(hit.member === undefined ? {} : { member: hit.member }),
              ...(hit.session === undefined ? {} : { session: hit.session }),
              question: req.question,
              title: req.title,
              kind: req.kind,
              to: req.to,
            },
            createdRec !== undefined ? Number(createdRec.at) || now : now,
          );
        }
        if (page.hasMore !== true || page.nextCursor === undefined) break;
        cursor = page.nextCursor;
      }
    } catch {
      // Fallback to read-only journal inspection below if request.open is unavailable
    }
  }

  // Source 2: Incremental journal tracker (handles hosts without requests plugin or direct journal records)
  if (journalTracker !== undefined && journal !== undefined) {
    const tracked = journalTracker.listOpenRequests(journal, now);
    for (const { rec, data } of tracked) {
      if (seenReqIds.has(data.id)) continue;
      const origin = extractRequestOrigin(rec, data, journal);
      const hit = matchMemberForRequest({
        reqId: data.id,
        question: data.question,
        from: origin.from,
        sessionRef: origin.sessionRef,
      });
      if (!hit.matched) continue;
      addRequest(
        {
          id: data.id,
          ...(hit.member === undefined ? {} : { member: hit.member }),
          ...(hit.session === undefined ? {} : { session: hit.session }),
          question: data.question,
          title: data.input.title,
          kind: data.input.kind,
          to: data.to,
        },
        Number(rec.at) || now,
      );
    }
  }

  // Stall signals: unresolved monitor incidents + unrecovered watch.stuck subjects for this mission
  const stallEvents: ExternalWaitEvent[] = [];
  const unresolvedIncidents = db.client
    .select()
    .from(swarmIncidentsTable)
    .where(and(eq(swarmIncidentsTable.m, missionId), isNull(swarmIncidentsTable.resolved)))
    .all();
  for (const inc of unresolvedIncidents) {
    const refs = JSON.parse(inc.evidence) as string[];
    const keyParts = inc.key.split(":");
    const maybeMember = keyParts.length >= 4 && inc.kind !== "circular-wait" ? keyParts[2] : undefined;
    stallEvents.push({
      kind: "worker-stalled",
      ...(maybeMember !== undefined && maybeMember.length > 0 ? { member: maybeMember } : {}),
      summary: formatWaitSummary(
        refs.length > 0
          ? `Stall incident (${inc.kind}): ${refs.join(", ")}`
          : `Stall incident (${inc.kind})`,
        "use swarm.snapshot for full stall details",
      ),
      at: inc.lastAlert ?? inc.opened,
    });
  }

  if (journalTracker !== undefined && journal !== undefined) {
    const stuckList = journalTracker.listStuckSubjects(journal);
    for (const stuck of stuckList) {
      if (stuck.subject.startsWith("session:")) {
        const ref = stuck.subject.slice("session:".length);
        const candidates = sessionIndex ? sessionIndex.expandCandidates(ref, journal) : [ref];
        let matched: { member: string; session?: string } | undefined;
        for (const c of candidates) {
          matched = memberBySessionKey.get(c);
          if (matched !== undefined) break;
        }
        if (matched !== undefined) {
          stallEvents.push({
            kind: "worker-stalled",
            member: matched.member,
            session: matched.session ?? ref,
            summary: formatWaitSummary(
              `Member ${matched.member} appears stuck (${stuck.kind})`,
              "use swarm.status for member details",
            ),
            at: stuck.at,
          });
        }
      } else if (stuck.subject.startsWith("run:") && missionRun !== null) {
        const runId = stuck.subject.slice("run:".length);
        if (runId === missionRun) {
          stallEvents.push({
            kind: "worker-stalled",
            summary: formatWaitSummary(
              `Mission supervisor run appears stuck (${stuck.kind})`,
              "use swarm.status for mission details",
            ),
            at: stuck.at,
          });
        }
      }
    }
  }

  openRequests.sort((a, b) => a.id.localeCompare(b.id));
  return { openRequests, requestEvents, stallEvents };
}

function dedupeEvents(events: readonly ExternalWaitEvent[]): ExternalWaitEvent[] {
  const seen = new Set<string>();
  const out: ExternalWaitEvent[] = [];
  for (const ev of events) {
    const key = `${ev.kind}|${ev.member ?? ""}|${ev.session ?? ""}|${ev.summary}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ev);
  }
  return out;
}

/**
 * Outside `swarm.wait` implementation (Section 3.9):
 * - Cancellable async waiter with bounded per-principal concurrency (up to 1 hour outside MCP).
 * - Subscribes to mission events BEFORE scanning watermark and rechecks before sleeping (no lost-wake race).
 * - Rechecks ACL & revocation on every wake.
 * - Zero DB writes, zero member cursor mutations, zero wake emissions.
 * - Priority: buffered board messages first (with openRequests attached if present) -> terminal `closed` ->
 *   `attention` (open requests / worker stalls, unless `ignoreAttention: true`) ->
 *   `event` (unexpected session exits / non-terminal mission state transitions, unless `includeEvents: false`) ->
 *   `timeout`.
 */
export async function executeExternalWait(params: {
  api?: PluginApi;
  db: PluginDb;
  waitBus: SwarmWaitBus;
  tracker: ExternalWaitTracker;
  sessionIndex?: SwarmSessionIndex;
  journalTracker?: SwarmJournalSignalTracker;
  actor: SwarmActor;
  input: ExternalWaitInput;
  now: () => number;
  signal?: AbortSignal;
}): Promise<ExternalWaitOutput> {
  const { api, db, waitBus, tracker, sessionIndex, journalTracker, actor, input, now, signal } = params;
  const channel = input.channel ?? "main";
  const timeoutMs = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(0, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, input.limit ?? DEFAULT_PAGE_LIMIT));
  const includeEvents = input.includeEvents !== false;
  const ignoreAttention = input.ignoreAttention === true;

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

  const evaluate = async (liveEvents: readonly ExternalWaitEvent[]): Promise<ExternalWaitOutput | null> => {
    const at = now();
    const scan = scanExternalPosts(db, actor, input.mission, input.since, channel, limit, at);

    if (scan.items.length > 0) {
      let openRequests: ExternalWaitOpenRequest[] = [];
      if (!ignoreAttention) {
        const attention = await collectMissionAttention({
          api,
          db,
          missionId: input.mission,
          missionRun: scan.missionRun,
          sessionIndex,
          journalTracker,
          now: at,
        });
        openRequests = attention.openRequests;
      }
      return {
        mission: input.mission,
        state: "messages",
        items: scan.items,
        through: scan.through,
        head: scan.head,
        more: scan.more,
        ...(openRequests.length > 0 ? { openRequests } : {}),
      };
    }

    if (scan.terminal) {
      return {
        mission: input.mission,
        state: "closed",
        items: [],
        through: scan.through,
        head: scan.head,
        more: false,
      };
    }

    const liveAttention = liveEvents.filter(
      (ev) => ev.kind === "request-opened" || ev.kind === "worker-stalled",
    );
    const liveGeneral = liveEvents.filter(
      (ev) => ev.kind === "session-ended" || ev.kind === "state-changed",
    );

    if (!ignoreAttention) {
      const attention = await collectMissionAttention({
        api,
        db,
        missionId: input.mission,
        missionRun: scan.missionRun,
        sessionIndex,
        journalTracker,
        now: at,
      });
      if (
        attention.openRequests.length > 0 ||
        attention.stallEvents.length > 0 ||
        liveAttention.length > 0
      ) {
        const combinedEvents = dedupeEvents([
          ...attention.requestEvents,
          ...attention.stallEvents,
          ...liveAttention,
        ]);
        return {
          mission: input.mission,
          state: "attention",
          items: [],
          through: scan.through,
          head: scan.head,
          more: false,
          ...(attention.openRequests.length > 0 ? { openRequests: attention.openRequests } : {}),
          ...(combinedEvents.length > 0 ? { events: combinedEvents } : {}),
        };
      }
    }

    if (includeEvents && liveGeneral.length > 0) {
      const events = dedupeEvents(liveGeneral);
      return {
        mission: input.mission,
        state: "event",
        items: [],
        through: scan.through,
        head: scan.head,
        more: false,
        events,
      };
    }

    return null;
  };

  // Fast-path synchronous scan before acquiring long wait slot: enforces ACL immediately and handles
  // already-buffered messages, terminal missions, and zero-poll waits without holding a slot.
  const initialScan = scanExternalPosts(db, actor, input.mission, input.since, channel, limit, now());
  if (initialScan.items.length > 0) {
    let openRequests: ExternalWaitOpenRequest[] = [];
    if (!ignoreAttention) {
      const attention = await collectMissionAttention({
        api,
        db,
        missionId: input.mission,
        missionRun: initialScan.missionRun,
        sessionIndex,
        journalTracker,
        now: now(),
      });
      openRequests = attention.openRequests;
    }
    return {
      mission: input.mission,
      state: "messages",
      items: initialScan.items,
      through: initialScan.through,
      head: initialScan.head,
      more: initialScan.more,
      ...(openRequests.length > 0 ? { openRequests } : {}),
    };
  }
  if (initialScan.terminal) {
    return {
      mission: input.mission,
      state: "closed",
      items: [],
      through: initialScan.through,
      head: initialScan.head,
      more: false,
    };
  }
  if (timeoutMs === 0) {
    const zeroOut = await evaluate([]);
    if (zeroOut !== null) return zeroOut;
    return {
      mission: input.mission,
      state: "timeout",
      items: [],
      through: initialScan.through,
      head: initialScan.head,
      more: false,
    };
  }

  const releaseSlot = tracker.acquire(actor.principalId);
  try {
    return await new Promise<ExternalWaitOutput>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;
      let checking = false;
      let recheckNeeded = false;
      const pendingEvents: ExternalWaitEvent[] = [];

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

      const runCheckLoop = async () => {
        if (settled) return;
        if (!db.open) {
          finish({
            mission: input.mission,
            state: "timeout",
            items: [],
            through: input.since,
            head: initialScan.head,
            more: false,
          });
          return;
        }
        if (checking) {
          recheckNeeded = true;
          return;
        }
        checking = true;
        try {
          for (;;) {
            if (settled || !db.open) return;
            recheckNeeded = false;
            const snapshotEvents = pendingEvents.splice(0, pendingEvents.length);
            const out = await evaluate(snapshotEvents);
            if (settled) return;
            if (out !== null) {
              finish(out);
              return;
            }
            if (!recheckNeeded) {
              if (timedOut) {
                if (!db.open) {
                  finish({
                    mission: input.mission,
                    state: "timeout",
                    items: [],
                    through: input.since,
                    head: initialScan.head,
                    more: false,
                  });
                  return;
                }
                const finalScan = scanExternalPosts(db, actor, input.mission, input.since, channel, limit, now());
                finish({
                  mission: input.mission,
                  state: finalScan.terminal ? "closed" : "timeout",
                  items: [],
                  through: finalScan.through,
                  head: finalScan.head,
                  more: false,
                });
              }
              break;
            }
          }
        } catch (err) {
          fail(err);
        } finally {
          checking = false;
        }
      };

      const onAbort = () => {
        finish({
          mission: input.mission,
          state: "timeout",
          items: [],
          through: input.since,
          head: initialScan.head,
          more: false,
        });
      };

      // Subscribe BEFORE async initial scan & recheck to close the lost-wake window completely
      unsubscribe = waitBus.subscribe(input.mission, (ev) => {
        if (settled) return;
        if (ev.kind === "shutdown") {
          finish({
            mission: input.mission,
            state: "timeout",
            items: [],
            through: input.since,
            head: initialScan.head,
            more: false,
          });
          return;
        }
        if (ev.kind === "post") {
          if (channel !== "*" && ev.channel !== undefined && ev.channel !== channel) return;
          void runCheckLoop();
        } else if (ev.kind === "grant") {
          void runCheckLoop();
        } else if (ev.kind === "state") {
          if (ev.event !== undefined && includeEvents) {
            pendingEvents.push(ev.event);
          }
          void runCheckLoop();
        } else if (ev.kind === "attention") {
          if (ignoreAttention) return;
          if (ev.event !== undefined) pendingEvents.push(ev.event);
          void runCheckLoop();
        } else if (ev.kind === "event") {
          if (!includeEvents) return;
          if (ev.event !== undefined) pendingEvents.push(ev.event);
          void runCheckLoop();
        }
      });

      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }

      timer = setTimeout(() => {
        timedOut = true;
        void runCheckLoop();
      }, timeoutMs);

      // Initial full scan + recheck after installing subscriber
      void runCheckLoop();
    });
  } finally {
    releaseSlot();
  }
}
