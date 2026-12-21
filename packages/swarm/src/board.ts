import { and, asc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import { allowedExternalChannels } from "./acl.ts";
import type { SwarmActor } from "./acl.ts";
import { canonicalDigest } from "./external.ts";
import { enqueueWakeForMemberInTx } from "./commands.ts";
import { reviveStoppedMemberInTx } from "./recovery.ts";
import { sha256Hex } from "./artifacts.ts";
import type { SwarmArtifactRegistry, SwarmTx } from "./artifacts.ts";
import {
  CHANNEL_NAME_RE,
  DEFAULT_PAGE_LIMIT,
  INLINE_BODY_MAX_BYTES,
  MAX_PAGE_LIMIT,
  SwarmDeniedError,
  SwarmDomainError,
  TERMINAL_MISSION_STATES,
  READ_PAGE_MAX_BYTES,
  WAKE_BUNDLE_MAX_BYTES,
  WAKE_BUNDLE_MAX_POSTS,
  toLegacyMemberState,
} from "./contracts.ts";
import type {
  ActiveTool,
  ChannelView,
  GenericWait,
  MemberRole,
  MemberState,
  MemberView,
  MissionState,
  ModelSpec,
  PostAddresses,
  PostKind,
  PostView,
  RecentTool,
  WorkspaceMode,
} from "./contracts.ts";
import {
  swarmChannelsTable,
  swarmConversationTable,
  swarmCursorsTable,
  swarmFactsTable,
  swarmGenerationsTable,
  swarmGroupsTable,
  swarmInboxTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmPostsTable,
  swarmSegmentsTable,
  swarmSubscriptionsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { isMemberStoppedByUser } from "./forensics.ts";
import { SwarmChannelChanged, SwarmCursorAdvanced, SwarmPosted, SwarmWaitChanged } from "./records.ts";
import { escapeUntrustedTags } from "./untrusted.ts";

export interface ParsedTokens {
  readonly members: string[];
  readonly groups: string[];
  readonly channels: string[];
  readonly all: boolean;
  readonly refs: number[];
  readonly unknownDestinations: string[];
}

/**
 * Strip fenced code blocks, inline code spans, quoted reply lines (`> ...`), URLs, and emails
 * before extracting `@name`, `@prefix`, `@#channel`, `@all`, and `#seq` tokens (Section 3.3).
 */
export function parseBoardTokens(
  body: string,
  knownMembers: ReadonlySet<string>,
  knownGroups: ReadonlySet<string>,
  knownChannels: ReadonlySet<string>,
): ParsedTokens {
  // 1. Strip fenced code blocks (``` or ~~~)
  const lines = body.split(/\r?\n/);
  const keptLines: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
        continue;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        inFence = false;
        continue;
      }
    }
    if (inFence) continue;
    // Ignore quoted reply lines (`> ...`)
    if (/^\s*>/.test(line)) continue;
    keptLines.push(line);
  }

  let cleaned = keptLines.join("\n");
  // 2. Strip inline code spans (`...`)
  cleaned = cleaned.replace(/`[^`\n]+`/g, " ");
  // 3. Strip escaped tokens (\@foo, \#12)
  cleaned = cleaned.replace(/\\[@#]/g, " ");
  // 4. Strip URLs (http://, https://, ssh://, git://, ftp://)
  cleaned = cleaned.replace(/\b(?:https?|ssh|git|ftp):\/\/\S+/gi, " ");
  // 5. Strip email addresses (user@domain.tld)
  cleaned = cleaned.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, " ");

  const members = new Set<string>();
  const groups = new Set<string>();
  const channels = new Set<string>();
  const refs = new Set<number>();
  const unknownDestinations = new Set<string>();
  let all = false;

  // Channel mentions: @#channel
  const chanRe = /(^|[^\w./-])@#([a-z][a-z0-9-]{0,47})\b/g;
  for (const match of cleaned.matchAll(chanRe)) {
    const ch = match[2]!;
    if (knownChannels.has(ch)) {
      channels.add(ch);
    } else {
      unknownDestinations.add(`@#${ch}`);
    }
  }

  // Member / group / @all mentions
  const mentionRe = /(^|[^\w./-])@([a-z][a-z0-9-]{0,47})\b/g;
  for (const match of cleaned.matchAll(mentionRe)) {
    const token = match[2]!;
    if (token === "all") {
      all = true;
    } else if (knownMembers.has(token)) {
      members.add(token);
    } else if (knownGroups.has(token)) {
      groups.add(token);
    } else {
      unknownDestinations.add(`@${token}`);
    }
  }

  // Citations: #42 (not preceded by @ or word/path char)
  const refRe = /(^|[^\w@./-])#([1-9][0-9]{0,8})\b/g;
  for (const match of cleaned.matchAll(refRe)) {
    const num = Number(match[2]!);
    if (Number.isSafeInteger(num) && num > 0) {
      refs.add(num);
    }
  }

  return {
    members: [...members].sort(),
    groups: [...groups].sort(),
    channels: [...channels].sort(),
    all,
    refs: [...refs].sort((a, b) => a - b),
    unknownDestinations: [...unknownDestinations].sort(),
  };
}

