/**
 * Executable Zod v4 contracts for `@niwa-labs/niwa-continuity` (Specification Section 9),
 * plus RFC 8785 canonical JSON hashing, signed portable cursors, 64 KiB body guard,
 * and structured `Fault` errors.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const O = z.strictObject;
const E = z.enum;
const B = z.boolean();
const N = z.int().nonnegative();
const R = z.int().positive();
const T = N;
const I = z.string().min(1).max(256);
const H = z.string().regex(/^[a-f0-9]{64}$/);
const S = z.string().trim().min(1).max(1000);
const Short = z.string().trim().min(1).max(240);

export const ScopeFields = { scope: I.optional() };
export const CmdFields = { ...ScopeFields, key: z.string().uuid() };
export const EditFields = { ...CmdFields, id: I, rev: R };
export const GetFields = { ...ScopeFields, id: I };
export const PagingFields = { ...ScopeFields, cursor: z.string().min(1).max(2048).optional(), limit: R.max(50).default(20) };
export const Ids = z.array(I).max(64);
export const Refs = Ids.min(1);

export const pageSchema = <A extends z.ZodType>(a: A) =>
  O({ items: z.array(a).max(50), nextCursor: I.max(2048).nullable(), at: N });

const api = <A extends z.ZodType, D extends z.ZodType>(input: A, output: D) => ({ input, output });

export const FaultCode = E([
  "FORBIDDEN",
  "NOT_FOUND",
  "SCOPE",
  "INVALID",
  "REVISION",
  "CURSOR_STALE",
  "BUSY",
  "UNAVAILABLE",
  "IDEMPOTENCY",
  "STALE",
  "DEPENDENCY",
  "PROTECTED",
  "LIMIT",
  "UNKNOWN_DELIVERY",
]);
export type FaultCode = z.output<typeof FaultCode>;

export const Fault = O({
  code: FaultCode,
  retryable: B,
  currentRev: R.optional(),
  ids: Ids.optional(),
  message: Short,
});
export type Fault = z.output<typeof Fault>;

export const Actor = E(["owner", "assistant", "tool", "system", "external", "unknown"]);
export type Actor = z.output<typeof Actor>;

export const CiteStatus = E(["available", "missing", "changed", "redacted", "revoked"]);
export type CiteStatus = z.output<typeof CiteStatus>;

export const Cite = O({
  id: I,
  source: I.nullable(),
  record: I,
  actor: Actor,
  at: T,
  startByte: N,
  endByte: R,
  digest: H,
  status: CiteStatus,
  quote: z.string().max(800).nullable(),
  openSession: I.nullable(),
});
export type Cite = z.output<typeof Cite>;

export const Value = z.union([z.boolean(), z.number(), S]);
export type Value = z.output<typeof Value>;

export const KeyFields = { subject: I, key: I, context: I };

export const Proof = E(["owner", "verified", "reported", "inferred"]);
export type Proof = z.output<typeof Proof>;

export const Fact = O({
  ...KeyFields,
  value: Value,
  validFrom: T.nullable(),
  validTo: T.nullable(),
  proof: Proof,
});
export type Fact = z.output<typeof Fact>;

export const Line = O({ text: S, refs: Refs });
export type Line = z.output<typeof Line>;

export const PointKind = E([
  "intent",
  "action",
  "decision",
  "rejection",
  "discovery",
  "evidence",
  "loop",
  "condition",
  "correction",
]);
export type PointKind = z.output<typeof PointKind>;

export const PointStatus = E(["open", "current", "resolved", "disputed", "withdrawn"]);
export type PointStatus = z.output<typeof PointStatus>;

export const Point = O({
  id: I,
  kind: PointKind,
  text: S,
  at: T,
  actor: Actor,
  refs: Refs,
  fact: Fact.nullable(),
  status: PointStatus,
});
export type Point = z.output<typeof Point>;

export const SourceKind = E(["human", "workflow", "agent", "subagent", "ephemeral", "unknown"]);
export type SourceKind = z.output<typeof SourceKind>;

export const SourceOrigin = E(["managed", "external", "unknown"]);
export type SourceOrigin = z.output<typeof SourceOrigin>;

export const Source = O({
  id: I,
  label: Short,
  harness: I,
  provider: I.nullable(),
  kind: SourceKind,
  origin: SourceOrigin,
  protected: B,
  humanTouched: B,
  reasons: Ids,
  classRev: R,
  openSession: I.nullable(),
  messageTarget: I.nullable(),
  canMessage: B,
  messageRev: R,
  lastMeaningfulAt: T,
});
export type Source = z.output<typeof Source>;

export const DistillPath = E(["observer", "warm", "receipt"]);
export type DistillPath = z.output<typeof DistillPath>;

export const CapsuleQuality = E(["verified", "limited", "withdrawn"]);
export type CapsuleQuality = z.output<typeof CapsuleQuality>;

export const CapsuleShort = O({
  id: I,
  source: I,
  lo: N,
  hi: R,
  at: T,
  path: DistillPath,
  quality: CapsuleQuality,
  headline: Short,
  prev: I.nullable(),
  replaces: I.nullable(),
});
export type CapsuleShort = z.output<typeof CapsuleShort>;

export const CapsuleHandoff = O({
  goal: Line.nullable(),
  state: Line.nullable(),
  verified: z.array(Line).max(8),
  limits: z.array(Line).max(8),
  remaining: z.array(Line).max(8),
  next: Line.nullable(),
});
export type CapsuleHandoff = z.output<typeof CapsuleHandoff>;

export const Capsule = CapsuleShort.extend({
  classification: Source,
  handoff: CapsuleHandoff,
  points: z.array(Point).max(32),
  streams: Ids,
});
export type Capsule = z.output<typeof Capsule>;

export const Profile = O({
  ttlMs: R.max(86_400_000).nullable(),
  afterMs: R.max(86_400_000),
  leadMs: N.max(86_400_000),
}).refine((p) => (p.ttlMs === null ? p.leadMs === 0 : p.leadMs > 0 && p.leadMs < p.ttlMs && p.afterMs <= p.ttlMs - p.leadMs));
export type Profile = z.output<typeof Profile>;

export const Override = O({
  harness: I.optional(),
  provider: I.optional(),
  profile: Profile,
}).refine((p) => !!(p.harness || p.provider));
export type Override = z.output<typeof Override>;

export const ObserverEffort = E(["low", "medium", "high"]);
export type ObserverEffort = z.output<typeof ObserverEffort>;

export const Config = O({
  enabled: B,
  warmHuman: B.default(false),
  warmAi: B,
  observerEffort: ObserverEffort.default("low"),
  global: Profile,
  overrides: z.array(Override).max(64),
  minQuietMs: R.max(3_600_000),
  maxConcurrent: R.max(16),
  maxObserverTokensDay: N,
  maxWarmCallsDay: N,
  maxColdInputTokens: N,
}).refine((c) => new Set(c.overrides.map((p) => JSON.stringify([p.harness, p.provider]))).size === c.overrides.length);
export type Config = z.output<typeof Config>;

export const ConfigView = O({ scope: I, rev: R, config: Config });
export type ConfigView = z.output<typeof ConfigView>;

export const ClockQuality = E(["observed", "estimated", "unknown"]);
export type ClockQuality = z.output<typeof ClockQuality>;

export const JobCause = E(["idle", "terminal", "manual", "recovery", "enrich"]);
export type JobCause = z.output<typeof JobCause>;

export const JobState = E(["scheduled", "leased", "reading", "verifying", "done", "limited", "skipped", "failed", "superseded"]);
export type JobState = z.output<typeof JobState>;

export const Job = O({
  id: I,
  source: I,
  generation: N,
  cause: JobCause,
  state: JobState,
  dueAt: T,
  expiresAt: T.nullable(),
  clock: ClockQuality,
  path: DistillPath.nullable(),
  reason: Short.nullable(),
  capsule: I.nullable(),
  attempts: N,
  updatedAt: T,
});
export type Job = z.output<typeof Job>;

export const WsState = E(["provisional", "active", "waiting", "done", "archived"]);
export type WsState = z.output<typeof WsState>;

export const Ws = O({
  id: I,
  scope: I,
  title: Short,
  goal: S,
  state: WsState,
  rev: R,
  changedAt: T,
  delta: Line.nullable(),
  openLoops: N,
  sessionCount: N,
  disputed: B,
});
export type Ws = z.output<typeof Ws>;

export const LinkKind = E(["point", "stream", "task", "run", "artifact", "page", "commitment", "session"]);
export type LinkKind = z.output<typeof LinkKind>;

export const Link = O({
  kind: LinkKind,
  ref: I,
  label: Short,
  basis: Ids,
  related: B,
});
export type Link = z.output<typeof Link>;

export const WsDetail = Ws.extend({
  understanding: z.array(Line).max(8),
  decisions: pageSchema(Point),
  rejections: pageSchema(Point),
  loops: pageSchema(Point),
  links: pageSchema(Link),
  sessions: pageSchema(Source),
});
export type WsDetail = z.output<typeof WsDetail>;

export const Atom = z.discriminatedUnion("kind", [
  O({ kind: z.literal("fact"), ...KeyFields, value: Value, proof: E(["owner", "verified"]) }),
  O({ kind: z.literal("artifact"), ref: I, state: E(["available", "passed", "failed"]) }),
  O({ kind: z.literal("commitment"), ref: I, state: E(["open", "due", "missed", "kept", "kept-late", "cancelled"]) }),
  O({ kind: z.literal("time"), at: T }),
  O({ kind: z.literal("semantic"), query: Short, criterion: S }),
]);
export type Atom = z.output<typeof Atom>;

export const Terms = z.array(Atom).min(1).max(8);
export const Condition = z.union([O({ all: Terms }), O({ any: Terms })]);
export type Condition = z.output<typeof Condition>;

export const TrState = E(["candidate", "armed", "matched", "fired", "resolved", "cancelled", "expired"]);
export type TrState = z.output<typeof TrState>;

export const Truth = E(["true", "false", "unknown"]);
export type Truth = z.output<typeof Truth>;

export const Trigger = O({
  id: I,
  stream: I,
  rev: R,
  intent: S,
  condition: Condition,
  state: TrState,
  refs: Ids,
  truth: Truth,
  why: S,
  matchRefs: Ids,
  expiresAt: T.nullable(),
  needsConfirmation: B,
  updatedAt: T,
});
export type Trigger = z.output<typeof Trigger>;

export const Detector = E(["return", "contradiction", "promise", "unverified", "overlap"]);
export type Detector = z.output<typeof Detector>;

export const SignalState = E(["visible", "snoozed", "closed", "cleared"]);
export type SignalState = z.output<typeof SignalState>;

export const Signal = O({
  id: I,
  rev: R,
  stream: I,
  detector: Detector,
  title: Short,
  why: S,
  refs: Refs,
  trigger: I.nullable(),
  state: SignalState,
  until: T.nullable(),
  changedAt: T,
});
export type Signal = z.output<typeof Signal>;

export const Verdict = E(["pass", "fail", "unknown"]);
export type Verdict = z.output<typeof Verdict>;

export const Placement = O({
  page: I,
  title: Short,
  item: I,
  position: N,
  context: Short.nullable(),
});
export type Placement = z.output<typeof Placement>;

export const Image = O({
  note: I.nullable(),
  text: S,
  about: E(["work", "owner"]),
  fact: Fact.nullable(),
  placements: z.array(Placement).max(20),
});
export type Image = z.output<typeof Image>;

export const Base = O({ kind: E(["note", "page"]), id: I, rev: R.nullable() });
export type Base = z.output<typeof Base>;

export const OpKind = E(["add", "revise", "supersede", "link", "unlink"]);
export type OpKind = z.output<typeof OpKind>;

export const OpState = E(["staged", "applying", "applied", "rejected", "stale", "blocked"]);
export type OpState = z.output<typeof OpState>;

export const OpFeatures = O({
  direct: B,
  independent: B,
  decisionImpact: B,
  correction: B,
  reuse: B,
  volatile: B,
});
export type OpFeatures = z.output<typeof OpFeatures>;

export const OpChecks = O({
  coverage: Verdict,
  preservation: Verdict,
  faithfulness: Verdict,
  sources: Verdict,
});
export type OpChecks = z.output<typeof OpChecks>;

export const Op = O({
  id: I,
  kind: OpKind,
  state: OpState,
  before: Image.nullable(),
  after: Image,
  base: z.array(Base).max(24),
  dependsOn: Ids,
  refs: Refs,
  counters: Ids,
  why: S,
  score: z.int().min(-2).max(10),
  features: OpFeatures,
  checks: OpChecks,
  digest: H,
  reason: Short.nullable(),
});
export type Op = z.output<typeof Op>;

export const RunState = E(["queued", "light", "rem", "deep", "review", "applying", "complete", "failed", "cancelled"]);
export type RunState = z.output<typeof RunState>;

export const RunCounts = O({
  input: N,
  deferred: N,
  staged: N,
  blocked: N,
  stale: N,
  applied: N,
  rejected: N,
  applying: N,
});
export type RunCounts = z.output<typeof RunCounts>;

export const Run = O({
  id: I,
  scope: I,
  rev: R,
  state: RunState,
  fromSeq: N,
  throughSeq: N,
  memorySeq: N,
  startedAt: T,
  updatedAt: T,
  digest: H.nullable(),
  canApply: B,
  reason: Short.nullable(),
  counts: RunCounts,
});
export type Run = z.output<typeof Run>;

export const SelectionFields = {
  ...EditFields,
  digest: H,
  ops: z.array(I).min(1).max(30).refine((a) => new Set(a).size === a.length),
};

export const DecisionState = E(["pending", "applied", "rejected", "stale"]);
export type DecisionState = z.output<typeof DecisionState>;

export const Decision = O({
  id: I,
  run: Run,
  ops: Ids,
  state: DecisionState,
  receipt: I.nullable(),
});
export type Decision = z.output<typeof Decision>;

export const ChangeKind = E(["decision", "evidence", "condition", "correction", "memory", "status"]);
export type ChangeKind = z.output<typeof ChangeKind>;

export const Change = O({
  id: I,
  seq: N,
  stream: I.nullable(),
  at: T,
  text: Short,
  refs: Ids,
  kind: ChangeKind,
});
export type Change = z.output<typeof Change>;

export const HealthStatus = E(["ok", "syncing", "limited", "offline"]);
export type HealthStatus = z.output<typeof HealthStatus>;

export const Health = O({
  status: HealthStatus,
  lastScan: T.nullable(),
  pending: N,
  delayed: N,
  unreadable: N,
  reason: Short.nullable(),
});
export type Health = z.output<typeof Health>;

export const Board = O({
  v: z.literal(1),
  at: N,
  asOf: T,
  since: N,
  attention: pageSchema(Signal),
  streams: pageSchema(Ws),
  changes: pageSchema(Change),
  dreams: pageSchema(Run),
  health: Health,
});
export type Board = z.output<typeof Board>;

export const NowIn = O({ ...ScopeFields, since: N.optional(), limit: R.max(10).default(5) });
export type NowIn = z.output<typeof NowIn>;

export type Page<A> = {
  items: A[];
  nextCursor: string | null;
  at: number;
};

/** Exact Section 9 action registry for `continuity.*` actions owned by `@niwa-labs/niwa-continuity`. */
export const continuityActions = {
  "continuity.overview": api(NowIn, Board),
  "continuity.changes.list": api(O({ ...PagingFields, since: N, stream: I.optional() }), pageSchema(Change)),
  "continuity.evidence.get": api(O(GetFields), Cite),
  "continuity.workstream.list": api(
    O({ ...PagingFields, state: WsState.optional(), q: Short.optional(), current: B.optional() }),
    pageSchema(Ws),
  ),
  "continuity.workstream.get": api(O(GetFields), WsDetail),
  "continuity.workstream.points": api(O({ ...PagingFields, id: I, kind: Point.shape.kind.optional() }), pageSchema(Point)),
  "continuity.workstream.links": api(O({ ...PagingFields, id: I }), pageSchema(Link)),
  "continuity.workstream.sessions": api(O({ ...PagingFields, id: I }), pageSchema(Source)),
  "continuity.workstream.create": api(O({ ...CmdFields, title: Short, goal: S }), Ws),
  "continuity.workstream.update": api(
    O({ ...EditFields, title: Short.optional(), goal: S.optional(), state: WsState.optional() }).refine(
      (x) => !!(x.title || x.goal || x.state),
    ),
    Ws,
  ),
  "continuity.workstream.link": api(O({ ...EditFields, point: I }), Ws),
  "continuity.workstream.unlink": api(O({ ...EditFields, point: I }), Ws),
  "continuity.capsule.list": api(
    O({ ...PagingFields, source: I.optional(), stream: I.optional(), since: N.optional() }),
    pageSchema(CapsuleShort),
  ),
  "continuity.capsule.get": api(O(GetFields), Capsule),
  "continuity.distill.classify": api(O({ ...ScopeFields, source: I }), Source),
  "continuity.distill.config": api(O(ScopeFields), ConfigView),
  "continuity.distill.configure": api(O({ ...CmdFields, rev: R, config: Config }), ConfigView),
  "continuity.distill.run": api(O({ ...CmdFields, source: I, mode: E(["auto", "observer"]).default("auto") }), Job),
  "continuity.distill.status": api(O(GetFields), Job),
  "continuity.distill.list": api(O({ ...PagingFields, source: I.optional(), state: Job.shape.state.optional() }), pageSchema(Job)),
  "continuity.trigger.list": api(O({ ...PagingFields, stream: I.optional(), state: TrState.optional() }), pageSchema(Trigger)),
  "continuity.trigger.get": api(O(GetFields), Trigger),
  "continuity.trigger.create": api(
    O({ ...CmdFields, stream: I, intent: S, condition: Condition, refs: Ids.default([]), expiresAt: T.nullable().default(null) }),
    Trigger,
  ),
  "continuity.trigger.arm": api(O(EditFields), Trigger),
  "continuity.trigger.confirm": api(O({ ...EditFields, matchRefs: Refs }), Trigger),
  "continuity.trigger.cancel": api(O(EditFields), Trigger),
  "continuity.trigger.resolve": api(O(EditFields), Trigger),
  "continuity.signal.list": api(
    O({ ...PagingFields, stream: I.optional(), state: Signal.shape.state.default("visible") }),
    pageSchema(Signal),
  ),
  "continuity.signal.get": api(O(GetFields), Signal),
  "continuity.signal.snooze": api(O({ ...EditFields, until: T }), Signal),
  "continuity.signal.close": api(O(EditFields), Signal),
  "continuity.dream.run": api(O({ ...CmdFields, limit: R.max(200).default(200) }), Run),
  "continuity.dream.list": api(O({ ...PagingFields, state: RunState.optional(), reviewOnly: B.optional() }), pageSchema(Run)),
  "continuity.dream.status": api(O(GetFields), Run),
  "continuity.dream.retry": api(O(EditFields), Run),
  "continuity.dream.cancel": api(O(EditFields), Run),
  "continuity.dream.diff": api(O({ ...PagingFields, id: I, rev: R }), O({ run: Run, operations: pageSchema(Op) })),
  "continuity.dream.apply": api(O(SelectionFields), Decision),
  "continuity.dream.reject": api(O({ ...SelectionFields, reason: Short.optional() }), Decision),
  "continuity.dream.decision": api(O(GetFields), Decision),
} as const;

