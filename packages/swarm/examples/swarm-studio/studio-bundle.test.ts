import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  EnvelopeLimitError,
  assertEnvelopeBudget,
  call,
  evictMissionMemoryState,
  missionHash,
  missionOpenBoardPath,
  parseStudioRoute,
  readAppState,
  stateKey,
  writeAppState,
} from "./bridge.ts";
import { mascot, toolMood, memberMood } from "./mascot.ts";
import { activityReader, snapshotActivity, streamSlots, watchActivity } from "./live-activity.ts";
import type { BridgeSessionStreamEvent } from "./bridge.ts";
import type { MemberView } from "./contracts.ts";
import { isValidGitRoot, toRootPin } from "./projects.ts";
import {
  MAX_ENVELOPE_BYTES,
  bubbleText,
  isSafeImageMime,
  parseCitations,
  parseMentions,
  safeCaption,
  safeUrl,
  sanitizeMarkdown,
} from "./text.ts";
import { groupMissions, snapshotFingerprint } from "./state-utils.ts";
import type { MissionRow } from "./contracts.ts";

const STUDIO_DIR = import.meta.dir;
const SHARED_EXTERNALS = [
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "react/compiler-runtime",
  "@niwa-labs/niwa/ui-kit",
] as const;

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (/\.(?:ts|tsx)$/.test(name) && !name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

test("swarm-studio manifest follows pure React Niwa App conventions with zero bundled workflows", () => {
  expect(existsSync(join(STUDIO_DIR, "app.json"))).toBe(true);
  expect(existsSync(join(STUDIO_DIR, "workflows"))).toBe(false);

  const manifest = JSON.parse(readFileSync(join(STUDIO_DIR, "app.json"), "utf8")) as Record<string, unknown>;
  expect(manifest).toMatchObject({
    entry: "index.tsx",
    pinned: true,
  });
  expect(typeof manifest.title).toBe("string");
  expect(manifest.workflows).toBeUndefined();
});

test("Bun.build produces a single JS output with embedded .swarm-studio CSS and only shared Cockpit externals", async () => {
  const built = await Bun.build({
    throw: false,
    entrypoints: [join(STUDIO_DIR, "index.tsx")],
    target: "browser",
    format: "esm",
    external: [...SHARED_EXTERNALS],
    jsx: { runtime: "automatic", importSource: "react", development: false },
  });

  expect(built.success, built.logs.map((l) => l.message).join("\n")).toBe(true);
  expect(built.logs.filter((l) => l.level === "error")).toEqual([]);
  // Critical Niwa App bundler invariant: single JS output (no separate .css artifact discarded by gateway).
  expect(built.outputs.length).toBe(1);

  const code = await built.outputs[0]!.text();
  expect(code).toContain(".swarm-studio");
  expect(code).toContain(".ss-stage-track");
  expect(code).toContain("@keyframes ss-scan");
  expect(code).toContain("@keyframes ss-blink");
  expect(code).toContain("prefers-reduced-motion: reduce");
  expect(code).toContain("#081426");
  expect(code).toContain("#10223D");
  expect(code).toContain("Ожидание операции ↗");
  expect(code).toContain("/pools");

  // Verify ONLY Cockpit shared modules are imported externally.
  const allowed = new Set<string>(SHARED_EXTERNALS);
  const imports = new Bun.Transpiler({ loader: "js" }).scanImports(code).map((i) => i.path);
  for (const spec of imports) {
    expect(allowed.has(spec), `Unexpected external import "${spec}"`).toBe(true);
  }
});

test("swarm-studio sources obey platform, pool-isolation, and privacy constraints", () => {
  const files = listSourceFiles(STUDIO_DIR);
  expect(files.length).toBeGreaterThanOrEqual(10);

  const forbidden: readonly RegExp[] = [
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
    /\bindexedDB\b/,
    /\bdocument\.cookie\b/,
    /\bBun\.serve\b/,
    /\bcreateServer\b/,
    /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)/,
    /from\s+["'](?:node|bun):/,
    // Studio must NEVER fetch or subscribe to host pool/retry data feeds.
    /\bsession\.pool\.(?:list|operations|probe|release|resolve)\b/,
    /\bSessionPoolChanged\b/,
    /\bSessionRetryChanged\b/,
    /\bSessionProviderObserved\b/,
  ];

  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const pattern of forbidden) {
      expect({ file, match: pattern.exec(text)?.[0] }).toEqual({ file, match: undefined });
    }
  }
});