function suggestClosest(token: string, candidates: readonly string[]): string[] {
  const bare = token.replace(/^@#?/, "");
  return candidates
    .filter((c) => c.startsWith(bare.slice(0, 2)) || bare.startsWith(c.slice(0, 2)) || levenshtein(bare, c) <= 3)
    .slice(0, 3);
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i += 1) {
    let prev = i - 1;
    dp[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const tmp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n]!;
}

export function previewOfBody(body: string): string {
  const oneLine = escapeUntrustedTags(body.replace(/\s+/g, " ").trim());
  return oneLine.length <= 160 ? oneLine : `${oneLine.slice(0, 157)}...`;
}

export function makePostInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  actor: SwarmActor;
  key: string;
  channel?: string;
  body: string;
  kind?: PostKind;
  refs?: readonly number[];
  replyTo?: number;
  now: number;
  suppressRecipient?: string;
  bypassMemberCheck?: boolean;
}): {
  rev: number;
  seq: number;
  recipientCount: number;
  recipients?: Array<{ name: string; state: MemberState; lastActiveAgeMs: number }>;
  rootSeq?: number;
} {
  const { tx, artifacts, missionId, actor, key, body, now } = params;
  const channel = params.channel ?? "main";
  const kind: PostKind = params.kind ?? "message";

  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) {
    throw new SwarmDeniedError("mission-not-found", "Access denied");
  }
  if (TERMINAL_MISSION_STATES.has(mission.state as MissionState) || mission.state === "closing") {
    throw new SwarmDomainError({
      status: "invalid",
      code: "mission-closed",
      message: "Closed missions are read-only",
    });
  }

  const author = actor.kind === "member" ? actor.memberName : actor.badge;
  const authorKind: PostView["authorKind"] =
    actor.kind === "member"
      ? "member"
      : actor.kind === "owner"
        ? "owner"
        : actor.kind === "internal" || actor.kind === "supervisor"
          ? "system"
          : "external";
  const authorGen = actor.kind === "member" ? actor.generation : null;

  // Idempotency check on (m, author, op=key) BEFORE allocating seq
  const opDigest = canonicalDigest({ channel, body, kind, refs: params.refs ?? [], replyTo: params.replyTo ?? null });
  const existingPost = tx
    .select()
    .from(swarmPostsTable)
    .where(and(eq(swarmPostsTable.m, missionId), eq(swarmPostsTable.author, author), eq(swarmPostsTable.op, key)))
    .get();
  if (existingPost !== undefined) {
    const existingBody = existingPost.inlineBody ?? "";
    const existingRefs = JSON.parse(existingPost.refs) as number[];
    const existingConv = tx
      .select()
      .from(swarmConversationTable)
      .where(and(eq(swarmConversationTable.m, missionId), eq(swarmConversationTable.seq, existingPost.seq)))
      .get();
    const existingDigest = canonicalDigest({
      channel: existingPost.channel,
      body: existingBody || existingPost.preview,
      kind: existingPost.kind,
      refs: params.refs ?? existingRefs,
      replyTo: existingConv?.parentSeq ?? null,
    });
    // Compare body digest via artifact if body exceeded inline limit
    const existingArt = artifacts.getScopedArtifact(tx, existingPost.bodyRef, { mission: missionId });
    const incomingBodyDigest = sha256Hex(new TextEncoder().encode(body));
    if (
      existingPost.channel !== channel ||
      existingPost.kind !== kind ||
      existingArt.digest !== incomingBodyDigest ||
      (existingConv?.parentSeq ?? null) !== (params.replyTo ?? null)
    ) {
      throw new SwarmDomainError({
        status: "conflict",
        code: "idempotency-conflict",
        message: `Post key "${key}" was already used with a different payload`,
        currentRev: mission.rev,
      });
    }
    void opDigest;
    void existingDigest;
    const existingInbox = tx
      .select({ member: swarmInboxTable.member })
      .from(swarmInboxTable)
      .where(and(eq(swarmInboxTable.m, missionId), eq(swarmInboxTable.seq, existingPost.seq)))
      .all();
    const existingNames = existingInbox.map((row) => row.member);
    const existingMembers = existingNames.length === 0
      ? []
      : tx
          .select({ name: swarmMembersTable.name, state: swarmMembersTable.state, lastActive: swarmMembersTable.lastActive })
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, missionId), inArray(swarmMembersTable.name, existingNames)))
          .all();
    const existingByName = new Map(existingMembers.map((m) => [m.name, m]));
    const replayRecipients = existingNames
      .map((name) => existingByName.get(name))
      .filter((m): m is (typeof existingMembers)[number] => m !== undefined)
      .map((m) => ({
        name: m.name,
        state: m.state as MemberState,
        lastActiveAgeMs: Math.max(0, now - m.lastActive),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 16);
    return {
      rev: mission.rev,
      seq: existingPost.seq,
      recipientCount: existingInbox.length,
      ...(replayRecipients.length > 0 ? { recipients: replayRecipients } : {}),
      ...(existingConv ? { rootSeq: existingConv.rootSeq } : {}),
    };
  }

  // Channel validation
  const chRow = tx
    .select()
    .from(swarmChannelsTable)
    .where(and(eq(swarmChannelsTable.m, missionId), eq(swarmChannelsTable.name, channel)))
    .get();
  if (chRow === undefined) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "channel-not-found",
      message: `Channel "${channel}" does not exist in this mission`,
    });
  }
  if (chRow.state === "archived") {
    throw new SwarmDomainError({
      status: "invalid",
      code: "channel-archived",
      message: `Channel "${channel}" is archived and read-only`,
    });
  }

  // Validate replyTo exists in SAME mission and is readable by caller
  let rootSeq: number | null = null;
  let replyAuthor: string | undefined;
  if (params.replyTo !== undefined) {
    const parentPost = tx
      .select()
      .from(swarmPostsTable)
      .where(and(eq(swarmPostsTable.m, missionId), eq(swarmPostsTable.seq, params.replyTo)))
      .get();
    if (parentPost === undefined) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "invalid-reply-to",
        message: `replyTo #${params.replyTo} does not exist in this mission`,
      });
    }
    if (!canActorReadPostInTx(tx, missionId, actor, parentPost, now)) {
      throw new SwarmDeniedError("reply-to-unreadable", "Access denied");
    }
    const parentConv = tx
      .select()
      .from(swarmConversationTable)
      .where(and(eq(swarmConversationTable.m, missionId), eq(swarmConversationTable.seq, params.replyTo)))
      .get();
    rootSeq = parentConv?.rootSeq ?? params.replyTo;
    if (parentPost.authorKind === "member") replyAuthor = parentPost.author;
  }

  // Load mission members, groups, channels for token resolution
  const memberRows = tx
    .select()
    .from(swarmMembersTable)
    .where(eq(swarmMembersTable.m, missionId))
    .all();
  const groupRows = tx
    .select()
    .from(swarmGroupsTable)
    .where(eq(swarmGroupsTable.m, missionId))
    .all();
  const channelRows = tx
    .select()
    .from(swarmChannelsTable)
    .where(eq(swarmChannelsTable.m, missionId))
    .all();

  const knownMembers = new Set(memberRows.map((r) => r.name));
  const knownGroups = new Set(groupRows.map((r) => r.alias));
  const knownChannels = new Set(channelRows.map((r) => r.name));

  const parsed = parseBoardTokens(body, knownMembers, knownGroups, knownChannels);
  if (parsed.unknownDestinations.length > 0 && !params.bypassMemberCheck) {
    const allTargets = [...knownMembers, ...knownGroups, ...knownChannels];
    const suggestions = parsed.unknownDestinations.flatMap((u) => suggestClosest(u, allTargets));
    throw new SwarmDomainError({
      status: "invalid",
      code: "unknown-destination",
      message: `Unknown destination(s): ${parsed.unknownDestinations.join(", ")}${
        suggestions.length > 0 ? `. Did you mean: ${[...new Set(suggestions)].join(", ")}?` : ""
      }`,
    });
  }

  // @all rules: Owner or Coordinator ONLY, required kind "contract" or "rule". Never external or worker!
  if (parsed.all) {
    const allowedAll =
      actor.kind === "owner" ||
      actor.kind === "internal" ||
      (actor.kind === "member" && actor.role === "coordinator");
    if (!allowedAll) {
      throw new SwarmDeniedError("all-mention-forbidden", "Only owner or coordinator may use @all");
    }
    if (kind !== "contract" && kind !== "rule") {
      throw new SwarmDomainError({
        status: "invalid",
        code: "all-requires-contract-or-rule",
        message: "@all requires post kind 'contract' or 'rule'",
      });
    }
  }

  // Monitor/narrator role restriction (Section 3.8: cited alert only)
  if (actor.kind === "member" && (actor.role === "monitor" || actor.role === "narrator")) {
    if (kind !== "alert" || (parsed.refs.length === 0 && (params.refs?.length ?? 0) === 0)) {
      throw new SwarmDeniedError("monitor-post-restricted", "Monitor may only post cited alerts");
    }
  }

  // Combine inline refs + explicit refs
  const allRefs = [...new Set([...parsed.refs, ...(params.refs ?? [])])].sort((a, b) => a - b);

  // Allocate next mission-local seq & bump rev
  const seq = mission.boardSeq + 1;
  const nextRev = mission.rev + 1;

  const bodyBytes = new TextEncoder().encode(body);
  const storedArt = artifacts.storeTextInTx(tx, {
    mission: missionId,
    owner: actor.principalId,
    rootId: mission.rootId,
    purpose: "post",
    text: body,
    now,
  });
  const inlineBody = bodyBytes.byteLength <= INLINE_BODY_MAX_BYTES ? body : null;
  const preview = previewOfBody(body);
  const addresses: PostAddresses = {
    members: parsed.members,
    groups: parsed.groups,
    channels: parsed.channels,
    all: parsed.all,
  };

  tx.insert(swarmPostsTable)
    .values({
      m: missionId,
      seq,
      channel,
      author,
      authorKind,
      gen: authorGen,
      kind,
      bodyRef: storedArt.ref,
      inlineBody,
      preview,
      refs: JSON.stringify(allRefs),
      addresses: JSON.stringify(addresses),
      created: now,
      op: key,
    })
    .run();

  const resolvedRootSeq = rootSeq ?? seq;
  const audience = parsed.all
    ? "all"
    : parsed.members.length > 0
      ? parsed.members.join(",")
      : parsed.groups.length > 0
        ? parsed.groups.join(",")
        : `channel:${channel}`;

  tx.insert(swarmConversationTable)
    .values({
      m: missionId,
      seq,
      parentSeq: params.replyTo ?? null,
      rootSeq: resolvedRootSeq,
      audience,
    })
    .run();

  // Compute recipient snapshot (active/waiting/etc., exclude killed/retiring and sender)
  const recipients = new Map<string, string>(); // memberName -> reason
  const eligibleMembers = memberRows.filter(
    (m) => m.state !== "killed" && m.state !== "retiring" && m.name !== author && m.name !== params.suppressRecipient,
  );
  const eligibleByName = new Map(eligibleMembers.map((m) => [m.name, m]));

  // Direct @name
  for (const name of parsed.members) {
    if (eligibleByName.has(name)) {
      recipients.set(name, "mention");
    }
  }

  // Group @prefix (exact numbered group membership via groupId, NO substring matching!)
  for (const alias of parsed.groups) {
    for (const m of eligibleMembers) {
      if (m.groupId === alias && !recipients.has(m.name)) {
        recipients.set(m.name, `group:${alias}`);
      }
    }
  }

  // @#channel subscriber snapshot independent of posting channel
  for (const targetChannel of parsed.channels) {
    const subs = tx
      .select()
      .from(swarmSubscriptionsTable)
      .where(
        and(
          eq(swarmSubscriptionsTable.m, missionId),
          eq(swarmSubscriptionsTable.channel, targetChannel),
          isNull(swarmSubscriptionsTable.toSeq),
        ),
      )
      .all();
    for (const s of subs) {
      if (eligibleByName.has(s.member) && !recipients.has(s.member)) {
        recipients.set(s.member, `channel-mention:${targetChannel}`);
      }
    }
  }

  // @all broadcast
  if (parsed.all) {
    for (const m of eligibleMembers) {
      if (!recipients.has(m.name)) {
        recipients.set(m.name, "all");
      }
    }
  }

  // Ordinary channel posts wake members with mentions_only:false who see the channel
  // System events do not wake models unless explicitly routed (Section 3.3)
  if (kind !== "system") {
    const channelSubs = new Set(
      tx
        .select()
        .from(swarmSubscriptionsTable)
        .where(
          and(
            eq(swarmSubscriptionsTable.m, missionId),
            eq(swarmSubscriptionsTable.channel, channel),
            isNull(swarmSubscriptionsTable.toSeq),
          ),
        )
        .all()
        .map((s) => s.member),
    );
    for (const m of eligibleMembers) {
      if (recipients.has(m.name)) continue;
      const seesChannel =
        channel === "main" ||
        m.role === "coordinator" ||
        m.role === "monitor" ||
        m.role === "narrator" ||
        channelSubs.has(m.name);
      if (!seesChannel) continue;
      // A reply addresses its immediate author. It neither grants cross-channel
      // access nor wakes everyone who ever took part in the thread.
      if (m.name === replyAuthor) {
        recipients.set(m.name, "reply");
        continue;
      }
      const policy = JSON.parse(m.policy) as { waitMode?: "mentions" | "all" };
      if (policy.waitMode === "all") {
        recipients.set(m.name, `channel:${channel}`);
      }
    }
  }

  // Insert inbox rows
  for (const [memberName, reason] of recipients) {
    tx.insert(swarmInboxTable)
      .values({
        m: missionId,
        member: memberName,
        seq,
        reason,
        state: "pending",
        op: null,
        ackAt: null,
      })
      .run();
  }

  // Update author's lastPost & mission counters
  if (actor.kind === "member") {
    tx.update(swarmMembersTable)
      .set({ lastPost: seq, lastActive: now, rev: sql`${swarmMembersTable.rev} + 1` })
      .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, actor.memberId)))
      .run();
  }

  tx.update(swarmMissionsTable)
    .set({
      boardSeq: seq,
      rev: nextRev,
      updated: now,
      lastActivityAt: now,
    })
    .where(eq(swarmMissionsTable.id, missionId))
    .run();

  const actionable = mission.state === "running" && recipients.size > 0;
  emitSwarmRecord(
    tx,
    SwarmPosted,
    {
      v: 1,
      mission: missionId,
      rev: nextRev,
      at: now,
      actorId: actor.principalId,
      epoch: mission.epoch,
      seq,
      channel,
      kind,
      author,
      recipientCount: recipients.size,
      ...(params.replyTo === undefined ? {} : { replyTo: params.replyTo }),
    },
    {
      mission: missionId,
      rev: nextRev,
      at: now,
      actorId: actor.principalId,
      epoch: mission.epoch,
      sections: ["board", "overview"],
      entityIds: [`seq:${seq}`, `channel:${channel}`],
      actionable,
    },
  );

  let finalRev = nextRev;
  if (mission.state === "running" && recipients.size > 0) {
    for (const [memberName, deliveryReason] of recipients) {
      const recipient = eligibleByName.get(memberName);
      if (recipient === undefined) continue;
      if (recipient.state === "waiting" && !isMemberStoppedByUser(recipient)) {
        const woke = enqueueWakeForMemberInTx({
          tx,
          artifacts,
          missionId,
          member: recipient,
          actorId: "handler:swarm/board",
          now,
        });
        if (woke !== null) finalRev = woke.rev;
      } else if (
        recipient.state === "stopped" &&
        !isMemberStoppedByUser(recipient) &&
        !deliveryReason.startsWith("channel:")
      ) {
        const revived = reviveStoppedMemberInTx({
          tx,
          artifacts,
          missionId,
          member: recipient,
          actor: { kind: "internal", principalId: "handler:swarm/board", badge: "system" },
          key: `revive:${memberName}:g${recipient.gen + 1}:seq${seq}`,
          now,
          recoveryNote: `Revived by board ${deliveryReason} (#${seq}).`,
        });
        if (revived !== null) finalRev = revived.rev;
      }
    }
  }

  const recipientDetails = [...recipients.keys()]
    .map((name) => eligibleByName.get(name))
    .filter((m): m is (typeof eligibleMembers)[number] => m !== undefined)
    .map((m) => ({
      name: m.name,
      state: m.state as MemberState,
      lastActiveAgeMs: Math.max(0, now - m.lastActive),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 16);

  return {
    rev: finalRev,
    seq,
    recipientCount: recipients.size,
    ...(recipientDetails.length > 0 ? { recipients: recipientDetails } : {}),
    ...(params.replyTo !== undefined ? { rootSeq: resolvedRootSeq } : {}),
  };
}

export function canActorReadPostInTx(
  dbOrTx: PluginDb | SwarmTx,
  missionId: string,
  actor: SwarmActor,
  post: typeof swarmPostsTable.$inferSelect,
  now: number,
): boolean {
  if (actor.kind === "owner" || actor.kind === "internal" || actor.kind === "supervisor") return true;
  const client = "client" in dbOrTx ? dbOrTx.client : dbOrTx;
  if (actor.kind === "external") {
    const allowed = allowedExternalChannels(
      dbOrTx as PluginDb,
      actor.principalId,
      missionId,
      "read",
      now,
    );
    return allowed === "*" || allowed.has(post.channel);
  }
  // Bound member
  if (actor.role === "coordinator" || actor.role === "monitor" || actor.role === "narrator") return true;
  if (post.channel === "main" || post.author === actor.memberName) return true;
  // Subscribed to post.channel?
  const sub = client
    .select()
    .from(swarmSubscriptionsTable)
    .where(
      and(
        eq(swarmSubscriptionsTable.m, missionId),
        eq(swarmSubscriptionsTable.channel, post.channel),
        eq(swarmSubscriptionsTable.member, actor.memberName),
        isNull(swarmSubscriptionsTable.toSeq),
      ),
    )
    .get();
  if (sub !== undefined) return true;
  // Cross-channel explicit address gives access to THAT post only (Section 3.3)
  const inbox = client
    .select()
    .from(swarmInboxTable)
    .where(
      and(
        eq(swarmInboxTable.m, missionId),
        eq(swarmInboxTable.member, actor.memberName),
        eq(swarmInboxTable.seq, post.seq),
      ),
    )
    .get();
  return inbox !== undefined;
}

export function handleChannelOp(params: {
  db: PluginDb;
  missionId: string;
  actor: SwarmActor;
  op: "create" | "list" | "subscribe" | "unsubscribe" | "archive";
  name?: string;
  member?: string;
  now: number;
}): { rev: number; channel?: ChannelView; items?: ChannelView[]; asOf: number } {
  const { db, missionId, actor, op, now } = params;
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  if (op === "list") {
    const rows = db.client
      .select()
      .from(swarmChannelsTable)
      .where(eq(swarmChannelsTable.m, missionId))
      .orderBy(asc(swarmChannelsTable.name))
      .all();
    const subs = db.client
      .select()
      .from(swarmSubscriptionsTable)
      .where(and(eq(swarmSubscriptionsTable.m, missionId), isNull(swarmSubscriptionsTable.toSeq)))
      .all();
    const subsByChannel = new Map<string, string[]>();
    for (const s of subs) {
      const list = subsByChannel.get(s.channel) ?? [];
      list.push(s.member);
      subsByChannel.set(s.channel, list);
    }
    const items: ChannelView[] = rows.map((r) => ({
      name: r.name,
      state: r.state as "active" | "archived",
      creator: r.creator,
      subscribers: (subsByChannel.get(r.name) ?? []).sort(),
      rev: r.rev,
    }));
    return { rev: mission.rev, items, asOf: now };
  }

  if (params.name === undefined || !CHANNEL_NAME_RE.test(params.name)) {
    throw new SwarmDomainError({
      status: "invalid",
      code: "invalid-channel-name",
      message: "Channel name must match [a-z][a-z0-9-]{0,47}",
    });
  }
  const channelName = params.name;

  if (actor.kind === "member" && (actor.role === "monitor" || actor.role === "narrator")) {
    throw new SwarmDeniedError("monitor-channel-readonly", "Access denied");
  }
  if (op === "archive") {
    const canArchive =
      actor.kind === "owner" || (actor.kind === "member" && actor.role === "coordinator");
    if (!canArchive) {
      throw new SwarmDeniedError("archive-denied", "Only owner or coordinator can archive channels");
    }
    if (channelName === "main") {
      throw new SwarmDomainError({
        status: "invalid",
        code: "cannot-archive-main",
        message: "The main channel cannot be archived",
      });
    }
  }

  const targetMember =
    params.member ?? (actor.kind === "member" ? actor.memberName : undefined);

  if (
    (op === "subscribe" || op === "unsubscribe") &&
    actor.kind === "member" &&
    actor.role !== "coordinator" &&
    targetMember !== actor.memberName
  ) {
    throw new SwarmDeniedError("self-subscribe-only", "Workers may only manage their own subscriptions");
  }

  return db.transaction((tx) => {
    const curMission = tx
      .select()
      .from(swarmMissionsTable)
      .where(eq(swarmMissionsTable.id, missionId))
      .get()!;
    if (TERMINAL_MISSION_STATES.has(curMission.state as MissionState)) {
      throw new SwarmDomainError({
        status: "invalid",
        code: "mission-closed",
        message: "Closed missions are read-only",
      });
    }
    const nextRev = curMission.rev + 1;

    if (op === "create") {
      const existing = tx
        .select()
        .from(swarmChannelsTable)
        .where(and(eq(swarmChannelsTable.m, missionId), eq(swarmChannelsTable.name, channelName)))
        .get();
      if (existing !== undefined) {
        throw new SwarmDomainError({
          status: "conflict",
          code: "channel-exists",
          message: `Channel "${channelName}" already exists`,
          currentRev: curMission.rev,
        });
      }
      tx.insert(swarmChannelsTable)
        .values({
          m: missionId,
          name: channelName,
          state: "active",
          creator: actor.badge,
          rev: 1,
        })
        .run();
      if (actor.kind === "member") {
        tx.insert(swarmSubscriptionsTable)
          .values({
            m: missionId,
            channel: channelName,
            member: actor.memberName,
            fromSeq: curMission.boardSeq,
            toSeq: null,
          })
          .run();
      }
    } else {
      const ch = tx
        .select()
        .from(swarmChannelsTable)
        .where(and(eq(swarmChannelsTable.m, missionId), eq(swarmChannelsTable.name, channelName)))
        .get();
      if (ch === undefined) {
        throw new SwarmDomainError({
          status: "invalid",
          code: "channel-not-found",
          message: `Channel "${channelName}" does not exist`,
        });
      }
      if (op === "archive") {
        tx.update(swarmChannelsTable)
          .set({ state: "archived", rev: ch.rev + 1 })
          .where(and(eq(swarmChannelsTable.m, missionId), eq(swarmChannelsTable.name, channelName)))
          .run();
      } else if (op === "subscribe") {
        if (ch.state === "archived") {
          throw new SwarmDomainError({
            status: "invalid",
            code: "channel-archived",
            message: `Cannot subscribe to archived channel "${channelName}"`,
          });
        }
        if (targetMember === undefined) {
          throw new SwarmDomainError({
            status: "invalid",
            code: "member-required",
            message: "Member name is required for subscription",
          });
        }
        const memberRow = tx
          .select()
          .from(swarmMembersTable)
          .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.name, targetMember)))
          .get();
        if (memberRow === undefined || memberRow.state === "killed") {
          throw new SwarmDomainError({
            status: "invalid",
            code: "member-not-found",
            message: `Active member "${targetMember}" not found`,
          });
        }
        const openSub = tx
          .select()
          .from(swarmSubscriptionsTable)
          .where(
            and(
              eq(swarmSubscriptionsTable.m, missionId),
              eq(swarmSubscriptionsTable.channel, channelName),
              eq(swarmSubscriptionsTable.member, targetMember),
              isNull(swarmSubscriptionsTable.toSeq),
            ),
          )
          .get();
        if (openSub === undefined) {
          tx.insert(swarmSubscriptionsTable)
            .values({
              m: missionId,
              channel: channelName,
              member: targetMember,
              fromSeq: curMission.boardSeq,
              toSeq: null,
            })
            .onConflictDoUpdate({
              target: [
                swarmSubscriptionsTable.m,
                swarmSubscriptionsTable.channel,
                swarmSubscriptionsTable.member,
                swarmSubscriptionsTable.fromSeq,
              ],
              set: { toSeq: null },
            })
            .run();
        }
      } else if (op === "unsubscribe") {
        if (ch.state === "archived") {
          throw new SwarmDomainError({
            status: "invalid",
            code: "channel-archived",
            message: `Subscriptions on archived channel "${channelName}" are frozen`,
          });
        }
        if (targetMember === undefined) {
          throw new SwarmDomainError({
            status: "invalid",
            code: "member-required",
            message: "Member name is required for unsubscribe",
          });
        }
        tx.update(swarmSubscriptionsTable)
          .set({ toSeq: curMission.boardSeq })
          .where(
            and(
              eq(swarmSubscriptionsTable.m, missionId),
              eq(swarmSubscriptionsTable.channel, channelName),
              eq(swarmSubscriptionsTable.member, targetMember),
              isNull(swarmSubscriptionsTable.toSeq),
            ),
          )
          .run();
      }
    }

    tx.update(swarmMissionsTable)
      .set({ rev: nextRev, updated: now })
      .where(eq(swarmMissionsTable.id, missionId))
      .run();

    emitSwarmRecord(
      tx,
      SwarmChannelChanged,
      {
        v: 1,
        mission: missionId,
        rev: nextRev,
        at: now,
        actorId: actor.principalId,
        epoch: curMission.epoch,
        channel: channelName,
        op,
        ...(targetMember === undefined ? {} : { member: targetMember }),
      },
      {
        mission: missionId,
        rev: nextRev,
        at: now,
        actorId: actor.principalId,
        epoch: curMission.epoch,
        sections: ["board"],
        entityIds: [`channel:${channelName}`],
        actionable: false,
      },
    );

    const updated = tx
      .select()
      .from(swarmChannelsTable)
      .where(and(eq(swarmChannelsTable.m, missionId), eq(swarmChannelsTable.name, channelName)))
      .get()!;
    const openSubs = tx
      .select()
      .from(swarmSubscriptionsTable)
      .where(
        and(
          eq(swarmSubscriptionsTable.m, missionId),
          eq(swarmSubscriptionsTable.channel, channelName),
          isNull(swarmSubscriptionsTable.toSeq),
        ),
      )
      .all()
      .map((s) => s.member)
      .sort();

    return {
      rev: nextRev,
      channel: {
        name: updated.name,
        state: updated.state as "active" | "archived",
        creator: updated.creator,
        subscribers: openSubs,
        rev: updated.rev,
      },
      asOf: now,
    };
  });
}