export type ContinuityActionName = keyof typeof continuityActions;

/** Structured error matching Section 9 `Fault` details. */
export class ContinuityError extends Error {
  override readonly name = "ContinuityError";
  readonly code: FaultCode;
  readonly details: Fault;

  constructor(fault: Fault) {
    const validated = Fault.parse(fault);
    super(`[${validated.code}] ${validated.message}`);
    this.code = validated.code;
    this.details = validated;
  }
}

export function fault(
  code: FaultCode,
  message: string,
  opts?: { retryable?: boolean; currentRev?: number; ids?: string[] },
): ContinuityError {
  const trimmed = message.trim().slice(0, 240) || code;
  return new ContinuityError({
    code,
    retryable: opts?.retryable ?? (code === "BUSY" || code === "CURSOR_STALE"),
    ...(opts?.currentRev === undefined ? {} : { currentRev: opts.currentRev }),
    ...(opts?.ids === undefined ? {} : { ids: opts.ids.slice(0, 64) }),
    message: trimmed,
  });
}

/** Max request payload size per Section 9.1 (64 KiB). */
export const MAX_REQUEST_BYTES = 65_536;

export function assertRequestBodyLimit(input: unknown): void {
  const bytes = Buffer.byteLength(JSON.stringify(input ?? null), "utf8");
  if (bytes > MAX_REQUEST_BYTES) {
    throw fault("LIMIT", `Request body (${bytes} bytes) exceeds 64 KiB limit`, { retryable: false });
  }
}