test("every swarm.* action invoked by Swarm Studio exists verbatim in @niwa-labs/swarm actions.ts", () => {
  const actionsPath = join(STUDIO_DIR, "../../src/actions.ts");
  if (!existsSync(actionsPath)) return;
  const actionsSource = readFileSync(actionsPath, "utf8");
  const registered = new Set<string>();
  const regRe = /actionRef\("([a-z0-9._-]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = regRe.exec(actionsSource)) !== null) {
    if (m[1]) registered.add(m[1]);
  }

  const callRe = /\bcall(?:<[^>]+>)?\(\s*"(swarm\.[a-z0-9._-]+)"/g;
  for (const file of listSourceFiles(STUDIO_DIR)) {
    const text = readFileSync(file, "utf8");
    let cm: RegExpExecArray | null;
    while ((cm = callRe.exec(text)) !== null) {
      const action = cm[1]!;
      expect(registered.has(action), `Action "${action}" in ${file} not found in src/actions.ts`).toBe(true);
    }
  }
});

test("bridge enforces UTF-8 <= 65536 byte envelope limit and rejects direct session.pool.* calls", async () => {
  expect(assertEnvelopeBudget("swarm.post", { mission: "m1", body: "Привет" })).toBeLessThan(100);
  // 20,000 Cyrillic chars = 40,000 bytes (fits); 35,000 Cyrillic chars = 70,000 bytes (must reject!).
  expect(assertEnvelopeBudget("swarm.post", { mission: "m1", body: "Ж".repeat(20_000) })).toBeLessThan(
    MAX_ENVELOPE_BYTES,
  );
  expect(() =>
    assertEnvelopeBudget("swarm.post", { mission: "m1", body: "Ж".repeat(35_000) }),
  ).toThrow(EnvelopeLimitError);
  await expect(call("session.pool.list", {})).rejects.toThrow(/пулов подписок/i);
});

test("safe text, markdown, URL, image MIME, and mention/citation parsers neutralize untrusted input", () => {
  expect(safeUrl("javascript:alert(1)")).toBeNull();
  expect(safeUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
  expect(safeUrl("file:///etc/passwd")).toBeNull();
  expect(safeUrl("https://example.test/docs")).toBe("https://example.test/docs");
  expect(safeUrl("#/m/m1/overview")).toBe("#/m/m1/overview");

  expect(isSafeImageMime("image/png")).toBe(true);
  expect(isSafeImageMime("image/jpeg")).toBe(true);
  expect(isSafeImageMime("image/webp")).toBe(true);
  expect(isSafeImageMime("image/svg+xml")).toBe(false);

  const md = sanitizeMarkdown(
    'Hi <script>alert(1)</script> [click](javascript:evil()) ![x](https://evil.test/track.png) [ok](https://example.test)',
  );
  expect(md).not.toContain("<script>");
  expect(md).not.toContain("javascript:");
  expect(md).not.toContain("https://evil.test/track.png");
  expect(md).toContain("[ok](https://example.test/)");

  expect(safeCaption('<img src=x onerror=alert(1)>Caption')).toBe("Caption");

  const mentions = parseMentions(
    "Ask @coordinator and @#proof, ignore `@ghost`, ```\n@code\n```\n> @quoted\nuser@example.test, \\@escaped",
  );
  expect(mentions.map((x) => x.raw)).toEqual(["@coordinator", "@#proof"]);

  const citations = parseCitations("See #41 and #42, ignore `#99` and https://example.test/#77");
  expect(citations).toEqual([41, 42]);
});

test("snapshotFingerprint ignores volatile asOf drift and detects real content changes", () => {
  const s1 = { mission: "m1", rev: 5, asOf: 1000, boardSeq: 12 };
  const s2 = { mission: "m1", rev: 5, asOf: 9999, boardSeq: 12 };
  const s3 = { mission: "m1", rev: 6, asOf: 9999, boardSeq: 13 };
  expect(snapshotFingerprint(s1, "v1:m1")).toBe(snapshotFingerprint(s2, "v1:m1"));
  expect(snapshotFingerprint(s1, "v1:m1")).not.toBe(snapshotFingerprint(s3, "v1:m1"));
  expect(snapshotFingerprint(s1, "v1:m1")).not.toBe(snapshotFingerprint(s1, "v1:m2"));
});

test("router, mission-keyed state eviction, root pins, and multi-swarm rail grouping", async () => {
  expect(missionOpenBoardPath("m/1")).toBe("/apps/swarm-studio#/m/m%2F1/overview");
  expect(parseStudioRoute(missionHash("m_a", "overview"))).toMatchObject({
    missionId: "m_a",
    tab: "overview",
    subId: null,
  });
  expect(parseStudioRoute(missionHash("m_a", "overview", "t-1"))).toMatchObject({
    missionId: "m_a",
    tab: "overview",
    subId: "t-1",
  });
  expect(parseStudioRoute(missionHash("m_a", "board", "proof", 42))).toMatchObject({
    missionId: "m_a",
    tab: "board",
    subId: "proof",
    seq: 42,
  });
  expect(parseStudioRoute(missionHash("m_a", "workers", "writer-1"))).toMatchObject({
    missionId: "m_a",
    tab: "workers",
    subId: "writer-1",
  });

  // Viewer + mission state isolation & revocation eviction
  const keyA = stateKey("owner-1", "chatDraft", "m_a");
  const keyB = stateKey("owner-1", "chatDraft", "m_b");
  await writeAppState(keyA, "Draft A");
  await writeAppState(keyB, "Draft B");
  expect(await readAppState<string>(keyA)).toBe("Draft A");
  expect(await readAppState<string>(keyB)).toBe("Draft B");
  evictMissionMemoryState("owner-1", "m_a");
  expect(await readAppState<string>(keyA)).toBeUndefined();
  expect(await readAppState<string>(keyB)).toBe("Draft B");

  // Local (remote: null) and remote Git roots + strict RootPin shape
  const localRoot = {
    id: "root-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    rev: 2,
    name: "local-repo",
    remote: null,
    base: "main",
    source: "action" as const,
  };
  expect(isValidGitRoot(localRoot)).toBe(true);
  expect(toRootPin(localRoot)).toEqual({ id: localRoot.id, rev: 2 });

  // Multi-swarm rail keeps 2 active swarms on the same project distinct and groups paused/recent properly.
  const mkRow = (mission: string, state: MissionRow["state"], updated: number): MissionRow => ({
    mission,
    title: mission,
    project: { id: "root-1", label: "project-alpha" },
    state,
    activeWorkers: state === "running" ? 2 : 0,
    progress: { fraction: 0.5, planRev: 1, unit: "rounds" },
    attention: false,
    attentionCount: 0,
    updated,
    created: updated - 100,
    rev: 1,
    open_board: missionOpenBoardPath(mission),
  });
  const grouped = groupMissions([
    mkRow("m1", "running", 100),
    mkRow("m2", "running", 200),
    mkRow("m3", "paused", 150),
    mkRow("m4", "completed", 50),
  ]);
  expect(grouped.active.map((r) => r.mission)).toEqual(["m2", "m1"]);
  expect(grouped.paused.map((r) => r.mission)).toEqual(["m3"]);
  expect(grouped.recent.map((r) => r.mission)).toEqual(["m4"]);
});

test("mascot identities are stable, mission- and role-specific with distinct visible preview traits", () => {
  const first = mascot("m1", "worker-1", "worker");
  expect(mascot("m1", "worker-1", "worker")).toEqual(first);
  expect(mascot("m2", "worker-1", "worker").seed).not.toBe(first.seed);
  expect(mascot("m1", "worker-1", "verifier").seed).not.toBe(first.seed);
  const six = Array.from({ length: 6 }, (_, i) => mascot("m1", "worker-" + i, "worker"));
  expect(new Set(six.map(x => x.seed)).size).toBe(6);
  expect(new Set(six.map(x => [x.body,x.color,x.eyes,x.tuft,x.smile].join())).size).toBe(6);
  const cast = ["coordinator", "writer-1", "writer-2", "verifier-1", "proof-helper"].map(name =>
    mascot("m_alpha_core", name, name === "coordinator" ? name : name === "verifier-1" ? "verifier" : "worker"));
  expect(new Set(cast.map(x => x.body)).size).toBe(5);
  expect(new Set(cast.map(x => x.color)).size).toBe(5);
});

test("tool actions match complete tokens including namespaces and camel case", () => {
  const cases = {
    read: "read_file grep glob search find list web fetch inspect ReadFile",
    edit: "write edit_file apply_patch swarm.edit create delete",
    run: "run_command bash shell exec_command swarm.build cargo bun test lean check",
    board: "swarm.post post message send decision capture",
    thinking: "thread clean unknown",
  };
  for (const [mood, names] of Object.entries(cases)) {
    for (const name of names.split(" ")) expect(mood).toBe(toolMood(name));
  }
});

const frame = (channel: string, data: unknown): BridgeSessionStreamEvent => ({ kind: "frame", channel, data });
const record = (type: string, data: unknown) =>
  ({ kind: "record", record: { type, data } }) as BridgeSessionStreamEvent;
const worker = (id: string, state: MemberView["state"] = "working") =>
  ({ id, state, session: "s-" + id, wait: null, activeTool: { tool: "read_file" }, recentTools: ["list"] });

test("speech excludes machine payloads including split fences, tags and raw JSON", () => {
  expect(bubbleText("Ready <meta>internal</meta> for review")).toBe("Ready for review");
  expect(bubbleText("Checking ```ts\nsecret()\n``` now")).toBe("Checking now");
  expect(bubbleText('Found it {"args":"raw"}')).toBe("Found it");
  for (const payload of ['{"args":"raw"}', '[1,2]', '<tool>secret', '```ts\nsecret', { text: "hidden" }]) {
    expect(bubbleText(payload)).toBe("");
  }
  expect(bubbleText("ok\u202e ready")).toBe("ok ready");
  const read = activityReader(snapshotActivity(worker("one")));
  expect(read(frame("assistant", { text: "Checking <" })).speech).toBe("Checking");
  expect(read(frame("delta", "tool>secret")).speech).toBe("Checking");
  expect(read(frame("delta", "</tool> now")).speech).toBe("Checking now");
});

test("inter-tool speech survives tool calls and restarts after results without echoing arguments", () => {
  const read = activityReader(snapshotActivity(worker("one")));
  expect(read(frame("session:s", { text: "Found " })).speaking).toBe(true);
  expect(read(frame("delta", { delta: "it!" })).speech).toBe("Found it!");
  expect(read(frame("assistant", { kind: "tool-call", name: "edit_file", input: "private" })))
    .toMatchObject({ speech: "Found it!", tool: "edit_file", speaking: false });
  expect(read(record("session.tool-result", { text: "hidden" })))
    .toMatchObject({ speech: "Found it!", tool: "", recent: ["list", "edit_file"] });
  expect(read(frame("text", "Rechecking")).speech).toBe("Rechecking");
  expect(read(record("session.message", { role: "user", text: "hidden" })).speech).toBe("Rechecking");
  expect(read(record("session.assistant", { text: "Rechecking now" })).speech).toBe("Rechecking now");
  const delta = (entries: unknown[]) => read(record("session.tool.delta", { entries }));
  const pending = { tool: "swarm.build", callId: "a", status: "pending" };
  expect(delta([null, pending, { ...pending, tool: "grep", callId: "b" }]).tool).toBe("grep");
  expect(delta([{ ...pending, status: "done" }]).tool).toBe("grep");
  const done = { tool: "grep", callId: "b", status: "done" };
  expect(delta([done, done])).toMatchObject({ tool: "", recent: ["edit_file", "swarm.build", "grep"] });
  expect(read(frame("session:s", { event: { kind: "assistant", text: "Passed!" } })).speech).toBe("Passed!");
  expect(read(record("session.retry.changed", { kind: "text", text: "hidden" })).speech).toBe("Passed!");
  expect(read(frame("session:s", { kind: "thinking", text: "hidden" })).speech).toBe("Passed!");
});

test("stage limits working streams, hides operation telemetry, and rejects late callbacks", async () => {
  const wait = worker("host", "operation-wait");
  expect(snapshotActivity(wait)).toEqual({ speech: "", speaking: false, tool: "", recent: [] });
  expect(memberMood(wait, "swarm.build")).toBe("operation-wait");
  const members = [wait, worker("idle", "waiting"), { ...worker("missing"), session: null },
    ...Array.from({ length: 9 }, (_, i) => worker(String(i)))];
  expect([...streamSlots(members)]).toEqual(["0", "1", "2", "3", "4", "5"]);
  let stops = 0;
  let late: (event: BridgeSessionStreamEvent) => void = () => {};
  const seen: string[] = [];
  const stop = watchActivity("s-1", snapshotActivity(worker("1")), value => seen.push(value.speech),
    (_, emit) => {
      late = emit;
      emit(frame("assistant", "Before switch"));
      return () => { stops++; };
    });
  stop();
  late(frame("assistant", "After switch"));
  await Bun.sleep(85);
  expect(stops).toBe(1);
  expect(seen).toEqual([]);
});