function mergeSparseRanges(ranges: [number, number][], seqs: number[]): [number, number][] {
  const all = [...ranges];
  for (const s of seqs) all.push([s, s]);
  if (all.length === 0) return [];
  all.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [all[0]!];
  for (let i = 1; i < all.length; i += 1) {
    const cur = all[i]!;
    const last = merged[merged.length - 1]!;
    if (cur[0] <= last[1] + 1) {
      last[1] = Math.max(last[1], cur[1]);
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

export function buildMemberView(
  dbOrTx: PluginDb | SwarmTx,
  missionId: string,
  member: typeof swarmMembersTable.$inferSelect,
): MemberView {
  const client = "client" in dbOrTx ? dbOrTx.client : dbOrTx;
  const genRow = client
    .select()
    .from(swarmGenerationsTable)
    .where(
      and(
        eq(swarmGenerationsTable.m, missionId),
        eq(swarmGenerationsTable.member, member.id),
        eq(swarmGenerationsTable.gen, member.gen),
      ),
    )
    .get();
  const wsRow = client
    .select()
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, member.workspace)))
    .get();
  const pendingInboxCount =
    client
      .select({ count: sql<number>`count(*)` })
      .from(swarmInboxTable)
      .where(
        and(
          eq(swarmInboxTable.m, missionId),
          eq(swarmInboxTable.member, member.name),
          inArray(swarmInboxTable.state, ["pending", "claimed"]),
        ),
      )
      .get()?.count ?? 0;

  const cursorRows = client
    .select()
    .from(swarmCursorsTable)
    .where(and(eq(swarmCursorsTable.m, missionId), eq(swarmCursorsTable.member, member.name)))
    .all();
  const lastReadSeq = cursorRows.reduce((max, c) => Math.max(max, c.throughSeq), 0);

  const model = JSON.parse(member.model) as ModelSpec;
  const policy = JSON.parse(member.policy) as { ownedPaths?: string[]; currentNodeId?: string | null; currentActivity?: string | null };
  const wait = member.wait === null ? null : (JSON.parse(member.wait) as GenericWait);
  const state = member.state as MemberState;
  const displayLabel = `[${model.model}${model.effort ? ` ${model.effort}` : ""}] ${member.name}`;

  // Populate activeTool & recentTools (max 4) strictly from current generation's swarm_facts
  const genSegments = client
    .select({
      id: swarmSegmentsTable.id,
      started: swarmSegmentsTable.started,
      ended: swarmSegmentsTable.ended,
    })
    .from(swarmSegmentsTable)
    .where(
      and(
        eq(swarmSegmentsTable.m, missionId),
        eq(swarmSegmentsTable.member, member.name),
        eq(swarmSegmentsTable.gen, member.gen),
      ),
    )
    .all();

  let activeTool: ActiveTool | null = null;
  let recentTools: RecentTool[] = [];
  if (genSegments.length > 0) {
    const segIds = genSegments.map((s) => s.id);
    const segById = new Map(genSegments.map((s) => [s.id, s]));
    const toolFacts = client
      .select()
      .from(swarmFactsTable)
      .where(
        and(
          eq(swarmFactsTable.m, missionId),
          eq(swarmFactsTable.kind, "tool-call"),
          inArray(swarmFactsTable.segment, segIds),
        ),
      )
      .all();

    const parsedTools: Array<{
      tool: string;
      status: string;
      started: number;
      at: number;
      openSegment: boolean;
      sourceKey: string;
    }> = [];

    for (const f of toolFacts) {
      const seg = segById.get(f.segment);
      const p = JSON.parse(f.payload) as {
        tool?: string;
        status?: string;
        started?: number;
        ended?: number | null;
      };
      if (typeof p.tool !== "string" || p.tool.length === 0) continue;
      const started = typeof p.started === "number" ? p.started : (seg?.started ?? member.lastActive);
      const ended = typeof p.ended === "number" ? p.ended : null;
      const at = ended ?? started;
      const status = typeof p.status === "string" && p.status.length > 0 ? p.status : "done";
      parsedTools.push({
        tool: p.tool,
        status,
        started,
        at,
        openSegment: seg?.ended === null,
        sourceKey: f.sourceKey,
      });
    }

    parsedTools.sort(
      (a, b) => b.at - a.at || b.started - a.started || b.sourceKey.localeCompare(a.sourceKey),
    );

    if (state === "working") {
      const pending = parsedTools.find((t) => t.status === "pending" && t.openSegment);
      if (pending !== undefined) {
        activeTool = { tool: pending.tool, status: pending.status, started: pending.started };
      }
    }

    recentTools = parsedTools.slice(0, 4).map((t) => ({
      tool: t.tool,
      status: t.status,
      at: t.at,
    }));
  }

  return {
    id: member.id,
    name: member.name,
    displayLabel,
    role: member.role as MemberRole,
    parent: member.parent,
    groupId: member.groupId,
    generation: member.gen,
    model,
    state,
    legacyState: toLegacyMemberState(state),
    session: genRow?.session ?? null,
    workspaceId: member.workspace,
    workspaceMode: (wsRow?.mode ?? "inherit") as WorkspaceMode,
    ownedPaths: policy.ownedPaths ?? [],
    wait,
    reason: member.reason,
    pendingInboxCount,
    lastReadSeq,
    lastPostSeq: member.lastPost,
    lastActive: member.lastActive,
    rev: member.rev,
    handoffMode: (genRow?.handoffMode as MemberView["handoffMode"]) ?? null,
    currentNodeId: policy.currentNodeId ?? null,
    currentActivity: policy.currentActivity ?? null,
    activeTool,
    recentTools,
  };
}

