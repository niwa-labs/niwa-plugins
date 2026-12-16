import { randomUUID } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import type { PluginApi } from "@niwa-labs/niwa/plugin";

import {
  HANDOFF_PROMPT_MARKER,
  cleanTranscriptText,
  classifySource,
  createHostSourcePort,
  createNiwaObserverExtractor,
  defaultScopeResolver,
  extractRecordText,
  normalizeScopeFromCwd,
} from "../src/index.ts";
import type { Board, Capsule, Cite, Job, Source, SourceRow } from "../src/index.ts";
import { closeAllContinuityHosts, createContinuityHost } from "./fixtures/harness.ts";

afterEach(closeAllContinuityHosts);

test("load test: 22k metadata fixture causes zero startup LLM fanout, fast continuity.overview, and groups 100 noisy children while keeping 1 unique failure", async () => {
  const startMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  const host = await createContinuityHost({
    startMs,
    continuity: {
      defaultScope: "load-scope",
      defaultConfig: { enabled: true, maxConcurrent: 16 },
    },
  });

  // Populate 22,000 historical pre-startup metadata entries directly via FakeSourcePort!
  const TOTAL = 22_000;
  for (let i = 0; i < TOTAL; i++) {
    const id = `hist-${String(i).padStart(5, "0")}`;
    // Deliberately create identical timestamps across page boundaries (every 50 share a timestamp).
    const ts = startMs - 3_600_000 - Math.floor(i / 50) * 1000;
    host.port.sessions.set(`claude:${id}:inc-1`, {
      metadata: {
        installation: "claude",
        nativeId: id,
        incarnation: "inc-1",
        harness: "claude-code",
        scopeHint: "load-scope",
        lastMeaningfulAt: ts,
        head: 4,
        running: false,
        classification: { origin: "external" },
      },
      entries: [],
      initialDigest: "hist",
    });
  }

  // Initial bounded reconciliation over 22k sessions (paginating in pages of 500 -> 44 pages).
  const rec = await host.controller.reconcile({ isInitialScan: true });
  expect(rec.scanned).toBe(TOTAL);
  // Zero distillation jobs queued for the 22k pre-startup historical sessions!
  const tickRes = await host.controller.tick();
  expect(tickRes.processedJobs).toBe(0);
  expect(host.port.spies.readRangeCalls).toHaveLength(0);

  // Measure warm `continuity.overview` latency over 22k ingested sources (target < 300ms).
  const tStart = performance.now();
  const board = await host.ownerCall<Board>("continuity.overview", { scope: "load-scope", limit: 5 });
  const elapsedMs = performance.now() - tStart;
  expect(board.v).toBe(1);
  expect(board.health.pending).toBe(0);
  expect(elapsedMs).toBeLessThan(300);

  // Now create 1 parent workflow and 100 noisy identical subagent steps + 1 unique failure!
  const tNow = startMs + 10_000;
  host.setClock(tNow);
  const parentRef = "src-parent-group";

  for (let c = 0; c < 100; c++) {
    const isUniqueFailure = c === 57;
    const text = isUniqueFailure
      ? "ERROR: database migration checksum failed on shard-7 (code E_CHK_57)"
      : "Step heartbeat: lint check passed with 0 warnings.";
    const nativeId = `child-${String(c).padStart(3, "0")}`;
    host.port.putSession(
      {
        installation: "claude",
        nativeId,
        harness: "claude-code",
        scopeHint: "load-scope",
        lastMeaningfulAt: tNow,
        head: 1,
        terminal: true,
        classification: { origin: "managed", parentRef, actorAuditTrusted: true },
      },
      [{ stableId: `c-${c}`, ord: 0, role: "tool", at: tNow, text, complete: true, ...(isUniqueFailure ? { artifactRef: "shard-7-check", artifactState: "failed" as const } : {}) }],
    );
    host.controller.ingestSource(host.port.sessions.get(`claude:${nativeId}:inc-1`)!.metadata);
  }

  // Process all 100 child receipt jobs.
  await host.controller.tick();
  await host.controller.tick();
  await host.controller.tick();
  await host.controller.tick();

  // Verify noisy identical steps were deduplicated AND the 1 unique failure was NOT lost!
  const points = host.controller.db.sqlite
    .query<{ body: string; kind: string }, [string]>("SELECT body, kind FROM continuity_points WHERE scope = ?")
    .all("load-scope");
  const heartbeatCount = points.filter((p) => p.body.includes("lint check passed")).length;
  const failurePoints = points.filter((p) => p.body.includes("E_CHK_57"));
  expect(heartbeatCount).toBe(1); // 99 duplicate noisy heartbeats suppressed!
  expect(failurePoints).toHaveLength(1); // Unique failure preserved with evidence!
});