/**
 * RFC 8785 (JCS) canonical JSON serializer:
 * - Object keys sorted by UTF-16 code units; undefined properties omitted.
 * - Arrays preserve order; undefined items serialize as null.
 * - Finite numbers serialized per ES2015 Number.prototype.toString (-0 -> "0").
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("RFC 8785 canonical JSON cannot serialize non-finite numbers");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (t === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  throw new TypeError(`Cannot canonicalize value of type ${t}`);
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function canonicalSha256(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export interface CursorPayload<K = unknown> {
  readonly v: 1;
  readonly a: string;
  readonly p: string;
  readonly s: string;
  readonly f: string;
  readonly at: number;
  readonly o: string;
  readonly k: K;
}

function compactTag(value: string): string {
  return sha256Hex(value).slice(0, 16);
}

export function encodeSignedCursor<K>(payload: Omit<CursorPayload<K>, "v">, secret: string): string {
  const full = {
    v: 1 as const,
    a: compactTag(payload.a),
    p: compactTag(payload.p),
    s: compactTag(payload.s),
    f: compactTag(payload.f),
    at: payload.at,
    o: compactTag(payload.o),
    k: payload.k,
  };
  const body = Buffer.from(canonicalJson(full), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(body).digest("hex").slice(0, 24);
  const token = `${body}.${sig}`;
  if (token.length > 256) {
    throw fault("LIMIT", "Encoded pagination cursor exceeds 256 bytes");
  }
  return token;
}

export function decodeSignedCursor<K>(
  token: string,
  expected: {
    readonly action: string;
    readonly principal: string;
    readonly scopeKey: string;
    readonly filterHash: string;
    readonly sort: string;
    readonly minSupportedAt?: number;
  },
  secret: string,
): CursorPayload<K> {
  const dot = token.lastIndexOf(".");
  if (dot <= 0 || dot >= token.length - 1) {
    throw fault("CURSOR_STALE", "Malformed pagination cursor");
  }
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = createHmac("sha256", secret).update(body).digest("hex").slice(0, 24);
  const sigBuf = Buffer.from(sig, "utf8");
  const expBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    throw fault("CURSOR_STALE", "Invalid pagination cursor signature");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw fault("CURSOR_STALE", "Unreadable pagination cursor payload");
  }
  const cursor = parsed as Partial<CursorPayload<K>>;
  if (
    cursor.v !== 1 ||
    cursor.a !== compactTag(expected.action) ||
    cursor.p !== compactTag(expected.principal) ||
    cursor.s !== compactTag(expected.scopeKey) ||
    cursor.f !== compactTag(expected.filterHash) ||
    cursor.o !== compactTag(expected.sort) ||
    typeof cursor.at !== "number" ||
    !Number.isSafeInteger(cursor.at) ||
    cursor.at < 0
  ) {
    throw fault("CURSOR_STALE", "Pagination cursor does not match current query, principal, or permissions");
  }
  if (expected.minSupportedAt !== undefined && cursor.at < expected.minSupportedAt) {
    throw fault("CURSOR_STALE", "Pagination snapshot is no longer supported; reload from first page");
  }
  return cursor as CursorPayload<K>;
}