function hydratePostView(
  dbOrTx: PluginDb | SwarmTx,
  missionId: string,
  row: typeof swarmPostsTable.$inferSelect,
): PostView {
  const client = "client" in dbOrTx ? dbOrTx.client : dbOrTx;
  const conv = client
    .select()
    .from(swarmConversationTable)
    .where(and(eq(swarmConversationTable.m, missionId), eq(swarmConversationTable.seq, row.seq)))
    .get();
  const addresses = JSON.parse(row.addresses) as PostAddresses;
  const refs = JSON.parse(row.refs) as number[];
  const inboxRows = client
    .select()
    .from(swarmInboxTable)
    .where(and(eq(swarmInboxTable.m, missionId), eq(swarmInboxTable.seq, row.seq)))
    .all();

  let deliveryState: PostView["deliveryState"] = "accepted";
  if (inboxRows.length > 0) {
    if (inboxRows.every((r) => r.state === "seen")) deliveryState = "seen";
    else if (inboxRows.some((r) => r.state === "delivered" || r.state === "seen")) deliveryState = "delivered";
    else deliveryState = "pending";
  }

  return {
    seq: row.seq,
    channel: row.channel,
    author: row.author,
    authorKind: row.authorKind as PostView["authorKind"],
    generation: row.gen,
    kind: row.kind as PostKind,
    ...(row.inlineBody !== null ? { body: row.inlineBody } : { truncated: true }),
    bodyRef: row.bodyRef,
    preview: escapeUntrustedTags(row.preview),
    refs,
    addresses,
    replyTo: conv?.parentSeq ?? null,
    rootSeq: conv?.rootSeq ?? null,
    deliveryState,
    recipientCount: inboxRows.length,
    created: row.created,
  };
}

