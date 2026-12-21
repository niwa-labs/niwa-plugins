import { existsSync } from "node:fs";
import { join } from "node:path";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { sessionRead } from "@niwa-labs/niwa/sessions/records";
import { sha256Hex } from "./artifacts.ts";
import type { SwarmArtifactRegistry, SwarmTx } from "./artifacts.ts";
import { makePostInTx } from "./board.ts";
import { TERMINAL_MISSION_STATES } from "./contracts.ts";
import type { MemberState, MissionState } from "./contracts.ts";
import {
  swarmIncidentsTable,
  swarmMembersTable,
  swarmMissionsTable,
  swarmNodesTable,
  swarmPostsTable,
  swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { SwarmIncidentChanged, SwarmMemberChanged, SwarmStateChanged } from "./records.ts";
import { boundedSafeText } from "./reverse.ts";

export const WAKE_CIRCUIT_BREAKER_LIMIT = 7;
export const SESSION_READ_DIGEST_TAIL_MAX_CHARS = 1800;
const SESSION_READ_TIMEOUT_MS = 2500;
const GIT_TIMEOUT_MS = 2000;

const SAFE_FAILURE_KINDS = new Set([
  "rate-limit",
  "overloaded",
  "auth",
  "quota",
  "context-limit",
  "provider",
  "harness",
  "transient",
  "box-refused",
  "zero-token",
  "failed",
  "unknown",
]);

const SWARM_MCP_SERVER_RE = /^(?:niwa|swarm)(?:[_-][a-z0-9._-]+)?$/i;
const USER_STOP_REASON_RE =
  /\b(?:stopped|ended|cancelled|canceled|interrupted)\s+by\s+(?:the\s+)?(?:user|owner)\b|\bstoppedByUser\b|\buser[-_ ]stop(?:ped)?\b|\bowner[-_ ]stop(?:ped)?\b/i;

const PRIVATE_PATH_RE = /(?:\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+|[A-Za-z]:\\Users\\[^\\\s"'`]+)(?:[\\/][^\s"'`]+)*/g;
const SECRET_TOKEN_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g;

/** Strip common secret tokens and home-directory paths before sanitizing for board/reason output. */
export function redactPrivateText(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) return "";
  const raw = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  const redacted = raw
    .replace(SECRET_TOKEN_RE, "<redacted>")
    .replace(PRIVATE_PATH_RE, "<path>");
  return boundedSafeText(redacted, maxChars);
}

/** Return a safe machine-readable failure.kind token. */
export function sanitizeFailureKind(raw: unknown, fallback: string): string {
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase();
    if (SAFE_FAILURE_KINDS.has(norm)) return norm;
    const slug = norm.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    if (slug.length > 0) return slug;
  }
  return SAFE_FAILURE_KINDS.has(fallback) ? fallback : "failed";
}

export function isSwarmMcpServer(server: string): boolean {
  return SWARM_MCP_SERVER_RE.test(server.trim());
}

export function isMcpFailureStatus(status: string): status is "failed" | "needs-auth" {
  return status === "failed" || status === "needs-auth";
}

export function isMemberStoppedByUser(
  member: Pick<typeof swarmMembersTable.$inferSelect, "stoppedByUser" | "policy">,
): boolean {
  if (member.stoppedByUser === 1) return true;
  try {
    const parsed = JSON.parse(member.policy) as { stoppedByUser?: unknown };
    return parsed.stoppedByUser === true;
  } catch {
    return false;
  }
}

const NON_USER_STOP_REASON_RE =
  /\b(?:crash(?:ed)?|evict(?:ed|ion)?|unexpected|oom|sigkill|sigterm|timeout|timed out|harness|transport|disconnect(?:ed)?|grant was closed)\b/i;

function isOwnerActor(actor: unknown): boolean {
  if (actor === null || typeof actor !== "object") return false;
  const a = actor as { kind?: unknown; principal?: { kind?: unknown } | null };
  if (a.kind === "owner") return true;
  return a.kind === "client" && a.principal?.kind === "owner";
}

export function isUserStopRecord(data: Record<string, unknown>, actor?: unknown): boolean {
  const result =
    data.result !== null && typeof data.result === "object"
      ? (data.result as Record<string, unknown>)
      : undefined;
  if (data.stoppedByUser === true || result?.stoppedByUser === true) return true;
  const reason = typeof data.reason === "string" ? data.reason : undefined;
  const diagnostic = typeof data.diagnostic === "string" ? data.diagnostic : undefined;
  const resultDiagnostic = typeof result?.diagnostic === "string" ? result.diagnostic : undefined;
  if (reason !== undefined && USER_STOP_REASON_RE.test(reason)) return true;
  if (diagnostic !== undefined && USER_STOP_REASON_RE.test(diagnostic)) return true;
  if (resultDiagnostic !== undefined && USER_STOP_REASON_RE.test(resultDiagnostic)) return true;
  if (isOwnerActor(actor)) {
    const combined = [reason, diagnostic, resultDiagnostic].filter((v): v is string => v !== undefined).join(" ");
    if (combined.length === 0 || !NON_USER_STOP_REASON_RE.test(combined)) {
      return true;
    }
  }
  return false;
}

export function isZeroTokenUsage(usage: unknown): boolean {
  if (usage === null || typeof usage !== "object") return false;
  const u = usage as Record<string, unknown>;
  const num = (key: string): number | undefined => {
    const v = u[key];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
  };
  const input = num("input");
  const output = num("output");
  const total = num("total");
  const cachedRead = num("cachedRead");
  const cachedWrite = num("cachedWrite");
  const thought = num("thought");
  const hasAny =
    input !== undefined ||
    output !== undefined ||
    total !== undefined ||
    cachedRead !== undefined ||
    cachedWrite !== undefined ||
    thought !== undefined;
  if (!hasAny) return false;
  const sum = (input ?? 0) + (output ?? 0) + (cachedRead ?? 0) + (cachedWrite ?? 0) + (thought ?? 0);
  return sum === 0 && (total ?? 0) === 0;
}

export interface ClassifiedTurnFailure {
  readonly kind: string;
  readonly how: string;
  readonly diagnostic: string;
  readonly isZeroToken: boolean;
}

/** Classify failed, unknown, or zero-token worker turn records into a safe failure descriptor. */
export function classifyTurnFailure(
  recType: string,
  data: Record<string, unknown>,
): ClassifiedTurnFailure | null {
  if (recType === "session.turn.settled") {
    const result = data.result as Record<string, unknown> | undefined;
    if (result === undefined || typeof result !== "object") return null;
    const status = typeof result.status === "string" ? result.status : "";
    const how = typeof result.how === "string" ? result.how : status;
    const failureObj = result.failure as Record<string, unknown> | undefined;
    const diagnosticRaw = typeof result.diagnostic === "string" ? result.diagnostic : undefined;
    const usage = result.usage;

    if (status === "ended" && (how === "failed" || how === "unknown")) {
      const kind = sanitizeFailureKind(failureObj?.kind, how);
      return {
        kind,
        how,
        diagnostic: redactPrivateText(diagnosticRaw ?? `Turn ended with status ${how}`, 300),
        isZeroToken: isZeroTokenUsage(usage),
      };
    }
    if (status === "completed" && isZeroTokenUsage(usage)) {
      return {
        kind: "zero-token",
        how: "completed",
        diagnostic: redactPrivateText(diagnosticRaw ?? "Turn completed with zero reported tokens", 300),
        isZeroToken: true,
      };
    }
    return null;
  }

  if (recType === "session.turn-ended") {
    const how = typeof data.how === "string" ? data.how : "completed";
    const failureObj = data.failure as Record<string, unknown> | undefined;
    const diagnosticRaw = typeof data.diagnostic === "string" ? data.diagnostic : undefined;
    const usage = data.usage;

    if (how === "failed" || how === "unknown") {
      const kind = sanitizeFailureKind(failureObj?.kind, how);
      return {
        kind,
        how,
        diagnostic: redactPrivateText(diagnosticRaw ?? `Turn ended with status ${how}`, 300),
        isZeroToken: isZeroTokenUsage(usage),
      };
    }
    if (how === "completed" && isZeroTokenUsage(usage)) {
      return {
        kind: "zero-token",
        how: "completed",
        diagnostic: redactPrivateText(diagnosticRaw ?? "Turn completed with zero reported tokens", 300),
        isZeroToken: true,
      };
    }
  }

  return null;
}

/** Read compact git HEAD SHA without throwing or blocking. Returns null when not a git repo. */
export function readGitHead(cwd: string | null | undefined): string | null {
  if (!cwd || cwd.length === 0) return null;
  try {
    if (!existsSync(cwd) || !existsSync(join(cwd, ".git"))) return null;
    const proc = Bun.spawnSync(["git", "-C", cwd, "rev-parse", "--short", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_TIMEOUT_MS,
    });
    if (proc.exitCode !== 0) return null;
    const head = proc.stdout.toString().trim();
    return /^[0-9a-f]{4,40}$/i.test(head) ? head.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Build a compact, path-free git state hint (`head=<sha> clean|staged=N dirty=N untracked=N`). */
export function collectGitStateHint(cwd: string | null | undefined): string {
  if (!cwd || cwd.length === 0) return "unavailable";
  try {
    if (!existsSync(cwd) || !existsSync(join(cwd, ".git"))) return "unavailable";
    const head = readGitHead(cwd) ?? "none";
    const statusProc = Bun.spawnSync(["git", "-C", cwd, "status", "--porcelain=v1"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_TIMEOUT_MS,
    });
    if (statusProc.exitCode !== 0) return `head=${head}`;
    const lines = statusProc.stdout
      .toString()
      .split(/\r?\n/)
      .filter((l) => l.length >= 2);
    if (lines.length === 0) return `head=${head} clean`;
    let staged = 0;
    let dirty = 0;
    let untracked = 0;
    for (const line of lines) {
      if (line.startsWith("??")) {
        untracked += 1;
        continue;
      }
      if (line[0] !== " ") staged += 1;
      if (line[1] !== " ") dirty += 1;
    }
    const parts = [`head=${head}`];
    if (staged > 0) parts.push(`staged=${staged}`);
    if (dirty > 0) parts.push(`dirty=${dirty}`);
    if (untracked > 0) parts.push(`untracked=${untracked}`);
    return parts.join(" ");
  } catch {
    return "unavailable";
  }
}

/** Compute deterministic member progress fingerprint over lastPost, owned/reviewed nodes, and git HEAD. */
export function computeMemberProgressFingerprintInTx(
  tx: SwarmTx,
  missionId: string,
  member: Pick<typeof swarmMembersTable.$inferSelect, "name" | "lastPost" | "workspace">,
  gitHeadOverride?: string | null,
): string {
  const nodes = tx
    .select({
      id: swarmNodesTable.id,
      state: swarmNodesTable.state,
      rev: swarmNodesTable.rev,
      digest: swarmNodesTable.digest,
      creditedRounds: swarmNodesTable.creditedRounds,
      evidence: swarmNodesTable.evidence,
    })
    .from(swarmNodesTable)
    .where(
      and(
        eq(swarmNodesTable.m, missionId),
        or(eq(swarmNodesTable.owner, member.name), eq(swarmNodesTable.reviewer, member.name)),
      ),
    )
    .orderBy(asc(swarmNodesTable.id))
    .all()
    .map((n) => `${n.id}:${n.state}:${n.rev}:${n.digest ?? ""}:${n.creditedRounds}:${sha256Hex(n.evidence).slice(0, 8)}`);

  let gitHead: string | null = gitHeadOverride ?? null;
  if (gitHeadOverride === undefined) {
    const ws = tx
      .select({ pathRef: swarmWorkspacesTable.pathRef })
      .from(swarmWorkspacesTable)
      .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, member.workspace)))
      .get();
    gitHead = readGitHead(ws?.pathRef);
  }

  return sha256Hex(
    JSON.stringify({
      lastPost: member.lastPost ?? 0,
      nodes,
      gitHead,
    }),
  ).slice(0, 16);
}