test("source identity merging (managed+disk alias), truncation incarnation rotation, multi-byte UTF-8 evidence, ACL revocation, and zero plaintext in journal", async () => {
  const host = await createContinuityHost({
    continuity: {
      defaultScope: "s-hist",
      defaultConfig: { enabled: true },
    },
  });
  const t0 = host.clock.now();

  const secretQuote = "Решение 🚀: переводим локальный транспорт Ncode на ACP v2 (日本語テスト).";
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "native-42",
      incarnation: "inc-1",
      managedId: null,
      harness: "claude-code",
      scopeHint: "s-hist",
      lastMeaningfulAt: t0,
      head: 1,
      prefixHash: "a".repeat(64),
      classification: { origin: "external" },
    },
    [{ stableId: "rec-utf8", ord: 0, role: "owner", at: t0, text: secretQuote, complete: true }],
  );

  // First observed from disk without managedId.
  const first = host.controller.ingestSource(host.port.sessions.get("claude:native-42:inc-1")!.metadata);

  // Next observed with managedId `s-42abc` for the EXACT SAME (installation, nativeId, incarnation) -> merges!
  const second = host.controller.ingestSource({
    ...host.port.sessions.get("claude:native-42:inc-1")!.metadata,
    managedId: "s-42abc",
    classification: { origin: "managed", interactiveOwnerLaunch: true, initiator: "owner" },
  });
  expect(second.sourceId).toBe(first.sourceId);

  // Both aliases resolve to the exact same canonical Source.id!
  const byManaged = await host.ownerCall<Source>("continuity.distill.classify", { scope: "s-hist", source: "s-42abc" });
  const byNative = await host.ownerCall<Source>("continuity.distill.classify", { scope: "s-hist", source: "claude:native-42" });
  expect(byManaged.id).toBe(first.sourceId);
  expect(byNative.id).toBe(first.sourceId);

  // Distill and verify UTF-8 byte-range citation via `continuity.evidence.get`.
  const job = await host.ownerCall<Job>("continuity.distill.run", {
    scope: "s-hist",
    key: randomUUID(),
    source: "s-42abc",
    mode: "observer",
  });
  await host.controller.tick();
  const doneJob = await host.ownerCall<Job>("continuity.distill.status", { scope: "s-hist", id: job.id });
  const cap = await host.ownerCall<Capsule>("continuity.capsule.get", { scope: "s-hist", id: doneJob.capsule! });
  expect(cap.points.length).toBeGreaterThan(0);

  const evId = cap.points[0]!.refs[0]!;
  const cite = await host.ownerCall<Cite>("continuity.evidence.get", { scope: "s-hist", id: evId });
  expect(cite.status).toBe("available");
  expect(cite.quote).toBe(secretQuote);
  expect(cite.endByte).toBe(Buffer.byteLength(secretQuote, "utf8"));

  // Check Section 8 invariant: NO journal record contains quote text, prompt, title, or URL!
  const allRecords = await host.records();
  const contRecords = allRecords.filter((r) => r.type.startsWith("continuity."));
  expect(contRecords.length).toBeGreaterThan(0);
  const serializedJournal = JSON.stringify(contRecords);
  expect(serializedJournal).not.toContain("Решение");
  expect(serializedJournal).not.toContain("переводим");
  expect(serializedJournal).not.toContain("日本語テスト");

  // Truncation / prefix-hash change -> rotates to a new incarnation & marks old evidence changed/missing!
  const t1 = t0 + 60_000;
  host.setClock(t1);
  host.port.truncateOrReplace(
    "claude",
    "native-42",
    "inc-2",
    [{ stableId: "rec-new", ord: 0, role: "owner", at: t1, text: "Brand new truncated transcript.", complete: true }],
    { scopeHint: "s-hist", managedId: "s-42abc", lastMeaningfulAt: t1 },
  );
  const rotated = host.controller.ingestSource(host.port.sessions.get("claude:native-42:inc-2")!.metadata);
  expect(rotated.sourceId).not.toBe(first.sourceId);

  const oldCiteAfterTruncate = await host.ownerCall<Cite>("continuity.evidence.get", { scope: "s-hist", id: evId });
  expect(["changed", "missing"]).toContain(oldCiteAfterTruncate.status);
  expect(oldCiteAfterTruncate.quote).toBeNull();

  // Distill new incarnation, then revoke ACL -> immediately returns revoked + quote: null + purges FTS5!
  const job2 = await host.ownerCall<Job>("continuity.distill.run", {
    scope: "s-hist",
    key: randomUUID(),
    source: rotated.sourceId,
    mode: "observer",
  });
  await host.controller.tick();
  const doneJob2 = await host.ownerCall<Job>("continuity.distill.status", { scope: "s-hist", id: job2.id });
  const cap2 = await host.ownerCall<Capsule>("continuity.capsule.get", { scope: "s-hist", id: doneJob2.capsule! });
  const evId2 = cap2.points[0]!.refs[0]!;

  host.port.revoke("claude", "native-42", "inc-2");
  host.controller.revokeSource("s-hist", rotated.sourceId);

  const revokedCite = await host.ownerCall<Cite>("continuity.evidence.get", { scope: "s-hist", id: evId2 });
  expect(revokedCite.status).toBe("revoked");
  expect(revokedCite.quote).toBeNull();

  const ftsHits = host.controller.db.sqlite
    .query<{ point_id: string }, []>("SELECT point_id FROM continuity_points_fts WHERE continuity_points_fts MATCH 'truncated'")
    .all();
  expect(ftsHits).toHaveLength(0);
});