/**
 * Read mission board posts oldest-first with filter-scoped cursors and sparse `#seq` lookup (Section 3.3).
 * Targeted `seqs` lookups NEVER advance sequential `throughSeq` (reading #99 never acks unseen #12).
 */
export function readBoard(params: {
  db: PluginDb;
  missionId: string;
  actor: SwarmActor;
  since?: number;
  limit?: number;
  seqs?: readonly number[];
  channel?: string;
  status?: boolean;
  now: number;
}):
  | { mission: string; rev: number; asOf: number; roster: MemberView[] }
  | {
      mission: string;
      items: PostView[];
      next?: string;
      asOf: number;
      rev: number;
      through: number;
      head: number;
    } {
  const { db, missionId, actor, now } = params;
  const mission = db.client
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

  if (params.status === true) {
    const members = db.client
      .select()
      .from(swarmMembersTable)
      .where(eq(swarmMembersTable.m, missionId))
      .orderBy(asc(swarmMembersTable.name))
      .all();
    return {
      mission: missionId,
      rev: mission.rev,
      asOf: now,
      roster: members.map((m) => buildMemberView(db, missionId, m)),
    };
  }

  const head = mission.boardSeq;
  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, params.limit ?? DEFAULT_PAGE_LIMIT));

  // Targeted sparse lookup (`seqs`) — does NOT advance sequential `throughSeq`!
  if (params.seqs !== undefined && params.seqs.length > 0) {
    const uniqueSeqs = [...new Set(params.seqs)].sort((a, b) => a - b);
    const rows = db.client
      .select()
      .from(swarmPostsTable)
      .where(and(eq(swarmPostsTable.m, missionId), inArray(swarmPostsTable.seq, uniqueSeqs)))
      .orderBy(asc(swarmPostsTable.seq))
      .all();
    const visible = rows.filter((r) => canActorReadPostInTx(db, missionId, actor, r, now));
    const items = visible.map((r) => hydratePostView(db, missionId, r));

    if (actor.kind === "member" && visible.length > 0) {
      db.transaction((tx) => {
        const filterHash = sha256Hex("channel:*").slice(0, 16);
        const cur = tx
          .select()
          .from(swarmCursorsTable)
          .where(
            and(
              eq(swarmCursorsTable.m, missionId),
              eq(swarmCursorsTable.member, actor.memberName),
              eq(swarmCursorsTable.filterHash, filterHash),
            ),
          )
          .get();
        const existingSparse = cur ? (JSON.parse(cur.sparseRanges) as [number, number][]) : [];
        const updatedSparse = mergeSparseRanges(
          existingSparse,
          visible.map((v) => v.seq),
        );
        if (cur === undefined) {
          tx.insert(swarmCursorsTable)
            .values({
              m: missionId,
              member: actor.memberName,
              filterHash,
              throughSeq: 0, // NEVER advance sequential cursor on sparse lookup!
              sparseRanges: JSON.stringify(updatedSparse),
              lastDelivered: 0,
              rev: 1,
            })
            .run();
        } else {
          tx.update(swarmCursorsTable)
            .set({ sparseRanges: JSON.stringify(updatedSparse), rev: cur.rev + 1 })
            .where(
              and(
                eq(swarmCursorsTable.m, missionId),
                eq(swarmCursorsTable.member, actor.memberName),
                eq(swarmCursorsTable.filterHash, filterHash),
              ),
            )
            .run();
        }
        // Mark ONLY the targeted seqs as seen in inbox (leaves unseen lower seqs untouched!)
        tx.update(swarmInboxTable)
          .set({ state: "seen", ackAt: now })
          .where(
            and(
              eq(swarmInboxTable.m, missionId),
              eq(swarmInboxTable.member, actor.memberName),
              inArray(
                swarmInboxTable.seq,
                visible.map((v) => v.seq),
              ),
            ),
          )
          .run();
      });
    }

    return {
      mission: missionId,
      items,
      asOf: now,
      rev: mission.rev,
      through: 0,
      head,
    };
  }

  // Sequential scan (`since` is exclusive)
  const channel = params.channel ?? "main";
  const filterHash = sha256Hex(`channel:${channel}`).slice(0, 16);

  let effectiveSince = params.since;
  if (effectiveSince === undefined && actor.kind === "member") {
    const cur = db.client
      .select()
      .from(swarmCursorsTable)
      .where(
        and(
          eq(swarmCursorsTable.m, missionId),
          eq(swarmCursorsTable.member, actor.memberName),
          eq(swarmCursorsTable.filterHash, filterHash),
        ),
      )
      .get();
    effectiveSince = cur?.throughSeq ?? 0;
  }
  const since = Math.min(head, Math.max(0, effectiveSince ?? 0));

  const candidateRows = db.client
    .select()
    .from(swarmPostsTable)
    .where(
      channel === "*"
        ? and(
            eq(swarmPostsTable.m, missionId),
            gt(swarmPostsTable.seq, since),
            lte(swarmPostsTable.seq, head),
          )
        : and(
            eq(swarmPostsTable.m, missionId),
            eq(swarmPostsTable.channel, channel),
            gt(swarmPostsTable.seq, since),
            lte(swarmPostsTable.seq, head),
          ),
    )
    .orderBy(asc(swarmPostsTable.seq))
    .all();

  const visible = candidateRows.filter((r) => canActorReadPostInTx(db, missionId, actor, r, now));
  // Size the page (post count AND inline bytes) BEFORE any cursor is advanced: the cursor only ever
  // moves across posts that are actually returned, so a post cut by the page is never skipped.
  const pageRows: typeof visible = [];
  const items: PostView[] = [];
  let pageBytes = 0;
  for (const row of visible) {
    if (items.length >= limit) break;
    const view = hydratePostView(db, missionId, row);
    const bytes = new TextEncoder().encode(view.body ?? view.preview).byteLength;
    if (items.length > 0 && pageBytes + bytes > READ_PAGE_MAX_BYTES) break;
    pageRows.push(row);
    items.push(view);
    pageBytes += bytes;
  }
  const hasMore = pageRows.length < visible.length;
  const through = hasMore ? pageRows[pageRows.length - 1]!.seq : head;

  // Advance member's filter-scoped cursor only across proven contiguous coverage
  if (actor.kind === "member") {
    db.transaction((tx) => {
      const cur = tx
        .select()
        .from(swarmCursorsTable)
        .where(
          and(
            eq(swarmCursorsTable.m, missionId),
            eq(swarmCursorsTable.member, actor.memberName),
            eq(swarmCursorsTable.filterHash, filterHash),
          ),
        )
        .get();

      const prevThrough = cur?.throughSeq ?? 0;
      // Only advance throughSeq if `since <= prevThrough` (contiguous coverage — never skip unseen lower gap!)
      const nextThrough = since <= prevThrough ? Math.max(prevThrough, through) : prevThrough;
      const existingSparse = cur ? (JSON.parse(cur.sparseRanges) as [number, number][]) : [];
      const nextSparse =
        since > prevThrough
          ? mergeSparseRanges(
              existingSparse,
              pageRows.map((p) => p.seq),
            )
          : existingSparse;

      if (cur === undefined) {
        tx.insert(swarmCursorsTable)
          .values({
            m: missionId,
            member: actor.memberName,
            filterHash,
            throughSeq: nextThrough,
            sparseRanges: JSON.stringify(nextSparse),
            lastDelivered: nextThrough,
            rev: 1,
          })
          .run();
      } else {
        tx.update(swarmCursorsTable)
          .set({
            throughSeq: nextThrough,
            sparseRanges: JSON.stringify(nextSparse),
            lastDelivered: Math.max(cur.lastDelivered, nextThrough),
            rev: cur.rev + 1,
          })
          .where(
            and(
              eq(swarmCursorsTable.m, missionId),
              eq(swarmCursorsTable.member, actor.memberName),
              eq(swarmCursorsTable.filterHash, filterHash),
            ),
          )
          .run();
      }

      if (pageRows.length > 0) {
        tx.update(swarmInboxTable)
          .set({ state: "seen", ackAt: now })
          .where(
            and(
              eq(swarmInboxTable.m, missionId),
              eq(swarmInboxTable.member, actor.memberName),
              inArray(
                swarmInboxTable.seq,
                pageRows.map((p) => p.seq),
              ),
            ),
          )
          .run();
      }

      if (nextThrough > prevThrough) {
        tx.emit(SwarmCursorAdvanced, {
          v: 1,
          mission: missionId,
          rev: mission.rev,
          at: now,
          actorId: actor.principalId,
          epoch: mission.epoch,
          member: actor.memberName,
          filterHash,
          through: nextThrough,
        });
      }
    });
  }

  return {
    mission: missionId,
    items,
    ...(hasMore ? { next: String(through) } : {}),
    asOf: now,
    rev: mission.rev,
    through,
    head,
  };
}