/** Compute a stable dedupe fingerprint for failure / MCP / circuit-breaker alerts. */
export function alertFingerprint(parts: Readonly<Record<string, unknown>>): string {
  const keys = Object.keys(parts).sort();
  const norm: Record<string, unknown> = {};
  for (const k of keys) norm[k] = parts[k];
  return sha256Hex(JSON.stringify(norm)).slice(0, 16);
}

/**
 * Deduplicate an incident by `(mission, category, fingerprint)` inside `swarm_incidents`.
 * Returns `opened: true` only when no unresolved incident with that exact key already exists.
 */
export type ForensicIncidentKind =
  | "worker-turn-failure"
  | "mcp-failure"
  | "circuit-breaker";

export function recordDedupedIncidentInTx(params: {
  tx: SwarmTx;
  missionId: string;
  epoch: number;
  rev: number;
  category: ForensicIncidentKind;
  fingerprint: string;
  refs: readonly string[];
  actorId: string;
  now: number;
  actionable?: boolean;
}): { opened: boolean; key: string; count: number } {
  const { tx, missionId, epoch, rev, category, fingerprint, refs, actorId, now } = params;
  const key = `${missionId}:${category}:${fingerprint}`;
  const existing = tx
    .select()
    .from(swarmIncidentsTable)
    .where(and(eq(swarmIncidentsTable.m, missionId), eq(swarmIncidentsTable.key, key)))
    .get();

  const mergeRefs = (existingRaw: string, incoming: readonly string[]): string[] => {
    let prior: string[] = [];
    try {
      const parsed = JSON.parse(existingRaw) as unknown;
      if (Array.isArray(parsed)) prior = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      prior = [];
    }
    return [...new Set([...prior, ...incoming])];
  };

  if (existing !== undefined && existing.resolved === null) {
    const nextCount = existing.count + 1;
    const mergedRefs = mergeRefs(existing.evidence, refs);
    tx.update(swarmIncidentsTable)
      .set({ count: nextCount, evidence: JSON.stringify(mergedRefs) })
      .where(and(eq(swarmIncidentsTable.m, missionId), eq(swarmIncidentsTable.key, key)))
      .run();
    return { opened: false, key, count: nextCount };
  }

  if (existing === undefined) {
    tx.insert(swarmIncidentsTable)
      .values({
        m: missionId,
        key,
        kind: category,
        evidence: JSON.stringify(refs),
        opened: now,
        lastAlert: now,
        count: 1,
        pinged: 0,
        resolved: null,
      })
      .run();
  } else {
    const mergedRefs = mergeRefs(existing.evidence, refs);
    tx.update(swarmIncidentsTable)
      .set({
        kind: category,
        evidence: JSON.stringify(mergedRefs),
        opened: now,
        lastAlert: now,
        count: existing.count + 1,
        resolved: null,
      })
      .where(and(eq(swarmIncidentsTable.m, missionId), eq(swarmIncidentsTable.key, key)))
      .run();
  }

  emitSwarmRecord(
    tx,
    SwarmIncidentChanged,
    {
      v: 1,
      mission: missionId,
      rev,
      at: now,
      actorId,
      epoch,
      key,
      kind: category,
      state: "opened",
      refs: [...refs],
    },
    {
      mission: missionId,
      rev,
      at: now,
      actorId,
      epoch,
      sections: ["overview", "board"],
      entityIds: [`incident:${key}`],
      actionable: params.actionable ?? true,
    },
  );

  return { opened: true, key, count: existing ? existing.count + 1 : 1 };
}

