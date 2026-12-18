import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { afterEach, expect, test } from "bun:test";
import type { PluginApi, PluginDb } from "@niwa-labs/niwa/plugin";

import {
  DEFAULT_HOST_CONFIG,
  Config,
  classifySource,
  continuityPlugin,
  createNiwaObserverExtractor,
  defaultDeterministicExtractor,
  parseObserverJsonToDraft,
} from "../src/index.ts";
import { createHostSourcePort, loadSelfSessions, rememberSelfSession } from "../src/sources.ts";
import type {
  Config as ConfigType,
  ContinuityController,
  ExtractedCapsuleDraft,
  ExtractedPointDraft,
  ObservedSessionMetadata,
  SourcePort,
  TranscriptEntry,
} from "../src/index.ts";
import type { ServiceContext } from "@niwa-labs/niwa/plugin";
import { processDueDistillJobs } from "../src/distill.ts";
import type { DistillExtractor } from "../src/distill.ts";
import { CONTINUITY_MIGRATIONS } from "../src/migrations.ts";
import {
  continuityDistillJobsTable,
  continuitySourceDetailsTable,
  continuitySourcesTable,
} from "../src/schema.ts";

const openDbs: Array<Database> = [];
afterEach(() => {
  for (const raw of openDbs.splice(0)) raw.close();
});

function createContinuityTestDb(): PluginDb {
  const sqlite = new Database(":memory:");
  openDbs.push(sqlite);
  const baseClient = drizzle(sqlite);
  for (const migration of CONTINUITY_MIGRATIONS) {
    if (migration.sql !== undefined) sqlite.exec(migration.sql);
    if (migration.up !== undefined) migration.up({ client: baseClient as never, sqlite });
  }
  let seq = 0;
  const decorate = (tx: Record<string, unknown>) =>
    Object.assign(tx, {
      sqlite,
      emit: (_type: unknown, _data: unknown, opts?: { id?: string }) => ({ seq: ++seq, id: opts?.id ?? `rec-${seq}` }),
      transaction: (fn: (inner: unknown) => unknown) => fn(tx),
    });
  const db = {
    open: true,
    client: baseClient,
    drizzle: baseClient,
    sqlite,
    migrate: () => undefined,
    appliedMigrations: () => [],
    transaction: (fn: (tx: unknown) => unknown) => baseClient.transaction((tx) => fn(decorate(tx as never))),
  };
  return db as unknown as PluginDb;
}

class TestPort implements SourcePort {
  private readonly sessions = new Map<string, { entries: TranscriptEntry[]; prefixHash: string | null }>();
  items: ObservedSessionMetadata[] = [];
  readIncarnationOverride?: string;
  digestMode = false;
  afterDigestOverride?: string;

  put(installation: string, nativeId: string, entries: TranscriptEntry[], prefixHash: string | null = null): void {
    this.sessions.set(`${installation}:${nativeId}:inc-1`, { entries, prefixHash });
  }

  async listMetadata() {
    return { items: this.items };
  }

  async readRange(opts: {
    readonly installation: string;
    readonly nativeId: string;
    readonly incarnation?: string;
    readonly after: number;
    readonly through?: number;
  }) {
    const incarnation = opts.incarnation ?? "inc-1";
    const rec = this.sessions.get(`${opts.installation}:${opts.nativeId}:${incarnation}`);
    if (rec === undefined) {
      return { incarnation, through: opts.after, prefixHash: null, entries: [], accessRev: "v1", status: "missing" as const };
    }
    // Open-prefix probe: when `through` points at the single placeholder entry, read all completed entries.
    const openPrefix = opts.through !== undefined && opts.through <= opts.after + 1;
    const through = openPrefix
      ? rec.entries.length
      : opts.through === undefined
        ? rec.entries.length
        : Math.min(opts.through, rec.entries.length);
    return {
      incarnation: this.readIncarnationOverride ?? incarnation,
      through,
      head: rec.entries.length,
      ...(this.digestMode
        ? {
            prefixHash: `digest-${through}`,
            afterDigest: this.afterDigestOverride ?? `digest-${opts.after}`,
          }
        : { prefixHash: rec.prefixHash }),
      entries: rec.entries.filter((e) => e.ord >= opts.after && e.ord < through),
      accessRev: "v1",
      status: "available" as const,
    };
  }

  async readRecordBytes() {
    return { status: "missing" as const };
  }
}

function insertSource(
  db: PluginDb,
  params: {
    readonly id: string;
    readonly scope?: string;
    readonly nativeId: string;
    readonly kind: string;
    readonly origin?: string;
    readonly parentId?: string | null;
    readonly protected?: boolean;
    readonly head?: number;
    readonly covered?: number;
    readonly lastMeaningful?: number;
  },
): void {
  const scope = params.scope ?? "scope-test";
  db.client
    .insert(continuitySourcesTable)
    .values({
      id: params.id,
      scope,
      installation: "fake",
      nativeId: params.nativeId,
      incarnation: "inc-1",
      origin: params.origin ?? "managed",
      kind: params.kind,
      protected: params.protected ? 1 : 0,
      humanTouched: params.kind === "human" ? 1 : 0,
      classRev: 1,
      messageRev: 1,
      reasonsJson: "[]",
      harness: "fake-harness",
      provider: null,
      parentId: params.parentId ?? null,
      runId: null,
      agentId: null,
      lastMeaningful: params.lastMeaningful ?? 1000,
      lastRequest: null,
      cacheAnchor: null,
      clockQuality: "observed",
      generation: 1,
      head: params.head ?? 2,
      covered: params.covered ?? 0,
      prefixHash: null,
      accessRev: "v1",
      state: "active",
    })
    .run();
  db.client
    .insert(continuitySourceDetailsTable)
    .values({
      sourceId: params.id,
      label: `session ${params.nativeId}`,
      cwd: null,
      openSession: null,
      messageTarget: null,
      canMessage: 0,
      lifetime: null,
      terminal: 0,
      running: 0,
      lastHandoffAt: null,
      handoffHead: null,
      updatedAt: 1000,
    })
    .run();
}