/**
 * Member end-turn `swarm.wait` protocol (Section 3.3):
 * Atomically checks unread qualifying inbox entries after `since`; returns bounded batch immediately if present,
 * otherwise stores wait filter/generation/watermark and replies `{ parked: true, endTurn: true }`.
 */
export function executeMemberWait(params: {
  db: PluginDb;
  actor: Extract<SwarmActor, { kind: "member" }>;
  since: number;
  mentionsOnly: boolean;
  waitingOn?: readonly string[];
  now: number;
}):
  | { parked: true; endTurn: true; since: number; rev: number }
  | { parked: false; items: PostView[]; through: number; head: number; rev: number } {
  const { db, actor, since, mentionsOnly, waitingOn, now } = params;
  const missionId = actor.mission;

  return db.transaction((tx) => {
    const mission = tx
      .select()
      .from(swarmMissionsTable)
      .where(eq(swarmMissionsTable.id, missionId))
      .get();
    if (mission === undefined) throw new SwarmDeniedError("mission-not-found", "Access denied");

    const member = tx
      .select()
      .from(swarmMembersTable)
      .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, actor.memberId)))
      .get();
    if (member === undefined || member.gen !== actor.generation) {
      throw new SwarmDeniedError("stale-generation", "Access denied");
    }

    const head = mission.boardSeq;
    const clampedSince = Math.min(head, Math.max(0, since));

    // Check unread inbox items (and visible channel posts when mentionsOnly=false)
    const pendingInbox = tx
      .select()
      .from(swarmInboxTable)
      .where(
        and(
          eq(swarmInboxTable.m, missionId),
          eq(swarmInboxTable.member, actor.memberName),
          inArray(swarmInboxTable.state, ["pending", "claimed", "delivered"]),
          gt(swarmInboxTable.seq, clampedSince),
        ),
      )
      .orderBy(asc(swarmInboxTable.seq))
      .all();

    const qualifyingSeqs = new Set<number>();
    for (const row of pendingInbox) {
      if (mentionsOnly && row.reason.startsWith("channel:")) continue;
      qualifyingSeqs.add(row.seq);
    }

    if (!mentionsOnly) {
      const channelPosts = tx
        .select()
        .from(swarmPostsTable)
        .where(and(eq(swarmPostsTable.m, missionId), gt(swarmPostsTable.seq, clampedSince)))
        .orderBy(asc(swarmPostsTable.seq))
        .all();
      for (const p of channelPosts) {
        if (p.author === actor.memberName || p.kind === "system") continue;
        if (canActorReadPostInTx(tx, missionId, actor, p, now)) {
          qualifyingSeqs.add(p.seq);
        }
      }
    }

    if (qualifyingSeqs.size > 0) {
      const sortedSeqs = [...qualifyingSeqs].sort((a, b) => a - b);
      const postRows = tx
        .select()
        .from(swarmPostsTable)
        .where(and(eq(swarmPostsTable.m, missionId), inArray(swarmPostsTable.seq, sortedSeqs)))
        .orderBy(asc(swarmPostsTable.seq))
        .all();

      // Bound batch to 16 posts or 12 KiB (Section 3.3)
      const items: PostView[] = [];
      let totalBytes = 0;
      let through = clampedSince;
      const seenSeqs: number[] = [];

      for (const p of postRows) {
        if (items.length >= WAKE_BUNDLE_MAX_POSTS) break;
        const view = hydratePostView(tx, missionId, p);
        const bytes = new TextEncoder().encode(view.body ?? view.preview).byteLength;
        if (items.length > 0 && totalBytes + bytes > WAKE_BUNDLE_MAX_BYTES) break;
        items.push(view);
        totalBytes += bytes;
        through = p.seq;
        seenSeqs.push(p.seq);
      }

      if (seenSeqs.length > 0) {
        tx.update(swarmInboxTable)
          .set({ state: "seen", ackAt: now })
          .where(
            and(
              eq(swarmInboxTable.m, missionId),
              eq(swarmInboxTable.member, actor.memberName),
              inArray(swarmInboxTable.seq, seenSeqs),
            ),
          )
          .run();
      }

      return {
        parked: false as const,
        items,
        through,
        head,
        rev: mission.rev,
      };
    }

    // Store wait filter + waitingOn + generation watermark, instruct agent to end turn immediately
    const policy = JSON.parse(member.policy) as Record<string, unknown>;
    const mode: "mentions" | "all" = mentionsOnly ? "mentions" : "all";
    const nextPolicy = {
      ...policy,
      waitMode: mode,
      waitSince: clampedSince,
      waitGen: actor.generation,
      waitingOn: waitingOn ? [...waitingOn] : [],
      parkRequestedAt: now,
    };

    tx.update(swarmMembersTable)
      .set({
        policy: JSON.stringify(nextPolicy),
        lastActive: now,
        rev: member.rev + 1,
      })
      .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, actor.memberId)))
      .run();

    tx.emit(SwarmWaitChanged, {
      v: 1,
      mission: missionId,
      rev: mission.rev,
      at: now,
      actorId: actor.principalId,
      epoch: mission.epoch,
      member: actor.memberName,
      gen: actor.generation,
      mode,
      since: clampedSince,
    });

    return {
      parked: true as const,
      endTurn: true as const,
      since: clampedSince,
      rev: mission.rev,
    };
  });
}