test("defaultScopeResolver normalizes cwd into privacy-safe project slugs and never exposes home paths", () => {
  const resolve = defaultScopeResolver("default");
  const base = {
    installation: "claude",
    nativeId: "n-1",
    harness: "claude-code",
    lastMeaningfulAt: 1000,
    head: 1,
    classification: { origin: "external" as const },
  };

  expect(resolve({ ...base, cwd: "/Users/alice/projects/demo" })).toMatchObject({ allowed: true, scope: "demo" });
  expect(resolve({ ...base, cwd: "/Users/alice/projects/agents/codex/" })).toMatchObject({ allowed: true, scope: "codex" });
  expect(resolve({ ...base, cwd: "/home/dev/work/niwa-labs///" })).toMatchObject({ allowed: true, scope: "niwa-labs" });
  expect(resolve({ ...base, cwd: "" })).toMatchObject({ allowed: true, scope: "default" });
  expect(resolve({ ...base, cwd: "/" })).toMatchObject({ allowed: true, scope: "default" });
  expect(resolve({ ...base, cwd: "/tmp" })).toMatchObject({ allowed: true, scope: "default" });
  expect(resolve({ ...base, cwd: "/private/tmp/scratch-123" })).toMatchObject({ allowed: true, scope: "default" });
  expect(resolve({ ...base, cwd: "/Users/alice" })).toMatchObject({ allowed: true, scope: "default" });
  expect(resolve({ ...base, cwd: "/home/dev" })).toMatchObject({ allowed: true, scope: "default" });
  expect(normalizeScopeFromCwd("C:\\work\\my-app\\", "fallback")).toBe("my-app");
});