/** Pick up to a few safe board `#seq` citations relevant to a member alert. */
export function findMemberCitationSeqsInTx(
  tx: SwarmTx,
  missionId: string,
  member: Pick<typeof swarmMembersTable.$inferSelect, "name" | "lastPost">,
): number[] {
  const out = new Set<number>();
  if (member.lastPost !== null && member.lastPost > 0) out.add(member.lastPost);
  const recentPosts = tx
    .select({ seq: swarmPostsTable.seq, author: swarmPostsTable.author, addresses: swarmPostsTable.addresses })
    .from(swarmPostsTable)
    .where(eq(swarmPostsTable.m, missionId))
    .orderBy(asc(swarmPostsTable.seq))
    .all();
  for (let i = recentPosts.length - 1; i >= 0 && out.size < 3; i -= 1) {
    const p = recentPosts[i]!;
    if (p.author === member.name) {
      out.add(p.seq);
      continue;
    }
    try {
      const addr = JSON.parse(p.addresses) as { members?: string[] };
      if (addr.members?.includes(member.name)) out.add(p.seq);
    } catch {
      // Ignore malformed historical addresses
    }
  }
  if (out.size === 0 && recentPosts.length > 0) {
    out.add(recentPosts[recentPosts.length - 1]!.seq);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Trip the wake circuit breaker for a member after WAKE_CIRCUIT_BREAKER_LIMIT consecutive wakes
 * without post, node, or git-head progress. Pauses the member (and mission if coordinator) and
 * alerts @coordinator exactly once per fingerprint.
 */
export function tripWakeCircuitBreakerInTx(params: {
  tx: SwarmTx;
  artifacts: SwarmArtifactRegistry;
  missionId: string;
  member: typeof swarmMembersTable.$inferSelect;
  fingerprint: string;
  now: number;
  actorId: string;
}): { tripped: boolean; alerted: boolean; rev: number } {
  const { tx, artifacts, missionId, member, fingerprint, now, actorId } = params;
  const mission = tx
    .select()
    .from(swarmMissionsTable)
    .where(eq(swarmMissionsTable.id, missionId))
    .get();
  if (mission === undefined) return { tripped: false, alerted: false, rev: 0 };
  const mState = mission.state as MissionState;
  if (TERMINAL_MISSION_STATES.has(mState) || mState === "closing") {
    return { tripped: false, alerted: false, rev: mission.rev };
  }

  const ws = tx
    .select({ pathRef: swarmWorkspacesTable.pathRef })
    .from(swarmWorkspacesTable)
    .where(and(eq(swarmWorkspacesTable.m, missionId), eq(swarmWorkspacesTable.id, member.workspace)))
    .get();
  const gitHint = collectGitStateHint(ws?.pathRef);
  const citedSeqs = findMemberCitationSeqsInTx(tx, missionId, member);
  const reason = `circuit-breaker: ${WAKE_CIRCUIT_BREAKER_LIMIT} consecutive wakes with no post, node, or git-head progress [git: ${gitHint}]`.slice(0, 460);

  const prevState = member.state as MemberState;
  let curRev = mission.rev;

  tx.update(swarmMembersTable)
    .set({
      state: "blocked",
      wait: null,
      reason,
      wakeTripped: 1,
      wakeFingerprint: fingerprint,
      lastActive: now,
      rev: member.rev + 1,
    })
    .where(and(eq(swarmMembersTable.m, missionId), eq(swarmMembersTable.id, member.id)))
    .run();

  if (member.role === "coordinator" && mState === "running") {
    curRev += 1;
    tx.update(swarmMissionsTable)
      .set({ state: "paused", nextTick: null, rev: curRev, updated: now })
      .where(eq(swarmMissionsTable.id, missionId))
      .run();
    emitSwarmRecord(
      tx,
      SwarmStateChanged,
      {
        v: 1,
        mission: missionId,
        rev: curRev,
        at: now,
        actorId,
        epoch: mission.epoch,
        from: mState,
        to: "paused",
        reason,
      },
      {
        mission: missionId,
        rev: curRev,
        at: now,
        actorId,
        epoch: mission.epoch,
        sections: ["overview", "roster"],
        entityIds: [missionId],
        actionable: true,
      },
    );
  }

  emitSwarmRecord(
    tx,
    SwarmMemberChanged,
    {
      v: 1,
      mission: missionId,
      rev: curRev,
      at: now,
      actorId,
      epoch: mission.epoch,
      member: member.name,
      gen: member.gen,
      from: prevState,
      to: "blocked",
      reason,
    },
    {
      mission: missionId,
      rev: curRev,
      at: now,
      actorId,
      epoch: mission.epoch,
      sections: ["roster", "overview"],
      entityIds: [`member:${member.name}`],
      actionable: true,
    },
  );

  const dedupeFp = alertFingerprint({
    member: member.name,
    gen: member.gen,
    fingerprint,
    kind: "circuit-breaker",
  });
  const refs = [
    ...citedSeqs.map((s) => `#${s}`),
    `fp:${fingerprint}`,
  ];
  const inc = recordDedupedIncidentInTx({
    tx,
    missionId,
    epoch: mission.epoch,
    rev: curRev,
    category: "circuit-breaker",
    fingerprint: dedupeFp,
    refs,
    actorId,
    now,
    actionable: true,
  });

  if (inc.opened) {
    const seqText = citedSeqs.length > 0 ? ` refs: ${citedSeqs.map((s) => `#${s}`).join(", ")}.` : "";
    const body = `@coordinator [circuit-breaker] Paused member=\`${member.name}\` after ${WAKE_CIRCUIT_BREAKER_LIMIT} consecutive wakes with no post, node, or git-head progress (fp=${fingerprint}, git_state_hint=${gitHint}).${seqText}`;
    const post = makePostInTx({
      tx,
      artifacts,
      missionId,
      actor: { kind: "internal", principalId: actorId, badge: "system" },
      key: `circuit:${member.name}:g${member.gen}:${fingerprint}`,
      channel: "main",
      body,
      kind: "alert",
      refs: citedSeqs,
      now,
      bypassMemberCheck: true,
    });
    curRev = post.rev;
  }

  return { tripped: true, alerted: inc.opened, rev: curRev };
}

/** Format a compact, sanitized tail from a `session.read` digest response. */
export function formatDigestTail(raw: unknown, maxChars = SESSION_READ_DIGEST_TAIL_MAX_CHARS): string {
  if (raw === null || raw === undefined || typeof raw !== "object") return "no digest entries";
  const answer = raw as {
    digest?: {
      view?: {
        mode?: string;
        entries?: Array<Record<string, unknown>>;
        brief?: Record<string, unknown>;
      };
    };
    records?: Array<Record<string, unknown>>;
  };
  const lines: string[] = [];
  const entries = answer.digest?.view?.entries;
  if (Array.isArray(entries) && entries.length > 0) {
    for (const entry of entries.slice(-16)) {
      const kind = typeof entry.kind === "string" ? entry.kind : "entry";
      if (kind === "tool") {
        const name = typeof entry.name === "string" ? entry.name : "tool";
        const status = typeof entry.status === "string" ? entry.status : "";
        const res = typeof entry.result === "string" ? entry.result : "";
        lines.push(`[tool:${name}:${status}] ${redactPrivateText(res, 180)}`.trim());
      } else if (kind === "result") {
        const status = typeof entry.status === "string" ? entry.status : "";
        const res = typeof entry.result === "string" ? entry.result : "";
        lines.push(`[result:${status}] ${redactPrivateText(res, 180)}`.trim());
      } else if (typeof entry.text === "string") {
        lines.push(`[${kind}] ${redactPrivateText(entry.text, 220)}`);
      } else if (typeof entry.summary === "string") {
        lines.push(`[${kind}] ${redactPrivateText(entry.summary, 220)}`);
      }
    }
  } else if (answer.digest?.view?.brief !== undefined) {
    lines.push(redactPrivateText(answer.digest.view.brief, maxChars));
  } else if (Array.isArray(answer.records) && answer.records.length > 0) {
    for (const r of answer.records.slice(-12)) {
      lines.push(redactPrivateText(r, 200));
    }
  }

  const joined = lines.length > 0 ? lines.join("\n") : "no digest entries";
  if (joined.length <= maxChars) return joined;
  return `...${joined.slice(joined.length - (maxChars - 3))}`;
}

/** Read a bounded, sanitized `session.read` digest tail without ever throwing or hanging. */
export async function buildSessionReadDigestTail(
  api: PluginApi,
  sessionRef: string | null | undefined,
  maxChars = SESSION_READ_DIGEST_TAIL_MAX_CHARS,
): Promise<string> {
  if (!sessionRef || sessionRef.length === 0) return "session unavailable";
  if (!api.actionMeta(sessionRead.name)) return "session.read unavailable";

  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(new Error("session.read timeout"));
      }, SESSION_READ_TIMEOUT_MS);
    });
    const callPromise = api.call(
      sessionRead,
      { session: sessionRef, mode: "digest", budget: 1024 },
      { signal: ac.signal },
    );
    callPromise.catch(() => {});
    const res = await Promise.race([callPromise, timeoutPromise]);
    return formatDigestTail(res, maxChars);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `digest unavailable: ${redactPrivateText(msg, 120)}`;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