function insertDueJob(
  db: PluginDb,
  params: { readonly id: string; readonly sourceId: string; readonly now: number; readonly hi?: number },
): void {
  const now = params.now;
  db.client
    .insert(continuityDistillJobsTable)
    .values({
      id: params.id,
      sourceId: params.sourceId,
      generation: 1,
      cause: "idle",
      state: "scheduled",
      dueAt: now,
      expiresAt: null,
      path: null,
      lo: 0,
      hi: params.hi ?? 2,
      attempts: 0,
      leaseUntil: null,
      fence: 0,
      reason: null,
      capsuleId: null,
      configRev: 1,
      costJson: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

const baseEntries: TranscriptEntry[] = [
  { stableId: "e-0", ord: 0, role: "owner", at: 1000, text: "Decided: keep structured facts for detectors.", complete: true },
  { stableId: "e-1", ord: 1, role: "assistant", at: 1001, text: "Implemented structured observer parsing and verified tests.", complete: true },
];

test("Config observerEffort accepts low/medium/high and defaults legacy configs to low", () => {
  const legacy = { ...DEFAULT_HOST_CONFIG } as Record<string, unknown>;
  delete legacy.observerEffort;
  expect(Config.parse(legacy).observerEffort).toBe("low");
  expect(Config.parse({ ...DEFAULT_HOST_CONFIG, observerEffort: "high" }).observerEffort).toBe("high");
  expect(() => Config.parse({ ...DEFAULT_HOST_CONFIG, observerEffort: "extreme" })).toThrow();
});

test("parseObserverJsonToDraft lifts structured facts, artifacts, and conditions into grounded point drafts", () => {
  const entries: TranscriptEntry[] = [
    { stableId: "e-0", ord: 0, role: "owner", at: 2000, text: "Service status is ok in prod.", complete: true },
    { stableId: "e-1", ord: 1, role: "assistant", at: 2001, text: "We will revisit after deploy passes.", complete: true },
    { stableId: "e-2", ord: 2, role: "tool", at: 2002, text: "CI build passed", complete: true },
  ];
  const raw = JSON.stringify({
    title: "Structured observer facts",
    goal: "Emit structured facts and conditions",
    delta: "Parsed structured facts, artifacts, and conditions from observer JSON.",
    handoff: {
      goal: "Emit structured facts and conditions",
      state: "Parsed structured observer output",
      verified: ["CI build passed"],
      limits: [],
      remaining: ["Revisit after deploy"],
      next: "Revisit after deploy passes",
    },
    points: [
      {
        kind: "evidence",
        text: "CI build passed",
        actor: "tool",
        status: "current",
        evidenceIdx: 2,
        artifact: { ref: "ci:build", state: "passed" },
      },
      {
        kind: "decision",
        text: "Service status is ok in prod",
        actor: "owner",
        status: "current",
        evidenceIdx: 0,
        fact: { subject: "svc", key: "status", context: "prod", value: "ok" },
      },
      {
        kind: "discovery",
        text: "Reported latency threshold",
        actor: "assistant",
        status: "current",
        evidenceIdx: 1,
        fact: { subject: "svc", key: "latency", context: "prod", value: "42", proof: "reported" },
      },
      {
        kind: "condition",
        text: "Revisit after deploy passes",
        actor: "owner",
        status: "open",
        evidenceIdx: 1,
        condition: { intent: "Revisit after deploy passes", artifact: { ref: "deploy:prod", state: "passed" } },
      },
      {
        kind: "loop",
        text: "When deploy fails revisit this",
        actor: "assistant",
        status: "open",
        evidenceIdx: 1,
        condition: { intent: "When deploy fails revisit this" },
      },
      {
        kind: "action",
        text: "Malformed fact must be ignored without dropping the draft",
        actor: "assistant",
        status: "current",
        evidenceIdx: 1,
        fact: { subject: "", key: "broken", context: "prod", value: 1 },
      },
    ],
  });

  const draft = parseObserverJsonToDraft({
    raw,
    entries,
    version: "test-observer-v1",
    modelAllowed: true,
    allowDefaultAnchor: false,
  });

  expect(draft.points).toHaveLength(6);
  const artifactPoint = draft.points[0]!;
  expect(artifactPoint.fact).toMatchObject({
    subject: "ci:build",
    key: "artifact.state",
    context: "default",
    value: "passed",
    proof: "verified",
    validFrom: 2002,
    validTo: null,
  });
  expect(artifactPoint.artifactRef).toBe("ci:build");
  expect(artifactPoint.artifactState).toBe("passed");

  const ownerFact = draft.points[1]!;
  expect(ownerFact.fact).toMatchObject({ subject: "svc", key: "status", context: "prod", value: "ok", proof: "owner" });
  expect(ownerFact.citations[0]!.recordId).toBe("e-0");

  const reportedFact = draft.points[2]!;
  expect(reportedFact.fact).toMatchObject({ value: 42, proof: "reported" });

  const artifactCondition = draft.points[3]!;
  expect(artifactCondition.conditionHint).toMatchObject({
    intent: "Revisit after deploy passes",
    artifactRef: "deploy:prod",
    artifactState: "passed",
    ambiguous: false,
    ownerVoiced: true,
  });
  expect(artifactCondition.goalHint).toBe("Revisit after deploy passes");

  const semanticCondition = draft.points[4]!;
  expect(semanticCondition.conditionHint).toMatchObject({
    intent: "When deploy fails revisit this",
    ambiguous: true,
    ownerVoiced: false,
  });

  expect(draft.points[5]!.fact).toBeNull();
  expect(draft.points[5]!.artifactRef).toBeUndefined();
});

test("parseObserverJsonToDraft accepts flattened artifact fields and keeps structured condition facts", () => {
  const entries: TranscriptEntry[] = [
    { stableId: "e-0", ord: 0, role: "assistant", at: 3000, text: "Return once the acp smoke passes", complete: true },
  ];
  const raw = {
    title: "Flattened artifact condition",
    delta: "Accepted flattened structured fields.",
    points: [
      {
        kind: "evidence",
        text: "Smoke check passed",
        actor: "assistant",
        status: "current",
        evidenceIdx: 0,
        artifactRef: "acp-smoke",
        artifactState: "passed",
      },
      {
        kind: "condition",
        text: "Return when the acp smoke passes",
        actor: "assistant",
        status: "open",
        evidenceIdx: 0,
        condition: {
          intent: "Return when the acp smoke passes",
          subject: "acp",
          key: "smoke",
          context: "local",
          value: "passed",
          artifactRef: "acp-smoke",
          artifactState: "passed",
        },
      },
    ],
  };
  const draft = parseObserverJsonToDraft({
    raw,
    entries,
    version: "test-observer-v1",
    modelAllowed: true,
  });
  expect(draft.points[0]!.artifactRef).toBe("acp-smoke");
  expect(draft.points[0]!.fact).toMatchObject({ subject: "acp-smoke", key: "artifact.state", value: "passed" });
  expect(draft.points[1]!.conditionHint).toMatchObject({
    intent: "Return when the acp smoke passes",
    subject: "acp",
    key: "smoke",
    context: "local",
    value: "passed",
    artifactRef: "acp-smoke",
    artifactState: "passed",
    ambiguous: false,
  });
});

function makeObserverMock(mode: { response?: unknown } = {}) {
  const started: Array<Record<string, unknown>> = [];
  const ended: string[] = [];
  const mockApi = {
    actionMeta(name: string) {
      if (name === "session.start" || name === "session.turn-wait" || name === "session.end") return { name };
      return undefined;
    },
    async call(ref: { name: string }, input: Record<string, unknown>) {
      if (ref.name === "session.start") {
        started.push(input);
        const idx = started.length;
        return {
          session: `s-obs-${idx}`,
          ref: `ncode-flash native-${idx}`,
          handle: { session: `s-obs-${idx}`, operation: `op-${idx}`, turn: 1 },
        };
      }
      if (ref.name === "session.turn-wait") {
        return {
          status: "completed",
          value: JSON.stringify(
            mode.response ?? {
              title: "Observer structured output",
              delta: "Observer emitted structured facts.",
              points: [
                {
                  kind: "evidence",
                  text: "Observer verified build",
                  actor: "assistant",
                  status: "current",
                  evidenceIdx: 0,
                  fact: { subject: "build", key: "state", context: "ci", value: "passed", proof: "verified" },
                },
              ],
            },
          ),
          usage: { input: 100, output: 40 },
        };
      }
      if (ref.name === "session.end") {
        ended.push(String(input.session));
        return { ended: true };
      }
      throw new Error(`unexpected action ${ref.name}`);
    },
  } as unknown as PluginApi;
  return { api: mockApi, started, ended };
}

function makeSourceForExtractor() {
  return {
    id: "src-test",
    scope: "scope-test",
    installation: "fake",
    nativeId: "native-1",
    incarnation: "inc-1",
    origin: "managed",
    kind: "workflow",
    protected: 0,
    humanTouched: 0,
    classRev: 1,
    messageRev: 1,
    reasonsJson: "[]",
    harness: "fake-harness",
    provider: null,
    parentId: null,
    runId: null,
    agentId: null,
    lastMeaningful: 1000,
    lastRequest: null,
    cacheAnchor: null,
    clockQuality: "observed",
    generation: 1,
    head: 1,
    covered: 0,
    prefixHash: null,
    accessRev: "v1",
    state: "active",
  } as const;
}

test("createNiwaObserverExtractor forwards effort and disables PTC only for low-effort ncode and returns structured facts", async () => {
  const ncode = makeObserverMock();
  const ncodeExtractor = createNiwaObserverExtractor(ncode.api, { harness: "ncode-flash", cwd: "/work/demo" });
  const source = makeSourceForExtractor();
  const entries: TranscriptEntry[] = [
    { stableId: "e-0", ord: 0, role: "assistant", at: 1000, text: "Build passed in CI", complete: true },
  ];

  const lowDraft = await ncodeExtractor.extract({
    scope: "scope-test",
    source,
    sourceLabel: "Observer structured output",
    path: "observer",
    entries,
    previousHandoff: null,
    modelAllowed: true,
    effort: "low",
  });
  expect(ncode.started[0]).toMatchObject({ effort: "low", ncode: { ptc: false }, tools: "niwa-only", visible: { actions: [] } });
  expect(String(ncode.started[0]!.prompt)).toContain('"fact"');
  expect(String(ncode.started[0]!.prompt)).toContain('"condition"');
  expect(lowDraft.points[0]!.fact).toMatchObject({ subject: "build", key: "state", context: "ci", value: "passed", proof: "verified" });
  expect(ncode.ended).toEqual(["s-obs-1"]);

  await ncodeExtractor.extract({
    scope: "scope-test",
    source,
    sourceLabel: "Observer structured output",
    path: "observer",
    entries,
    previousHandoff: null,
    modelAllowed: true,
    effort: "medium",
  });
  expect(ncode.started[1]).toMatchObject({ effort: "medium" });
  expect(ncode.started[1]!.ncode).toBeUndefined();

  const other = makeObserverMock();
  const otherExtractor = createNiwaObserverExtractor(other.api, { harness: "codex", cwd: "/work/demo", effort: "low" });
  await otherExtractor.extract({
    scope: "scope-test",
    source,
    sourceLabel: "Observer structured output",
    path: "observer",
    entries,
    previousHandoff: null,
    modelAllowed: true,
  });
  expect(other.started[0]).toMatchObject({ effort: "low" });
  expect(other.started[0]!.ncode).toBeUndefined();
});

test("createNiwaObserverExtractor reports the new observer self-session before turn-wait for durable restart tracking", async () => {
  const db = createContinuityTestDb();
  const events: string[] = [];
  const api = {
    db,
    actionMeta: () => ({ name: "stub" }),
    async call(ref: { name: string }, input: Record<string, unknown>) {
      events.push(ref.name);
      if (ref.name === "session.start") {
        return { session: "s-selfDur-1", ref: "ncode-flash native-dur-1", handle: { session: "s-selfDur-1", operation: "op-1", turn: 1 } };
      }
      if (ref.name === "session.turn-wait") {
        expect(loadSelfSessions(db).has("s-selfDur-1")).toBe(true);
        return { status: "completed", value: JSON.stringify({ title: "Self session tracked", delta: "Tracked.", points: [] }), usage: { input: 10, output: 5 } };
      }
      if (ref.name === "session.end") {
        expect(input.session).toBe("s-selfDur-1");
        return { ended: true };
      }
      throw new Error(`unexpected ${ref.name}`);
    },
  } as unknown as PluginApi;
  const selfSessions = new Set<string>();
  const extractor = createNiwaObserverExtractor(api, {
    harness: "ncode-flash",
    selfSessions,
    now: () => 1234,
  });
  await extractor.extract({
    scope: "scope-test",
    source: makeSourceForExtractor(),
    sourceLabel: "Self session tracked",
    path: "observer",
    entries: [{ stableId: "e-0", ord: 0, role: "assistant", at: 1000, text: "Tracked observer work.", complete: true }],
    previousHandoff: null,
    modelAllowed: true,
  });
  expect(events.slice(0, 2)).toEqual(["session.start", "session.turn-wait"]);
  expect(selfSessions.has("s-selfDur-1")).toBe(true);
  expect(selfSessions.has("ncode-flash:native-dur-1")).toBe(true);
  const persisted = loadSelfSessions(db);
  expect(persisted.has("s-selfDur-1")).toBe(true);
  expect(persisted.has("ncode-flash native-dur-1")).toBe(true);
  expect(persisted.has("ncode-flash:native-dur-1")).toBe(true);
  expect(events.at(-1)).toBe("session.end");
});

test("persisted observer self-session identities reload across restart and are classified internal by the host source port", async () => {
  const db = createContinuityTestDb();
  const live = new Set<string>(["keep-me"]);
  rememberSelfSession(live, db, { session: "s-restart-1", ref: "ncode-flash native-restart-1" }, 5000);
  const reloaded = loadSelfSessions(db);
  expect(reloaded.has("s-restart-1")).toBe(true);
  expect(reloaded.has("ncode-flash native-restart-1")).toBe(true);
  expect(reloaded.has("ncode-flash:native-restart-1")).toBe(true);
  expect(reloaded.has("keep-me")).toBe(false);

  const api = {
    actionMeta: (name: string) => (name === "session.list" ? { name } : undefined),
    async call(ref: { name: string }) {
      if (ref.name === "session.list") {
        return {
          sessions: [
            {
              ref: "ncode-flash native-restart-1",
              id: "s-restart-1",
              title: "Observer session",
              state: "ended",
              startedAt: 5000,
              lastActivityAt: 5000,
              cwd: null,
              context: "isolated",
            },
          ],
          belongings: [],
          unreadable: [],
        };
      }
      throw new Error(`unsupported action ${ref.name}`);
    },
  } as unknown as PluginApi;

  const filteredPort = createHostSourcePort(api, { selfSessions: reloaded, now: () => 6000 });
  const filtered = await filteredPort.listMetadata({});
  const hiddenMeta = filtered.items.find((item) => item.nativeId === "native-restart-1");
  expect(hiddenMeta?.managedId).toBe("s-restart-1");
  expect(hiddenMeta?.classification?.isContinuityInternal).toBe(true);
  expect(classifySource(hiddenMeta!.classification!).skip).toBe(true);

  const freshPort = createHostSourcePort(api, { selfSessions: new Set<string>(), now: () => 6000 });
  const leaked = await freshPort.listMetadata({});
  const leakedMeta = leaked.items.find((item) => item.nativeId === "native-restart-1");
  expect(leakedMeta?.classification?.isContinuityInternal).toBeUndefined();
  expect(classifySource(leakedMeta!.classification!).skip).toBe(false);
});

test("plugin service start hydrates persisted self-sessions before the first reconcile so ended observers never become sources", async () => {
  const db = createContinuityTestDb();
  rememberSelfSession(new Set<string>(), db, { session: "s-old-observer", ref: "ncode-flash native-old-observer" }, 5000);

  let controller: ContinuityController | undefined;
  const api = {
    db,
    declare: () => undefined,
    offer: () => undefined,
    action: () => undefined,
    catalog: () => undefined,
    live: () => undefined,
    on: () => undefined,
    subscribers: () => undefined,
    summarize: () => undefined,
    needs: () => undefined,
    recordType: () => undefined,
    actionMeta: (name: string) => (name === "session.list" ? { name } : undefined),
    call: async (ref: { name: string }) => {
      if (ref.name === "session.list") {
        return {
          sessions: [
            {
              ref: "ncode-flash native-old-observer",
              id: "s-old-observer",
              title: "Ended observer session",
              state: "ended",
              startedAt: 5000,
              lastActivityAt: 5000,
              cwd: null,
              context: "isolated",
            },
          ],
          belongings: [],
          unreadable: [],
        };
      }
      throw new Error(`unexpected action ${ref.name}`);
    },
    emit: async () => ({ seq: 0 }),
    emitAll: async () => [],
    onCommit: () => () => undefined,
    service: (start: (ctx: ServiceContext) => unknown) => {
      start({
        now: () => 6_000,
        schedule: () => () => undefined,
        emit: async () => ({ seq: 0 }),
        emitAll: async () => [],
      } as unknown as ServiceContext);
    },
  } as unknown as PluginApi;

  const built = continuityPlugin({
    defaultScope: "scope-restart",
    reconcileIntervalMs: 0,
    defaultConfig: { enabled: true },
    onReady: (c) => {
      controller = c;
    },
  });
  built.setup(api);
  expect(controller).toBeDefined();
  const reconciled = await controller!.reconcile({ isInitialScan: true });
  expect(reconciled.scanned).toBe(1);
  const sources = db.sqlite
    .query<{ id: string; native_id: string; kind: string }, []>(
      "SELECT id, native_id, kind FROM continuity_sources",
    )
    .all();
  expect(sources).toEqual([]);
});

test("processDueDistillJobs runs due extracts concurrently up to maxConcurrent and routes managed AI to observer with configured effort", async () => {
  const db = createContinuityTestDb();
  const port = new TestPort();
  const now = 10_000;
  for (const id of ["wf-1", "wf-2", "wf-3"]) {
    port.put("fake", id, baseEntries);
    insertSource(db, { id, nativeId: id, kind: "workflow", head: 2 });
    insertDueJob(db, { id: `job-${id}`, sourceId: id, now, hi: 2 });
  }

  const gates: Array<() => void> = [];
  const efforts: string[] = [];
  let active = 0;
  let maxActive = 0;
  const extracting = defaultDeterministicExtractor;
  const extractor: DistillExtractor = {
    version: "test-concurrent",
    async extract(ctx) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      efforts.push(ctx.effort ?? "unset");
      await new Promise<void>((resolve) => gates.push(resolve));
      active -= 1;
      return extracting.extract(ctx);
    },
  };
  const defaultConfig: ConfigType = {
    ...DEFAULT_HOST_CONFIG,
    enabled: true,
    observerEffort: "high",
    minQuietMs: 1,
    maxConcurrent: 2,
    maxObserverTokensDay: 100_000,
    global: { ttlMs: null, afterMs: 1, leadMs: 0 },
  };

  const done = processDueDistillJobs({ db, port, extractor, now, defaultConfig });
  await waitFor(() => gates.length === 2);
  expect(active).toBe(2);
  expect(maxActive).toBe(2);

  gates[0]!();
  await waitFor(() => gates.length === 3);
  expect(maxActive).toBe(2);
  gates[1]!();
  gates[2]!();
  const result = await done;

  expect(result.processed).toBe(3);
  expect(result.capsuleIds).toHaveLength(3);
  expect(maxActive).toBe(2);
  expect(new Set(efforts)).toEqual(new Set(["high"]));

  const jobs = db.sqlite
    .query<{ state: string; path: string | null; capsule_id: string | null }, []>(
      "SELECT state, path, capsule_id FROM continuity_distill_jobs ORDER BY id",
    )
    .all();
  expect(jobs).toHaveLength(3);
  for (const job of jobs) {
    expect(job.state).toBe("done");
    expect(job.path).toBe("observer");
    expect(job.capsule_id).not.toBeNull();
  }
  const capsules = db.sqlite
    .query<{ path: string; quality: string; source_id: string }, []>(
      "SELECT path, quality, source_id FROM continuity_capsules ORDER BY source_id",
    )
    .all();
  expect(capsules).toHaveLength(3);
  for (const cap of capsules) {
    expect(cap.path).toBe("observer");
    expect(cap.quality).toBe("verified");
  }
});

test("subagent jobs stay on the lightweight receipt path", async () => {
  const db = createContinuityTestDb();
  const port = new TestPort();
  const now = 20_000;
  port.put("fake", "sub-1", baseEntries);
  insertSource(db, { id: "sub-1", nativeId: "sub-1", kind: "subagent", parentId: "parent-src", head: 2 });
  insertDueJob(db, { id: "job-sub-1", sourceId: "sub-1", now, hi: 2 });

  const result = await processDueDistillJobs({
    db,
    port,
    extractor: defaultDeterministicExtractor,
    now,
    defaultConfig: { ...DEFAULT_HOST_CONFIG, enabled: true, maxObserverTokensDay: 100_000 },
  });
  expect(result.capsuleIds).toHaveLength(1);
  const job = db.sqlite
    .query<{ state: string; path: string | null }, []>(
      "SELECT state, path FROM continuity_distill_jobs WHERE id = 'job-sub-1'",
    )
    .get();
  expect(job).toMatchObject({ state: "limited", path: "receipt" });
  const capsule = db.sqlite
    .query<{ path: string; quality: string }, []>("SELECT path, quality FROM continuity_capsules")
    .get();
  expect(capsule).toMatchObject({ path: "receipt", quality: "limited" });
});

test("probe job persists authoritative incarnation and head discovered by readRange", async () => {
  const db = createContinuityTestDb();
  const port = new TestPort();
  const now = 15_000;
  port.put("fake", "probe-1", baseEntries);
  port.readIncarnationOverride = "inc-real";
  insertSource(db, { id: "probe-1", nativeId: "probe-1", kind: "workflow", head: 1, covered: 0 });
  insertDueJob(db, { id: "job-probe-1", sourceId: "probe-1", now, hi: 1 });

  const result = await processDueDistillJobs({
    db,
    port,
    extractor: defaultDeterministicExtractor,
    now,
    defaultConfig: { ...DEFAULT_HOST_CONFIG, enabled: true, maxObserverTokensDay: 100_000 },
  });
  expect(result.capsuleIds).toHaveLength(1);
  const src = db.sqlite
    .query<{ incarnation: string; head: number; covered: number }, []>(
      "SELECT incarnation, head, covered FROM continuity_sources WHERE id = 'probe-1'",
    )
    .get();
  expect(src).toEqual({ incarnation: "inc-real", head: 2, covered: 2 });
  const capsule = db.sqlite
    .query<{ lo: number; hi: number; path: string }, []>("SELECT lo, hi, path FROM continuity_capsules")
    .get();
  expect(capsule).toEqual({ lo: 0, hi: 2, path: "observer" });
});

test("scheduled jobs for superseded sources are skipped instead of resurrecting zombie sources", async () => {
  const db = createContinuityTestDb();
  const port = new TestPort();
  const now = 16_000;
  port.put("fake", "zombie-1", baseEntries);
  insertSource(db, { id: "zombie-1", nativeId: "zombie-1", kind: "workflow", head: 2 });
  db.sqlite.query("UPDATE continuity_sources SET state = 'superseded' WHERE id = 'zombie-1'").run();
  insertDueJob(db, { id: "job-zombie-1", sourceId: "zombie-1", now, hi: 2 });

  const result = await processDueDistillJobs({
    db,
    port,
    extractor: defaultDeterministicExtractor,
    now,
    defaultConfig: { ...DEFAULT_HOST_CONFIG, enabled: true, maxObserverTokensDay: 100_000 },
  });
  expect(result.processed).toBe(0);
  expect(result.capsuleIds).toHaveLength(0);
  const job = db.sqlite
    .query<{ state: string; reason: string | null }, []>(
      "SELECT state, reason FROM continuity_distill_jobs WHERE id = 'job-zombie-1'",
    )
    .get();
  expect(job).toEqual({ state: "skipped", reason: "source_inactive" });
  const src = db.sqlite
    .query<{ state: string; generation: number }, []>(
      "SELECT state, generation FROM continuity_sources WHERE id = 'zombie-1'",
    )
    .get();
  expect(src).toEqual({ state: "superseded", generation: 1 });
});

test("append reads compare stored covered digest to afterDigest and persist prefixHash at the covered boundary", async () => {
  const db = createContinuityTestDb();
  const port = new TestPort();
  port.digestMode = true;
  port.put("fake", "append-1", [baseEntries[0]!]);
  insertSource(db, { id: "append-1", nativeId: "append-1", kind: "workflow", head: 1, covered: 0 });
  db.sqlite.query("UPDATE continuity_sources SET prefix_hash = 'digest-0' WHERE id = 'append-1'").run();
  insertDueJob(db, { id: "job-append-1", sourceId: "append-1", now: 17_000, hi: 1 });

  const first = await processDueDistillJobs({
    db,
    port,
    extractor: defaultDeterministicExtractor,
    now: 17_000,
    defaultConfig: { ...DEFAULT_HOST_CONFIG, enabled: true, maxObserverTokensDay: 100_000 },
  });
  expect(first.capsuleIds).toHaveLength(1);
  expect(
    db.sqlite
      .query<{ state: string; covered: number; head: number; prefix_hash: string | null }, []>(
        "SELECT state, covered, head, prefix_hash FROM continuity_sources WHERE id = 'append-1'",
      )
      .get(),
  ).toEqual({ state: "active", covered: 1, head: 1, prefix_hash: "digest-1" });

  // Normal append: afterDigest at covered=1 matches the persisted covered-boundary digest; no rotation.
  const appended: TranscriptEntry[] = [
    ...baseEntries,
    { stableId: "e-2", ord: 2, role: "assistant", at: 1002, text: "Third entry appended to the same transcript.", complete: true },
  ];
  port.put("fake", "append-1", appended);
  db.sqlite.query("UPDATE continuity_sources SET head = 3 WHERE id = 'append-1'").run();
  insertDueJob(db, { id: "job-append-2", sourceId: "append-1", now: 18_000, hi: 3 });
  const second = await processDueDistillJobs({
    db,
    port,
    extractor: defaultDeterministicExtractor,
    now: 18_000,
    defaultConfig: { ...DEFAULT_HOST_CONFIG, enabled: true, maxObserverTokensDay: 100_000 },
  });
  expect(second.capsuleIds).toHaveLength(1);
  const afterAppend = db.sqlite
    .query<{ id: string; state: string; covered: number; head: number; prefix_hash: string | null }, []>(
      "SELECT id, state, covered, head, prefix_hash FROM continuity_sources",
    )
    .all();
  expect(afterAppend).toEqual([
    { id: "append-1", state: "active", covered: 3, head: 3, prefix_hash: "digest-3" },
  ]);

  // Changed covered prefix: afterDigest at covered=3 no longer matches -> rotate/supersede without keeping wrong digest.
  port.afterDigestOverride = "digest-replaced";
  db.sqlite.query("UPDATE continuity_sources SET last_meaningful = 19000 WHERE id = 'append-1'").run();
  insertDueJob(db, { id: "job-append-3", sourceId: "append-1", now: 19_000, hi: 3 });
  const third = await processDueDistillJobs({
    db,
    port,
    extractor: defaultDeterministicExtractor,
    now: 19_000,
    defaultConfig: { ...DEFAULT_HOST_CONFIG, enabled: true, maxObserverTokensDay: 100_000 },
  });
  expect(third.capsuleIds).toHaveLength(0);
  const rotatedJob = db.sqlite
    .query<{ state: string; reason: string | null }, []>(
      "SELECT state, reason FROM continuity_distill_jobs WHERE id = 'job-append-3'",
    )
    .get();
  expect(rotatedJob).toEqual({ state: "superseded", reason: "prefix_changed" });
  const resetSource = db.sqlite
    .query<{ id: string; state: string; covered: number; head: number; prefix_hash: string | null; generation: number }, []>(
      "SELECT id, state, covered, head, prefix_hash, generation FROM continuity_sources",
    )
    .all();
  expect(resetSource).toEqual([
    { id: "append-1", state: "active", covered: 0, head: 3, prefix_hash: null, generation: 2 },
  ]);
  const freshJobs = db.sqlite
    .query<{ id: string; state: string; due_at: number }, []>(
      "SELECT id, state, due_at FROM continuity_distill_jobs WHERE source_id = 'append-1' AND state = 'scheduled'",
    )
    .all();
  expect(freshJobs).toHaveLength(1);
  const wrongDigestRows = db.sqlite
    .query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM continuity_sources WHERE prefix_hash = 'digest-replaced'",
    )
    .get();
  expect(wrongDigestRows?.count).toBe(0);

  // Fresh replay from covered=0 settles on the same source row once and stores the new covered-boundary digest.
  port.afterDigestOverride = undefined;
  const replay = await processDueDistillJobs({
    db,
    port,
    extractor: defaultDeterministicExtractor,
    now: freshJobs[0]!.due_at,
    defaultConfig: { ...DEFAULT_HOST_CONFIG, enabled: true, maxObserverTokensDay: 100_000 },
  });
  expect(replay.capsuleIds).toHaveLength(1);
  const settledSource = db.sqlite
    .query<{ id: string; state: string; covered: number; head: number; prefix_hash: string | null; generation: number }, []>(
      "SELECT id, state, covered, head, prefix_hash, generation FROM continuity_sources",
    )
    .all();
  expect(settledSource).toEqual([
    { id: "append-1", state: "active", covered: 3, head: 3, prefix_hash: "digest-3", generation: 2 },
  ]);
});

test("partial multi-chunk commit clears prefixHash below the delivered boundary and next read does not rotate", async () => {
  const db = createContinuityTestDb();
  const port = new TestPort();
  port.digestMode = true;
  const hugeEntries: TranscriptEntry[] = [
    { stableId: "big-0", ord: 0, role: "owner", at: 1000, text: "A".repeat(17_000), complete: true },
    { stableId: "big-1", ord: 1, role: "assistant", at: 1001, text: "B".repeat(17_000), complete: true },
  ];
  port.put("fake", "chunk-1", hugeEntries);
  insertSource(db, { id: "chunk-1", nativeId: "chunk-1", kind: "workflow", head: 2, covered: 0 });
  db.sqlite.query("UPDATE continuity_sources SET prefix_hash = 'digest-0' WHERE id = 'chunk-1'").run();
  insertDueJob(db, { id: "job-chunk-1", sourceId: "chunk-1", now: 20_000, hi: 2 });

  let failSecondChunk = true;
  let calls = 0;
  const flakyExtractor: DistillExtractor = {
    version: "test-flaky",
    async extract(ctx) {
      calls += 1;
      if (failSecondChunk && calls === 2) {
        failSecondChunk = false;
        throw new Error("transient extractor failure mid-chunk");
      }
      return defaultDeterministicExtractor.extract(ctx);
    },
  };
  const first = await processDueDistillJobs({
    db,
    port,
    extractor: flakyExtractor,
    now: 20_000,
    defaultConfig: { ...DEFAULT_HOST_CONFIG, enabled: true, maxObserverTokensDay: 100_000 },
  });
  expect(first.capsuleIds).toHaveLength(1);
  const partial = db.sqlite
    .query<{ covered: number; head: number; prefix_hash: string | null }, []>(
      "SELECT covered, head, prefix_hash FROM continuity_sources WHERE id = 'chunk-1'",
    )
    .get();
  expect(partial).toEqual({ covered: 1, head: 2, prefix_hash: null });
  const retryJob = db.sqlite
    .query<{ state: string; due_at: number }, []>(
      "SELECT state, due_at FROM continuity_distill_jobs WHERE id = 'job-chunk-1'",
    )
    .get();
  expect(retryJob?.state).toBe("scheduled");

  const second = await processDueDistillJobs({
    db,
    port,
    extractor: flakyExtractor,
    now: retryJob!.due_at,
    defaultConfig: { ...DEFAULT_HOST_CONFIG, enabled: true, maxObserverTokensDay: 100_000 },
  });
  expect(second.capsuleIds).toHaveLength(1);
  const sources = db.sqlite
    .query<{ id: string; state: string; covered: number; head: number; prefix_hash: string | null }, []>(
      "SELECT id, state, covered, head, prefix_hash FROM continuity_sources",
    )
    .all();
  expect(sources).toEqual([
    { id: "chunk-1", state: "active", covered: 2, head: 2, prefix_hash: "digest-2" },
  ]);
});

test("noisy receipt siblings per scope+parent serialize so dedup sees committed siblings while failures survive", async () => {
  const db = createContinuityTestDb();
  const port = new TestPort();
  const now = 21_000;
  const heartbeat: TranscriptEntry[] = [
    {
      stableId: "hb-0",
      ord: 0,
      role: "tool",
      at: 1000,
      text: "Step heartbeat: lint check passed with 0 warnings.",
      complete: true,
    },
  ];
  port.put("fake", "sib-1", heartbeat);
  port.put("fake", "sib-2", heartbeat);
  insertSource(db, { id: "sib-1", nativeId: "sib-1", kind: "subagent", parentId: "parent-group", head: 1 });
  insertSource(db, { id: "sib-2", nativeId: "sib-2", kind: "subagent", parentId: "parent-group", head: 1 });
  insertDueJob(db, { id: "job-sib-1", sourceId: "sib-1", now, hi: 1 });
  insertDueJob(db, { id: "job-sib-2", sourceId: "sib-2", now, hi: 1 });

  const gates: Array<() => void> = [];
  let active = 0;
  let maxActive = 0;
  const extractor: DistillExtractor = {
    version: "test-sibling",
    async extract(ctx) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => gates.push(resolve));
      active -= 1;
      return defaultDeterministicExtractor.extract(ctx);
    },
  };
  const done = processDueDistillJobs({
    db,
    port,
    extractor,
    now,
    defaultConfig: {
      ...DEFAULT_HOST_CONFIG,
      enabled: true,
      minQuietMs: 1,
      maxConcurrent: 4,
      maxObserverTokensDay: 100_000,
      global: { ttlMs: null, afterMs: 1, leadMs: 0 },
    },
  });
  await waitFor(() => gates.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(gates).toHaveLength(1);
  expect(active).toBe(1);
  gates[0]!();
  const result = await done;
  expect(result.capsuleIds).toHaveLength(1);
  expect(maxActive).toBe(1);

  const jobs = db.sqlite
    .query<{ id: string; state: string; reason: string | null }, []>(
      "SELECT id, state, reason FROM continuity_distill_jobs ORDER BY id",
    )
    .all();
  expect(jobs).toContainEqual(expect.objectContaining({ state: "limited" }));
  expect(jobs).toContainEqual(expect.objectContaining({ state: "skipped", reason: "deduplicated_noisy_child" }));
  const heartbeats = db.sqlite
    .query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM continuity_points WHERE body LIKE '%lint check passed%'",
    )
    .get();
  expect(heartbeats?.count).toBe(1);
});