test("extractRecordText and createHostSourcePort clean wrappers, read backward tail, fall back to brief, classify isolated/agy/self, and run warmHandoff", async () => {
  // 1. Unit checks on cleanTranscriptText & extractRecordText (ZERO JSON.stringify fallback!).
  expect(
    extractRecordText({
      kind: "user",
      text: "<CONTEXT_SUMMARY>old context</CONTEXT_SUMMARY>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\n<USER_REQUEST>\nПочинить хэндофф Continuity\n</USER_REQUEST>",
    }),
  ).toBe("Починить хэндофф Continuity");

  expect(
    extractRecordText({
      kind: "user",
      text: "<task-notification><task-id>t1</task-id></task-notification><system-reminder>ignore</system-reminder>",
    }),
  ).toBe("");
  expect(extractRecordText({ kind: "user", text: "[Request interrupted by user]" })).toBe("");
  expect(
    cleanTranscriptText(
      "<SYSTEM_MESSAGE>sys</SYSTEM_MESSAGE>\n<command-message>/test</command-message><local-command-stdout>ok</local-command-stdout>\nРеальный текст",
    ),
  ).toBe("Реальный текст");

  const toolCallWithSummary = extractRecordText({
    kind: "tool-call",
    name: "run_command",
    input: { CommandLine: "bun test", toolSummary: "Unit test execution" },
  });
  expect(toolCallWithSummary).toBe("tool: run_command Unit test execution");
  expect(toolCallWithSummary).not.toContain("{");

  const toolCallWithPath = extractRecordText({
    kind: "tool-call",
    name: "read_file",
    target: "/Users/alice/projects/niwa-labs/packages/continuity/src/sources.ts",
  });
  expect(toolCallWithPath).toBe("tool: read_file sources.ts");
  expect(toolCallWithPath).not.toContain("/Users/");

  // Tool results: skip huge file dumps & JSON, keep explicit error / short verification lines!
  expect(extractRecordText({ kind: "tool-result", name: "read_file", ok: true, output: "Showing lines 1-50\n1: export const x = 1;" })).toBe("");
  expect(extractRecordText({ kind: "tool-result", name: "mcp", ok: true, output: '{"status":"ok","items":[1,2,3]}' })).toBe("");
  expect(extractRecordText({ kind: "tool-result", name: "run_command", ok: false, error: "TypeError: boom in test" })).toBe("TypeError: boom in test");
  expect(extractRecordText({ kind: "thinking", text: "internal reasoning" })).toBe("");
  expect(extractRecordText({ kind: "permission", outcome: "allowed" })).toBe("");
  expect(extractRecordText({ kind: "nested", child: { harness: "agy", native: "sub-1" } })).toBe("");
  expect(extractRecordText({ kind: "unknown", variant: "wire-x", raw: { foo: "bar" } })).toBe("");

  // 2. Integration check on createHostSourcePort (listMetadata + backward tail readRange + brief fallback + warmHandoff).
  const readCalls: Array<Record<string, unknown>> = [];
  const resumeCalls: Array<Record<string, unknown>> = [];
  const selfSessions = new Set<string>(["s-self-obs", "ncode-flash native-obs-1"]);

  const fakeApi = {
    actionMeta(name: string) {
      if (name === "session.resume" || name === "session.turn-wait") return { name };
      return undefined;
    },
    async call(ref: { name: string }, input: Record<string, unknown>) {
      if (ref.name === "session.list") {
        return {
          sessions: [
            {
              id: "s-iso-1",
              ref: "ncode-flash iso-1",
              title: "Background analyzer",
              cwd: "/Users/alice/projects/demo",
              context: "isolated",
              state: "idle",
              lastActivityAt: 2000,
            },
            {
              id: "s-self-obs",
              ref: "ncode-flash native-obs-1",
              title: "Observer run",
              cwd: "/Users/alice/projects/demo",
              context: "isolated",
              state: "ended",
              lastActivityAt: 2100,
            },
          ],
          belongings: [],
          total: 2,
        };
      }
      if (ref.name === "history.list") {
        return {
          sessions: [
            {
              session: { harness: "agy", native: "550e8400-e29b-41d4-a716-446655440000" },
              cwd: "/Users/alice/projects/demo",
              updatedAt: 2200,
            },
            {
              session: { harness: "agy", native: "660e8400-e29b-41d4-a716-446655440001" },
              title: "Починить пайплайн сборки",
              cwd: "/Users/alice/projects/demo",
              updatedAt: 2300,
            },
          ],
        };
      }
      if (ref.name === "history.read") {
        readCalls.push(input);
        const sess = input.session as { harness: string; native: string };
        if (sess.native === "tool-streak" && input.mode === "full") {
          return {
            records: [
              { kind: "tool-call", locator: "t1", at: 1000, name: "run_command", input: { toolSummary: "Run build" } },
              { kind: "tool-result", locator: "t2", at: 1001, name: "run_command", ok: true, output: '{"ok":true}' },
            ],
            page: { hasEarlier: true },
          };
        }
        if (sess.native === "tool-streak" && input.mode === "brief") {
          return {
            digest: {
              view: {
                mode: "brief",
                brief: {
                  asked: [{ text: "<USER_REQUEST>Собери релизный билд</USER_REQUEST>", source: { locator: "b-ask-1", digest: "abcdef012345" } }],
                  answered: [{ text: "Релизный билд собран без ошибок.", source: { locator: "b-ans-1", digest: "123456abcdef" } }],
                  changed: [],
                  calls: {},
                  failed: 0,
                  outcome: "answered",
                },
              },
              next: null,
              upto: null,
              omitted: 0,
              restarted: false,
            },
          };
        }
        return {
          records: [
            { kind: "thinking", locator: "r0", at: 1000, text: "hidden thinking" },
            { kind: "user", locator: "r1", at: 1001, text: "<task-notification>noise</task-notification>" },
            { kind: "user", locator: "r2", at: 1002, text: "<USER_REQUEST>Починить tail reading</USER_REQUEST>" },
            { kind: "assistant", locator: "r3", at: 1003, text: "Перевели readRange на backward window limit 150." },
            { kind: "user", locator: "r4", at: 1004, text: `${HANDOFF_PROMPT_MARKER} collect handoff` },
            { kind: "assistant", locator: "r5", at: 1005, text: '{"title":"internal handoff"}' },
          ],
          page: { hasEarlier: false },
        };
      }
      if (ref.name === "session.resume") {
        resumeCalls.push(input);
        return { resumed: true, handle: { session: "s-human-1", operation: "op-1", turn: 2 } };
      }
      if (ref.name === "session.turn-wait") {
        return {
          status: "completed",
          value: '{"title":"Хэндофф готов","delta":"Проверили тёплый кэш"}',
          usage: { input: 200, output: 50, cachedRead: 180 },
        };
      }
      throw new Error(`unexpected call ${ref.name}`);
    },
  } as unknown as PluginApi;

  const port = createHostSourcePort(fakeApi, { selfSessions });
  const listed = await port.listMetadata({});
  const byNative = new Map(listed.items.map((m) => [m.nativeId, m]));

  // Isolated managed session -> kind: "agent"
  expect(classifySource(byNative.get("iso-1")!.classification!)).toMatchObject({ kind: "agent", humanTouched: false });
  // Continuity's own observer session -> kind: "ephemeral", skip: true
  expect(classifySource(byNative.get("native-obs-1")!.classification!)).toMatchObject({ kind: "ephemeral", skip: true });
  // External agy session with missing title -> kind: "subagent"
  expect(classifySource(byNative.get("550e8400-e29b-41d4-a716-446655440000")!.classification!)).toMatchObject({
    kind: "subagent",
    humanTouched: false,
  });
  // External agy session with clean human title -> kind: "human"
  expect(classifySource(byNative.get("660e8400-e29b-41d4-a716-446655440001")!.classification!)).toMatchObject({
    kind: "human",
    humanTouched: true,
  });

  // Backward tail read skips thinking, task-notification, and internal handoff turn while preserving stable ord & UTF-8 bytes!
  const tail = await port.readRange({ installation: "agy", nativeId: "normal-1", after: 0, through: 1 });
  expect(readCalls[0]).toMatchObject({ mode: "full", locators: "all", window: { limit: 150 } });
  expect(tail.entries.map((e) => ({ id: e.stableId, ord: e.ord, role: e.role, text: e.text }))).toEqual([
    { id: "r2", ord: 2, role: "owner", text: "Починить tail reading" },
    { id: "r3", ord: 3, role: "assistant", text: "Перевели readRange на backward window limit 150." },
  ]);
  const bytesR2 = await port.readRecordBytes({ installation: "agy", nativeId: "normal-1", incarnation: "inc-1", recordId: "r2" });
  expect(bytesR2.status).toBe("available");
  expect(Buffer.from(bytesR2.bytes!).toString("utf8")).toBe("Починить tail reading");

  // Tool-only tail triggers `mode: "brief"` fallback and caches exact UTF-8 bytes for brief citations!
  const briefTail = await port.readRange({ installation: "agy", nativeId: "tool-streak", after: 0, through: 1 });
  expect(readCalls.some((c) => c.mode === "brief" && c.sources === true && c.budget === 4000)).toBe(true);
  expect(briefTail.entries.some((e) => e.role === "owner" && e.text === "Собери релизный билд" && e.stableId === "b-ask-1")).toBe(true);
  expect(briefTail.entries.some((e) => e.role === "assistant" && e.text === "Релизный билд собран без ошибок." && e.stableId === "b-ans-1")).toBe(true);
  const bytesBrief = await port.readRecordBytes({ installation: "agy", nativeId: "tool-streak", incarnation: "inc-1", recordId: "b-ask-1" });
  expect(Buffer.from(bytesBrief.bytes!).toString("utf8")).toBe("Собери релизный билд");

  // warmHandoff uses session.resume + session.turn-wait and returns text + cached usage.
  const wh = await port.warmHandoff!({
    installation: "claude",
    nativeId: "h-1",
    incarnation: "inc-1",
    openSession: "s-human-1",
    lo: 0,
    hi: 2,
    operation: "job-1",
    deadline: Date.now() + 30_000,
    prompt: `${HANDOFF_PROMPT_MARKER} summary`,
  });
  expect(resumeCalls).toHaveLength(1);
  expect(wh.text).toContain("Хэндофф готов");
  expect(wh.usage).toMatchObject({ inputTokens: 200, outputTokens: 50, cachedReadTokens: 180 });
});

