import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { actionRef, timestamp } from "@niwa-labs/niwa/core";
import { baseStack, createNiwa } from "@niwa-labs/niwa/testing";

import {
  CassClient,
  canonicalPath,
  cassIndex,
  cassPlugin,
  cassStatus,
  createCassAccelerator,
  extractNativeId,
  makeCoversSource,
  matchConnectorRoot,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "niwa-cass-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Minimal ActionRef to invoke `session.search` in end-to-end tests without importing `@niwa-labs/niwa/sessions`.
const sessionSearchRef = actionRef("session.search", {
  description: "Search across sessions",
  input: z.object({
    query: z.string(),
    harness: z.string().optional(),
    cwd: z.string().optional(),
    since: z.number().optional(),
    limit: z.number().optional(),
  }),
  output: z.object({
    matches: z.array(
      z.object({
        session: z.object({ harness: z.string(), native: z.string() }).optional(),
        ref: z.string().optional(),
        kind: z.string(),
        locator: z.string(),
        snippet: z.string(),
        title: z.string().optional(),
        cwd: z.string().optional(),
        at: z.number().optional(),
      }),
    ),
    hasMore: z.literal(true).optional(),
    nextCursor: z.string().optional(),
  }),
});

test("canonical root matching handles symlinks and rejects custom profiles", () => {
  const root = makeTempDir();
  const realClaudeProjects = join(root, "claude-real", "projects");
  mkdirSync(realClaudeProjects, { recursive: true });
  const symlinkedClaudeHome = join(root, "claude-home");
  mkdirSync(symlinkedClaudeHome, { recursive: true });
  symlinkSync(realClaudeProjects, join(symlinkedClaudeHome, "projects"));

  const customClaudeProjects = join(root, "claude-custom", "projects");
  mkdirSync(customClaudeProjects, { recursive: true });

  // Symlinked `~/.claude/projects -> ~/.claude-real/projects` MUST match.
  expect(matchConnectorRoot("claude", symlinkedClaudeHome, realClaudeProjects)).toBe(true);
  expect(matchConnectorRoot("claude", symlinkedClaudeHome, join(symlinkedClaudeHome, "projects"))).toBe(true);
  // Distinct custom profile MUST NOT match cass's default connector.
  expect(matchConnectorRoot("claude", symlinkedClaudeHome, customClaudeProjects)).toBe(false);
  expect(matchConnectorRoot("claude", "(not detected)", realClaudeProjects)).toBe(false);
});

test("extractNativeId and makeCoversSource map all five supported formats accurately", () => {
  const root = makeTempDir();

  // Claude: main session + subagent, including symlinked source path.
  const realClaudeProjects = join(root, "claude-real", "projects");
  const claudeProj = join(realClaudeProjects, "-tmp-app");
  const claudeSubDir = join(claudeProj, "11111111-1111-4111-8111-111111111111", "subagents");
  mkdirSync(claudeSubDir, { recursive: true });
  const claudeMain = join(claudeProj, "11111111-1111-4111-8111-111111111111.jsonl");
  const claudeSub = join(claudeSubDir, "agent-abc123.jsonl");
  writeFileSync(claudeMain, "");
  writeFileSync(claudeSub, "");
  const claudeLinkHome = join(root, "claude-link");
  mkdirSync(claudeLinkHome, { recursive: true });
  symlinkSync(realClaudeProjects, join(claudeLinkHome, "projects"));

  const canonClaudeRoot = canonicalPath(realClaudeProjects);
  const linkedMainPath = join(claudeLinkHome, "projects", "-tmp-app", "11111111-1111-4111-8111-111111111111.jsonl");
  expect(extractNativeId("claude", canonClaudeRoot, linkedMainPath)).toBe("11111111-1111-4111-8111-111111111111");
  expect(extractNativeId("claude", canonClaudeRoot, claudeSub)).toBe("subagent-abc123");
  expect(extractNativeId("claude", canonClaudeRoot, join(root, "other.jsonl"))).toBeUndefined();

  // Codex: both plain .jsonl and compressed .jsonl.zst rollouts map cleanly to their UUID.
  const codexRoot = join(root, "codex-sessions");
  const codexDay = join(codexRoot, "2026", "12", "13");
  mkdirSync(codexDay, { recursive: true });
  const codexPlain = join(codexDay, "rollout-2026-12-13T10-00-00-22222222-2222-4222-8222-222222222222.jsonl");
  const codexZst = join(codexDay, "rollout-2026-12-13T10-00-00-33333333-3333-4333-8333-333333333333.jsonl.zst");
  writeFileSync(codexPlain, "");
  writeFileSync(codexZst, "");
  const canonCodexRoot = canonicalPath(codexRoot);
  expect(extractNativeId("codex", canonCodexRoot, codexPlain)).toBe("22222222-2222-4222-8222-222222222222");
  expect(extractNativeId("codex", canonCodexRoot, codexZst)).toBe("33333333-3333-4333-8333-333333333333");

  const codexCovers = makeCoversSource("codex", canonCodexRoot, 100_000, 2_000);
  expect(codexCovers(codexPlain, 90_000)).toBe(true);
  expect(codexCovers(codexZst, 90_000)).toBe(true);
  expect(codexCovers(codexPlain, 99_500)).toBe(false); // within freshness skew / newer than index

  // Pi: standard session covered; pass1, run-history, and run-N/session.jsonl excluded.
  const piRoot = join(root, "pi-sessions");
  const piProj = join(piRoot, "--tmp-app--");
  const piRun = join(piProj, "run-1");
  mkdirSync(piRun, { recursive: true });
  const piMain = join(piProj, "2026-12-13T10-00-00-000Z_pi-id-42.jsonl");
  const piPass1 = join(piProj, "2026-12-13T10-00-00-000Z_pi-id-42.jsonl.pass1.jsonl");
  const piRunFile = join(piRun, "session.jsonl");
  writeFileSync(piMain, "");
  writeFileSync(piPass1, "");
  writeFileSync(piRunFile, "");
  const canonPiRoot = canonicalPath(piRoot);
  expect(extractNativeId("pi", canonPiRoot, piMain)).toBe("pi-id-42");
  expect(extractNativeId("pi", canonPiRoot, piPass1)).toBeUndefined();
  expect(extractNativeId("pi", canonPiRoot, piRunFile)).toBeUndefined();

  // Grok: <encoded-cwd>/<native>/updates.jsonl.
  const grokRoot = join(root, "grok-sessions");
  const grokDir = join(grokRoot, "%2Ftmp%2Fapp", "grok-native-9");
  mkdirSync(grokDir, { recursive: true });
  const grokUpdates = join(grokDir, "updates.jsonl");
  writeFileSync(grokUpdates, "");
  const canonGrokRoot = canonicalPath(grokRoot);
  expect(extractNativeId("grok", canonGrokRoot, grokUpdates)).toBe("grok-native-9");
  expect(makeCoversSource("grok", canonGrokRoot, 100_000, 2_000)(grokUpdates, 80_000)).toBe(true);

  // OpenCode: virtual <opencode.db>/<sessionId>.
  const ocDir = join(root, "opencode");
  mkdirSync(ocDir, { recursive: true });
  const ocDb = join(ocDir, "opencode.db");
  writeFileSync(ocDb, "");
  const canonOcRoot = canonicalPath(ocDb);
  expect(extractNativeId("opencode", canonOcRoot, `${ocDb}/ses_abc123`)).toBe("ses_abc123");
  expect(makeCoversSource("opencode", canonOcRoot, 100_000, 2_000)(`${ocDb}/ses_abc123`, 80_000)).toBe(true);
});

test("missing binary or uninitialized dataDir fails closed with empty coverage", async () => {
  const missingClient = new CassClient({ binary: "/nonexistent/cass-binary-does-not-exist" });
  const missingStatus = await missingClient.getStatus();
  expect(missingStatus.available).toBe(false);
  expect(missingStatus.ready).toBe(false);

  const missingAccel = createCassAccelerator(missingClient);
  const missingCov = await missingAccel.coverage([
    { key: "claude:/tmp/x", format: "claude", root: "/tmp/x", canonicalHarness: "claude", harnesses: ["claude"] },
  ]);
  expect(missingCov.groups.size).toBe(0);

  if (Bun.which("cass") !== null) {
    const emptyDataDir = makeTempDir("niwa-cass-empty-");
    const uninitClient = new CassClient({ dataDir: emptyDataDir });
    const uninitStatus = await uninitClient.getStatus();
    expect(uninitStatus.available).toBe(true);
    expect(uninitStatus.ready).toBe(false);
    const uninitCov = await createCassAccelerator(uninitClient).coverage([
      { key: "claude:/tmp/x", format: "claude", root: "/tmp/x", canonicalHarness: "claude", harnesses: ["claude"] },
    ]);
    expect(uninitCov.groups.size).toBe(0);
  }
});

// Building a fresh index with the real cass binary can exceed Bun’s default five seconds.
test("end-to-end real cass merges accelerated hits with native FTS5 for unsupported, subagent-run, and fresh sessions", async () => {
  if (Bun.which("cass") === null) return;

  const sandbox = makeTempDir("niwa-cass-e2e-");
  const fakeHome = join(sandbox, "home");
  const cassDataDir = join(sandbox, "cass-data");
  const niwaHome = join(sandbox, "niwa-home");
  const projectCwd = "/tmp/cass-e2e-workspace";

  // Claude with symlinked `~/.claude/projects` -> `<sandbox>/claude-real/projects`.
  const realClaudeProjects = join(sandbox, "claude-real", "projects");
  const claudeProj = join(realClaudeProjects, "-tmp-cass-e2e-workspace");
  const claudeMainId = "11111111-1111-4111-8111-111111111111";
  const claudeFreshId = "44444444-4444-4444-8444-444444444444";
  const claudeSubDir = join(claudeProj, claudeMainId, "subagents");
  mkdirSync(claudeSubDir, { recursive: true });
  mkdirSync(join(fakeHome, ".claude"), { recursive: true });
  symlinkSync(realClaudeProjects, join(fakeHome, ".claude", "projects"));

  const claudeMainPath = join(claudeProj, `${claudeMainId}.jsonl`);
  const claudeSubPath = join(claudeSubDir, "agent-sub42.jsonl");
  const claudeFreshPath = join(claudeProj, `${claudeFreshId}.jsonl`);

  writeFileSync(
    claudeMainPath,
    [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: claudeMainId,
        cwd: projectCwd,
        timestamp: "2026-12-13T08:00:00.000Z",
        message: { role: "user", content: "Investigate unified_token_xyz primary_marker in claude main" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        sessionId: claudeMainId,
        cwd: projectCwd,
        timestamp: "2026-12-13T08:00:05.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Only primary_marker without the other word" }] },
      }),
    ].join("\n") + "\n",
  );
  writeFileSync(
    claudeSubPath,
    JSON.stringify({
      type: "user",
      uuid: "su1",
      sessionId: claudeMainId,
      cwd: projectCwd,
      timestamp: "2026-12-13T08:01:00.000Z",
      message: { role: "user", content: "Subagent verified unified_token_xyz primary_marker" },
    }) + "\n",
  );

  // Codex: both plain .jsonl and zstd-compressed .jsonl.zst rollouts (both cass-covered!).
  const codexRoot = join(fakeHome, ".codex", "sessions");
  const codexDay = join(codexRoot, "2026", "12", "13");
  mkdirSync(codexDay, { recursive: true });
  const codexPlainId = "22222222-2222-4222-8222-222222222222";
  const codexZstId = "33333333-3333-4333-8333-333333333333";
  const codexPlainPath = join(codexDay, `rollout-2026-12-13T08-00-00-${codexPlainId}.jsonl`);
  const codexZstPath = join(codexDay, `rollout-2026-12-13T08-00-00-${codexZstId}.jsonl.zst`);

  writeFileSync(
    codexPlainPath,
    [
      JSON.stringify({
        timestamp: "2026-12-13T08:02:00.000Z",
        type: "session_meta",
        payload: { id: codexPlainId, timestamp: "2026-12-13T08:02:00.000Z", cwd: projectCwd },
      }),
      JSON.stringify({
        timestamp: "2026-12-13T08:02:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Codex rollout found unified_token_xyz primary_marker" }],
        },
      }),
    ].join("\n") + "\n",
  );
  const codexZstJsonl =
    [
      JSON.stringify({
        timestamp: "2026-12-13T08:03:00.000Z",
        type: "session_meta",
        payload: { id: codexZstId, timestamp: "2026-12-13T08:03:00.000Z", cwd: projectCwd },
      }),
      JSON.stringify({
        timestamp: "2026-12-13T08:03:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Compressed codex zst contains unified_token_xyz primary_marker" }],
        },
      }),
    ].join("\n") + "\n";
  writeFileSync(codexZstPath, Bun.zstdCompressSync(Buffer.from(codexZstJsonl)));

  // Pi: one standard session (cass-covered) + one run-1/session.jsonl subagent run (native FTS5!).
  const piRoot = join(fakeHome, ".pi", "agent", "sessions");
  const piProj = join(piRoot, "--tmp-cass-e2e-workspace--");
  const piRunDir = join(piProj, "run-1");
  mkdirSync(piRunDir, { recursive: true });
  const piMainPath = join(piProj, "2026-12-13T08-04-00-000Z_pi-main-1.jsonl");
  const piRunPath = join(piRunDir, "session.jsonl");
  writeFileSync(
    piMainPath,
    [
      JSON.stringify({ type: "session", version: 3, id: "pi-main-1", timestamp: "2026-12-13T08:04:00.000Z", cwd: projectCwd }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-12-13T08:04:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "Pi session found unified_token_xyz primary_marker" }] },
      }),
    ].join("\n") + "\n",
  );
  writeFileSync(piRunPath, '{"type":"session"}\n');

  // Backdate pre-index files by 60 seconds so they cleanly predate cass's last_indexed_at.
  const oldTime = new Date(Date.now() - 60_000);
  utimesSync(claudeMainPath, oldTime, oldTime);
  utimesSync(claudeSubPath, oldTime, oldTime);
  utimesSync(codexPlainPath, oldTime, oldTime);
  utimesSync(codexZstPath, oldTime, oldTime);
  utimesSync(piMainPath, oldTime, oldTime);
  utimesSync(piRunPath, oldTime, oldTime);

  // Build minimal reading bindings matching Niwa's real storageGroup() layouts.
  type SessionFixture = {
    native: string;
    sourcePath: string;
    mtimeMs: number;
    size: number;
    title: string;
    text: string;
    updatedAt: number;
  };

  function makeReadingBinding(opts: {
    id: string;
    format: string;
    root: string;
    sessions: SessionFixture[];
  }) {
    let readCalls = 0;
    const binding = {
      instance: {
        id: opts.id,
        kind: opts.format,
        machine: "local",
        home: opts.root,
        sides: { reading: { list: true, read: true, watch: false } },
      },
      reading: {
        storageGroup: () => ({ root: canonicalPath(opts.root), format: opts.format }),
        probe: async () =>
          opts.sessions.map((s) => ({
            native: s.native,
            sourcePath: s.sourcePath,
            mtimeMs: s.mtimeMs,
            size: s.size,
            info: {
              id: { harness: opts.id, native: s.native },
              title: s.title,
              cwd: projectCwd,
              startedAt: timestamp(s.updatedAt),
              updatedAt: timestamp(s.updatedAt),
            },
          })),
        async *list() {
          for (const s of opts.sessions) {
            yield {
              id: { harness: opts.id, native: s.native },
              title: s.title,
              cwd: projectCwd,
              startedAt: timestamp(s.updatedAt),
              updatedAt: timestamp(s.updatedAt),
            };
          }
        },
        async *read(id: { native: string }) {
          readCalls += 1;
          const found = opts.sessions.find((s) => s.native === id.native);
          if (found !== undefined) {
            yield {
              kind: "user",
              text: found.text,
              locator: `L:${found.native}:0`,
              incomplete: false,
              at: found.updatedAt,
            };
          }
        },
        raw: async () => undefined,
        rawSchema: { parse: (v: unknown) => v },
        coverage: async () => ({ status: "not-scanned" }),
      },
    };
    return {
      binding,
      get readCalls() {
        return readCalls;
      },
    };
  }

  const oldTs = oldTime.getTime();
  const claudeFixtures: SessionFixture[] = [
    {
      native: claudeMainId,
      sourcePath: claudeMainPath,
      mtimeMs: oldTs,
      size: 200,
      title: "Claude Main",
      text: "Investigate unified_token_xyz primary_marker in claude main",
      updatedAt: oldTs,
    },
    {
      native: "subagent-sub42",
      sourcePath: claudeSubPath,
      mtimeMs: oldTs,
      size: 160,
      title: "Claude Subagent",
      text: "Subagent verified unified_token_xyz primary_marker",
      updatedAt: oldTs + 1000,
    },
  ];
  const claude = makeReadingBinding({
    id: "claude-main",
    format: "claude",
    root: realClaudeProjects,
    sessions: claudeFixtures,
  });

  const codex = makeReadingBinding({
    id: "codex-main",
    format: "codex",
    root: codexRoot,
    sessions: [
      {
        native: codexPlainId,
        sourcePath: codexPlainPath,
        mtimeMs: oldTs,
        size: 180,
        title: "Codex Plain",
        text: "Codex rollout found unified_token_xyz primary_marker",
        updatedAt: oldTs + 2000,
      },
      {
        native: codexZstId,
        sourcePath: codexZstPath,
        mtimeMs: oldTs,
        size: 90,
        title: "Codex Compressed",
        text: "Compressed codex zst contains unified_token_xyz primary_marker",
        updatedAt: oldTs + 3000,
      },
    ],
  });

  const pi = makeReadingBinding({
    id: "pi-main",
    format: "pi",
    root: piRoot,
    sessions: [
      {
        native: "pi-main-1",
        sourcePath: piMainPath,
        mtimeMs: oldTs,
        size: 160,
        title: "Pi Main",
        text: "Pi session found unified_token_xyz primary_marker",
        updatedAt: oldTs + 3500,
      },
      {
        native: "pi-run-1",
        sourcePath: piRunPath,
        mtimeMs: oldTs,
        size: 80,
        title: "Pi Subagent Run",
        text: "Pi subagent run found unified_token_xyz primary_marker",
        updatedAt: oldTs + 3600,
      },
    ],
  });

  // Unsupported minimax/ncode harness: MUST always be served via Niwa native FTS5.
  const ncodeRoot = join(sandbox, "ncode-home");
  mkdirSync(ncodeRoot, { recursive: true });
  const ncode = makeReadingBinding({
    id: "ncode-flash",
    format: "minimax",
    root: ncodeRoot,
    sessions: [
      {
        native: "ncode-s1",
        sourcePath: join(ncodeRoot, "ncode-s1.db"),
        mtimeMs: oldTs,
        size: 150,
        title: "Ncode Session",
        text: "Ncode session captured unified_token_xyz primary_marker",
        updatedAt: oldTs + 4000,
      },
    ],
  });

  const stack = baseStack({
    harnesses: [claude.binding as never, codex.binding as never, pi.binding as never, ncode.binding as never],
  });

  const host = createNiwa({ home: niwaHome });
  host.use(
    ...stack.plugins,
    cassPlugin({
      dataDir: cassDataDir,
      env: { HOME: fakeHome, CASS_RAW_MIRROR: "0" },
    }),
  );

  await host.serve();
  try {
    // 1. Index the pre-existing Claude & Codex sessions via `cass.index`.
    const indexed = await host.call(cassIndex, { full: true });
    expect(indexed.error).toBeUndefined();
    expect(indexed.success).toBe(true);

    const status = await host.call(cassStatus, { refresh: true });
    expect(status.available).toBe(true);
    expect(status.ready).toBe(true);
    expect(status.lastIndexedAt).toBeDefined();

    // 2. Write a brand-new Claude session AFTER cass indexed (mtime > lastIndexedAt).
    const freshTs = Date.now() + 10_000;
    writeFileSync(claudeFreshPath, '{"type":"user","message":{"role":"user","content":"fresh"}}\n');
    claudeFixtures.push({
      native: claudeFreshId,
      sourcePath: claudeFreshPath,
      mtimeMs: freshTs,
      size: 120,
      title: "Claude Fresh Post-Index",
      text: "Brand new post-index session with unified_token_xyz primary_marker",
      updatedAt: freshTs,
    });

    // 3. Cross-session search MUST uniformly return ALL 8 matching sessions across every path!
    const result = await host.call(sessionSearchRef, {
      query: "unified_token_xyz primary_marker",
      limit: 20,
    });
    const foundKeys = result.matches
      .map((m) => `${m.session?.harness}:${m.session?.native}`)
      .sort();
    expect(foundKeys).toEqual([
      `claude-main:${claudeMainId}`,
      `claude-main:${claudeFreshId}`,
      "claude-main:subagent-sub42",
      `codex-main:${codexPlainId}`,
      `codex-main:${codexZstId}`,
      "ncode-flash:ncode-s1",
      "pi-main:pi-main-1",
      "pi-main:pi-run-1",
    ]);

    // 4. Verify cass actually accelerated the covered sessions:
    // - Claude: only 1 native read (post-index fresh file), NOT the 2 pre-index cass-covered files.
    // - Codex: 0 native reads (BOTH plain .jsonl and compressed .jsonl.zst served by cass!).
    // - Pi: only 1 native read (run-1/session.jsonl), NOT pi-main-1 served by cass!
    // - Ncode: 1 native read (unsupported format always handled by native FTS5).
    expect(claude.readCalls).toBe(1);
    expect(codex.readCalls).toBe(0);
    expect(pi.readCalls).toBe(1);
    expect(ncode.readCalls).toBe(1);

    // 5. Verify multi-word post-filter eliminated the OR-only assistant message ("Only primary_marker...").
    expect(result.matches.every((m) => !m.snippet.includes("Only primary_marker"))).toBe(true);
  } finally {
    await host.close();
  }
}, 20_000);