test("plugin lifecycle events drive reconcile and tick on the host clock and wire structured facts into detectors", async () => {
  const db = createContinuityTestDb();
  const port = new TestPort();
  port.put("fake", "native-1", baseEntries);
  port.items = [
    {
      installation: "fake",
      nativeId: "native-1",
      incarnation: "inc-1",
      managedId: "s-life-1",
      harness: "fake-harness",
      scopeHint: "scope-events",
      lastMeaningfulAt: 1000,
      head: 2,
      terminal: true,
      running: false,
      prefixHash: null,
      classification: { origin: "external" },
    },
  ];

  const cite = (entry: TranscriptEntry) => ({
    recordId: entry.stableId,
    startByte: 0,
    endByte: Buffer.byteLength(entry.text, "utf8"),
    actor: entry.role,
    occurred: entry.at,
  });
  const points: ExtractedPointDraft[] = [
    {
      kind: "discovery",
      text: "Service status is ok in prod",
      actor: "assistant",
      at: 1000,
      status: "current",
      fact: { subject: "svc", key: "status", context: "prod", value: "ok", validFrom: 1000, validTo: null, proof: "verified" },
      citations: [cite(baseEntries[0]!)],
    },
    {
      kind: "discovery",
      text: "Service status is down in prod",
      actor: "assistant",
      at: 1001,
      status: "current",
      fact: { subject: "svc", key: "status", context: "prod", value: "down", validFrom: 1001, validTo: null, proof: "verified" },
      citations: [cite(baseEntries[1]!)],
    },
    {
      kind: "evidence",
      text: "Build 1 passed",
      actor: "assistant",
      at: 1001,
      status: "current",
      fact: {
        subject: "build:1",
        key: "artifact.state",
        context: "default",
        value: "passed",
        validFrom: 1001,
        validTo: null,
        proof: "verified",
      },
      citations: [cite(baseEntries[1]!)],
      artifactRef: "build:1",
      artifactState: "passed",
    },
    {
      kind: "condition",
      text: "Revisit after deploy passes",
      actor: "owner",
      at: 1000,
      status: "open",
      fact: null,
      citations: [cite(baseEntries[0]!)],
      goalHint: "Revisit after deploy passes",
      conditionHint: {
        intent: "Revisit after deploy passes",
        artifactRef: "deploy:prod",
        artifactState: "passed",
        ambiguous: false,
        ownerVoiced: true,
      },
    },
    {
      kind: "evidence",
      text: "Deploy prod passed",
      actor: "assistant",
      at: 1001,
      status: "current",
      fact: {
        subject: "deploy:prod",
        key: "artifact.state",
        context: "default",
        value: "passed",
        validFrom: 1001,
        validTo: null,
        proof: "verified",
      },
      citations: [cite(baseEntries[1]!)],
      artifactRef: "deploy:prod",
      artifactState: "passed",
    },
  ];
  const draft: ExtractedCapsuleDraft = {
    extractorVersion: "test-structured",
    quality: "verified",
    headline: "Structured lifecycle signals",
    streamTitle: "Structured lifecycle signals",
    streamGoal: "Verify structured detector wiring",
    handoff: {
      goal: { text: "Verify structured detector wiring", citationIndex: 0 },
      state: { text: "Structured facts parsed", citationIndex: 1 },
      verified: [{ text: "Build 1 passed", citationIndex: 2 }],
      limits: [],
      remaining: [{ text: "Revisit after deploy passes", citationIndex: 3 }],
      next: { text: "Revisit after deploy passes", citationIndex: 3 },
    },
    points,
    usage: { inputTokens: 20, outputTokens: 10 },
  };
  const extractor: DistillExtractor = {
    version: "test-structured",
    async extract() {
      return draft;
    },
  };

  let controller: ContinuityController | undefined;
  const scheduled: Array<{ at: number; fn: () => void | Promise<void>; cancelled: boolean }> = [];
  const commitListeners: Array<(records: readonly unknown[]) => void> = [];
  const api = {
    db,
    declare: () => undefined,
    offer: () => undefined,
    action: () => undefined,
    catalog: () => undefined,
    live: () => undefined,
    on: () => undefined,
    subscribers: () => undefined,
    summarize: () => undefined,
    needs: () => undefined,
    recordType: () => undefined,
    actionMeta: () => undefined,
    call: async () => {
      throw new Error("unexpected action call");
    },
    emit: async () => ({ seq: 0 }),
    emitAll: async () => [],
    onCommit: (fn: (records: readonly unknown[]) => void) => {
      commitListeners.push(fn);
      return () => undefined;
    },
    service: (start: (ctx: ServiceContext) => unknown) => {
      const ctx = {
        now: () => 5_000,
        schedule: (at: number, fn: () => void | Promise<void>) => {
          const entry = { at, fn, cancelled: false };
          scheduled.push(entry);
          return () => {
            entry.cancelled = true;
          };
        },
        emit: async () => ({ seq: 0 }),
        emitAll: async () => [],
      } as unknown as ServiceContext;
      start(ctx);
    },
  } as unknown as PluginApi;

  const built = continuityPlugin({
    defaultScope: "scope-events",
    sourcePort: port,
    extractor,
    reconcileIntervalMs: 0,
    defaultConfig: {
      enabled: true,
      global: { ttlMs: null, afterMs: 1, leadMs: 0 },
      minQuietMs: 1,
    },
    onReady: (c) => {
      controller = c;
    },
  });
  built.setup(api);
  expect(controller).toBeDefined();
  expect(commitListeners).toHaveLength(1);

  // A session lifecycle commit coalesces into one scheduled reconcile+tick on the host clock.
  commitListeners[0]!([{ type: "session.turn-ended", data: {} }]);
  const eventSync = scheduled.filter((s) => !s.cancelled && s.at === 5_000);
  expect(eventSync).toHaveLength(1);
  eventSync[0]!.cancelled = true;
  await eventSync[0]!.fn();
  // A second lifecycle record in the same burst must not leave an extra pending callback after completion.
  commitListeners[0]!([{ type: "history.session.paused", data: {} }]);
  const pending = scheduled.filter((s) => !s.cancelled && s.at === 5_000);
  expect(pending).toHaveLength(1);
  pending[0]!.cancelled = true;
  await pending[0]!.fn();

  const capsule = db.sqlite
    .query<{ path: string; quality: string; created_at: number }, []>(
      "SELECT path, quality, created_at FROM continuity_capsules",
    )
    .get();
  expect(capsule).toMatchObject({ path: "observer", quality: "verified", created_at: 5_000 });

  const contradictions = db.sqlite
    .query<{ detector: string; state: string; subject: string }, []>(
      "SELECT detector, state, subject FROM continuity_signal_refs WHERE detector = 'contradiction'",
    )
    .all();
  expect(contradictions).toHaveLength(1);
  expect(contradictions[0]!.state).toBe("visible");
  expect(contradictions[0]!.subject).toBe("svc|status|prod");

  const triggers = db.sqlite
    .query<{ intent: string; state: string; condition_json: string }, []>(
      "SELECT intent, state, condition_json FROM continuity_return_triggers",
    )
    .all();
  expect(triggers).toHaveLength(1);
  expect(triggers[0]!.intent).toBe("Revisit after deploy passes");
  expect(triggers[0]!.state).toBe("fired");
  expect(triggers[0]!.condition_json).toContain("deploy:prod");

  const returnSignals = db.sqlite
    .query<{ detector: string; state: string }, []>(
      "SELECT detector, state FROM continuity_signal_refs WHERE detector = 'return'",
    )
    .all();
  expect(returnSignals).toHaveLength(1);
  expect(returnSignals[0]!.state).toBe("visible");

  const archivedPoints = db.sqlite
    .query<{ body: string; fact_json: string | null }, []>("SELECT body, fact_json FROM continuity_points ORDER BY at_ms, body")
    .all();
  expect(archivedPoints.filter((p) => p.fact_json !== null).length).toBeGreaterThanOrEqual(3);
});