test("createNiwaObserverExtractor parses strict JSON into grounded citations, registers selfSessions, cleans up session, and falls back gracefully on bad output or timeout", async () => {
  const selfSessions = new Set<string>();
  const startedPayloads: Array<Record<string, unknown>> = [];
  const endedSessions: string[] = [];
  let mode: "valid-fenced" | "malformed" | "bad-cite-idx" | "timeout" = "valid-fenced";

  const mockApi = {
    actionMeta(name: string) {
      if (name === "session.start" || name === "session.turn-wait" || name === "session.end") return { name };
      return undefined;
    },
    async call(ref: { name: string }, input: Record<string, unknown>) {
      if (ref.name === "session.start") {
        startedPayloads.push(input);
        const idx = startedPayloads.length;
        return {
          session: `s-obs-${idx}`,
          ref: `ncode-flash native-obs-${idx}`,
          handle: { session: `s-obs-${idx}`, operation: `op-obs-${idx}`, turn: 1 },
        };
      }
      if (ref.name === "session.turn-wait") {
        if (mode === "timeout") return { status: "timed-out" };
        if (mode === "malformed") return { status: "completed", value: "not valid json at all {" };
        if (mode === "bad-cite-idx") {
          return {
            status: "completed",
            value: JSON.stringify({
              title: "Некорректная цитата",
              delta: "Индекс вне диапазона",
              points: [{ kind: "decision", text: "Факт с несуществующим индексом", actor: "owner", status: "current", evidenceIdx: 999 }],
            }),
          };
        }
        return {
          status: "completed",
          value: [
            "```json",
            JSON.stringify({
              title: "Очистка хэндоффа Continuity",
              goal: "Убрать сырой JSON и XML из заголовков рабочих потоков",
              delta: "Настроили очистку транскриптов и проверку цитат.",
              handoff: {
                goal: "Убрать сырой JSON и XML из заголовков",
                state: "Настроили очистку транскриптов и проверку цитат.",
                verified: ["Тесты очистки прошли"],
                limits: [],
                remaining: ["Проверить деплой на живом хосте"],
                next: "Запустить финальную проверку",
              },
              points: [
                { kind: "intent", text: "Убрать мусорные заголовки в Continuity", actor: "owner", status: "current", evidenceIdx: 0 },
                { kind: "decision", text: "Перевели чтение транскрипта на backward tail", actor: "assistant", status: "current", evidenceIdx: 2 },
              ],
            }),
            "```",
          ].join("\n"),
          usage: { input: 340, output: 110 },
        };
      }
      if (ref.name === "session.end") {
        endedSessions.push(String(input.session));
        return { ended: true };
      }
      throw new Error(`unexpected action ${ref.name}`);
    },
  } as unknown as PluginApi;

  const extractor = createNiwaObserverExtractor(mockApi, {
    harness: "ncode-flash",
    cwd: "/work/demo",
    timeoutMs: 15_000,
    selfSessions,
  });

  const dummySource = {
    id: "src-obs-test",
    scope: "demo",
    installation: "claude",
    nativeId: "chat-1",
    incarnation: "inc-1",
    origin: "external",
    kind: "human",
    protected: 1,
    humanTouched: 1,
    classRev: 1,
    messageRev: 1,
    reasonsJson: "[]",
    harness: "claude-code",
    provider: null,
    parentId: null,
    runId: null,
    agentId: null,
    lastMeaningful: 1000,
    lastRequest: null,
    cacheAnchor: null,
    clockQuality: "unknown",
    generation: 1,
    head: 3,
    covered: 0,
    prefixHash: null,
    accessRev: "v1",
    state: "active",
  } as SourceRow;

  const entries = [
    { stableId: "e-0", ord: 0, role: "owner" as const, at: 1000, text: "Нужно убрать мусорные заголовки в Continuity", complete: true },
    { stableId: "e-1", ord: 1, role: "tool" as const, at: 1001, text: "tool: read_file sources.ts", complete: true },
    { stableId: "e-2", ord: 2, role: "assistant" as const, at: 1002, text: "Перевели чтение транскрипта на backward tail и убрали JSON.", complete: true },
  ];

  // 1. Valid fenced JSON -> grounded points with exact citations, selfSessions populated, session ended!
  const okDraft = await extractor.extract({
    scope: "demo",
    source: dummySource,
    sourceLabel: "Очистка Continuity",
    path: "observer",
    entries,
    previousHandoff: null,
    modelAllowed: true,
  });
  expect(startedPayloads[0]).toMatchObject({
    harness: "ncode-flash",
    mode: "full",
    tools: "niwa-only",
    visible: { actions: [] },
  });
  expect(String(startedPayloads[0]!.prompt)).toContain("[0] owner:");
  expect(String(startedPayloads[0]!.prompt)).toContain("[1] tool: read_file sources.ts");
  expect(selfSessions.has("s-obs-1")).toBe(true);
  expect(selfSessions.has("ncode-flash:native-obs-1")).toBe(true);
  expect(endedSessions).toEqual(["s-obs-1"]);
  expect(okDraft.headline).toBe("Очистка хэндоффа Continuity");
  expect(okDraft.streamTitle).toBe("Очистка хэндоффа Continuity");
  expect(okDraft.handoff.state?.text).toBe("Настроили очистку транскриптов и проверку цитат.");
  expect(okDraft.points).toHaveLength(2);
  expect(okDraft.points[0]!.citations[0]!.recordId).toBe("e-0");
  expect(okDraft.points[1]!.citations[0]!.recordId).toBe("e-2");
  expect(okDraft.usage).toMatchObject({ inputTokens: 340, outputTokens: 110 });

  // 2. Malformed JSON -> graceful fallback to deterministic extractor, session still closed!
  mode = "malformed";
  const malformedDraft = await extractor.extract({
    scope: "demo",
    source: dummySource,
    sourceLabel: "Очистка Continuity",
    path: "observer",
    entries,
    previousHandoff: null,
    modelAllowed: true,
  });
  expect(malformedDraft.extractorVersion).toBe("continuity-det-v1");
  expect(malformedDraft.headline).toBe("Очистка Continuity");
  expect(endedSessions).toEqual(["s-obs-1", "s-obs-2"]);

  // 3. Invalid citation index -> graceful fallback to deterministic extractor!
  mode = "bad-cite-idx";
  const badCiteDraft = await extractor.extract({
    scope: "demo",
    source: dummySource,
    sourceLabel: "Очистка Continuity",
    path: "observer",
    entries,
    previousHandoff: null,
    modelAllowed: true,
  });
  expect(badCiteDraft.extractorVersion).toBe("continuity-det-v1");
  expect(endedSessions).toEqual(["s-obs-1", "s-obs-2", "s-obs-3"]);

  // 4. Turn timeout -> graceful fallback to deterministic extractor + cleanup!
  mode = "timeout";
  const timeoutDraft = await extractor.extract({
    scope: "demo",
    source: dummySource,
    sourceLabel: "Очистка Continuity",
    path: "observer",
    entries,
    previousHandoff: null,
    modelAllowed: true,
  });
  expect(timeoutDraft.extractorVersion).toBe("continuity-det-v1");
  expect(endedSessions).toEqual(["s-obs-1", "s-obs-2", "s-obs-3", "s-obs-4"]);
});
