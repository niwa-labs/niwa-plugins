import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { actionName, grant, principalOf } from "@niwa-labs/niwa/core";
import { kvGet, kvList, kvSet } from "@niwa-labs/niwa/kv/records";
import { SessionMarked, SessionStarted } from "@niwa-labs/niwa/sessions/records";
import { connect, createNiwa, kv, tempHome, testClock, workflow } from "@niwa-labs/niwa/testing";
import type { NiwaApi, TestClock } from "@niwa-labs/niwa/testing";

import { workflowWait } from "@niwa-labs/niwa/workflow/records";

import {
  AppManifestSchema,
  AppOpened,
  AppPublished,
  AppRefusal,
  AppWorkflowCheckError,
  BUILT_DOCUMENT_REL_PATH,
  appActivate,
  appApprove,
  appDir,
  appFilesDir,
  appGet,
  appId,
  appKvNamespace,
  appList,
  appManifestPath,
  appOpen,
  appPublish,
  appRemove,
  appReport,
  appVersionDir,
  appWorkflowStart,
  appWorkflowProvenance,
  apps,
  evaluateReleasePolicy,
  type AppTriggerEngine,
} from "../src/index.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface AppsWorld {
  readonly host: ReturnType<typeof createNiwa>;
  readonly home: string;
  readonly clock: TestClock;
  readonly sessionClient: (id: string, rules: readonly string[]) => Promise<NiwaApi>;
}

async function startAppsWorld(opts?: { readonly triggers?: boolean }): Promise<AppsWorld> {
  const home = await tempHome();
  const clock = testClock(1_700_000_000_000);
  const host = createNiwa({ home: home.path, clock });
  host.use(kv());
  host.use(apps());
  host.use(workflow(opts?.triggers ? { triggers: [AppOpened, AppPublished] } : {}));
  await host.serve();
  const clients: NiwaApi[] = [];

  cleanups.push(async () => {
    for (const c of clients) await c.close();
    await host.close();
    await home.cleanup();
  });

  return {
    host,
    home: home.path,
    clock,
    async sessionClient(id: string, rules: readonly string[]): Promise<NiwaApi> {
      const token = host.issueToken(principalOf("session", id), { grant: grant([...rules]) });
      const client = await connect({ home: home.path, id: `session:${id}`, token });
      clients.push(client);
      return client;
    },
  };
}

test("only the trusted gateway may filter private audiences, including counts and direct reads", async () => {
  const { host, sessionClient } = await startAppsWorld();
  const app = { id: "private-view", html: "<h1>Alice</h1>", audience: ["alice"] };
  await host.call(appPublish, app);
  const user = await sessionClient("viewer", ["app.*"]);
  expect((await host.call(appList, { viewerId: "alice" })).total).toBe(1);
  expect((await host.call(appList, { viewerId: "bob" })).total).toBe(0);
  expect((await user.call(appList, {})).total).toBe(0);
  await expect(user.call(appList, { viewerId: "alice" })).rejects.toThrow();
  await expect(user.call(appGet, { id: app.id, viewerId: "alice" })).rejects.toThrow();
  await expect(host.call(appGet, { id: app.id, viewerId: "bob" })).rejects.toThrow();
  expect((await host.call(appGet, { id: app.id })).audience).toEqual(["alice"]);
  expect((await host.call(appGet, { id: app.id, viewerId: "alice" })).audience).toBeUndefined();
  await expect(host.call(appPublish, { ...app, audience: ["bob"] })).rejects.toThrow("fixed at creation");
  await expect(host.call(appPublish, { ...app, audience: [] })).rejects.toThrow();
});

test("owner-only apps stay out of listings, counts, metadata and direct access for callers with Apps grants", async () => {
  const { host, sessionClient } = await startAppsWorld();
  const id = appId("owner-app");
  const publicId = appId("shared-app");
  const title = "Private planning details";
  const input = { id, title, html: "<h1>Private data</h1>", pinned: true };
  const viewer = await sessionClient("app-viewer", ["app.*"]);
  await expect(viewer.call(appPublish, { ...input, ownerOnly: true })).rejects.toThrow("Only the owner");
  const owned = await host.call(appPublish, { ...input, expectedHead: null, ownerOnly: true });
  await host.call(appPublish, { id: publicId, html: "<h1>Shared app</h1>", pinned: true });
  await host.call(appReport, { id, version: owned.version, message: "Private report details" });
  expect((await host.call(appGet, { id, includeReports: true })).title).toBe(title);
  expect((await host.call(appList, { pinnedOnly: true })).total).toBe(2);
  const page = await viewer.call(appList, { includeRemoved: true, pinnedOnly: true, limit: 1 });
  expect(page.total).toBe(1);
  expect(page.apps.map(({ id }) => id)).toEqual([publicId]);
  expect(page.nextCursor).toBeUndefined();
  expect((await viewer.call(appGet, { id: publicId })).id).toBe(publicId);
  await expect(viewer.call(appGet, { id, versionDigest: owned.version, includeReports: true })).rejects.toThrow("there is no app");
  await expect(viewer.call(appOpen, { id })).rejects.toThrow("there is no app");
  await expect(viewer.call(appRemove, { id })).rejects.toThrow("there is no app");
  await expect(viewer.call(appPublish, input)).rejects.toThrow("there is no app");
  await expect(host.call(appPublish, { ...input, ownerOnly: false })).rejects.toThrow("fixed at creation");
  await host.call(appPublish, { ...input, html: "<h1>Next private release</h1>", expectedHead: owned.version });
  expect((await viewer.call(appList, {})).total).toBe(1);
  const publication = (await host.records.read({ types: [AppPublished] })).find((row) =>
    AppPublished.schema.parse(row.data).id === id,
  );
  expect(publication?.data).toHaveProperty("title", id);
  await host.call(appOpen, { id, path: "/private-record" });
  const [opened] = await host.records.read({ types: [AppOpened] });
  expect(opened?.data).not.toHaveProperty("path");

  const dir = makeTempDir("niwa-apps-owner-wf-");
  mkdirSync(join(dir, "workflows"));
  writeFileSync(join(dir, "index.html"), "<h1>Private data</h1>");
  writeFileSync(join(dir, "workflows", "private-workflow.ts"), "export default {}");
  await expect(host.call(appPublish, { id, dir, expectedHead: null })).rejects.toThrow("head");
  await expect(host.call(appPublish, { id: appId("another-owner-app"), dir, ownerOnly: true })).rejects.toThrow(
    "cannot register shared workflows",
  );
});

test("Level 0 html string publishes without filesystem access and writes atomic manifest", async () => {
  const { host, home, clock } = await startAppsWorld();
  const html = "<!doctype html><html><head><title>Todo &amp; Notes</title></head><body><h1>Hi</h1></body></html>";

  const published = await host.call(appPublish, {
    id: "todo-board",
    html,
    description: "Simple task board",
    pinned: true,
    note: "initial release",
  });

  expect(published.id).toBe(appId("todo-board"));
  expect(published.version).toMatch(/^[0-9a-f]{64}$/);
  expect(published.previousVersion).toBeUndefined();
  expect(published.title).toBe("Todo & Notes");
  expect(published.description).toBe("Simple task board");
  expect(published.entry).toBe("index.html");
  expect(published.url).toBe("/a/todo-board/");
  expect(published.versionUrl).toBe(`/a/todo-board/${published.version}/`);
  expect(published.cockpitPath).toBe("/apps/todo-board");
  expect(published.pinned).toBe(true);
  expect(published.workflows).toEqual({});
  expect(published.fileCount).toBe(1);
  expect(published.totalBytes).toBe(Buffer.byteLength(html, "utf8"));
  expect(published.changed).toBe(true);
  expect(published.createdAt).toBe(clock.now());

  // Verify stored bundle and <version>.json manifest match web contract.
  const storedHtml = readFileSync(join(appVersionDir(home, published.id, published.version), "index.html"), "utf8");
  expect(storedHtml).toBe(html);

  const manifestRaw = JSON.parse(readFileSync(appManifestPath(home, published.id, published.version), "utf8"));
  const manifest = AppManifestSchema.parse(manifestRaw);
  expect(manifest).toMatchObject({
    id: "todo-board",
    version: published.version,
    entry: "index.html",
    title: "Todo & Notes",
    description: "Simple task board",
    workflows: {},
    createdAt: clock.now(),
  });
  expect(Object.keys(manifest.files)).toEqual(["index.html"]);

  // Verify journal record emitted.
  const records = await host.records.read({ types: [AppPublished] });
  expect(records).toHaveLength(1);
  expect(records[0]?.data).toMatchObject({
    id: "todo-board",
    version: published.version,
    title: "Todo & Notes",
    entry: "index.html",
    note: "initial release",
    pinned: true,
    workflows: {},
  });
});

test("app.publish validates AppId and requires exactly one of dir, file, or html", async () => {
  const { host } = await startAppsWorld();

  await expect(host.call(appPublish, { id: "valid-app" } as never)).rejects.toThrow(/exactly one/);
  await expect(
    host.call(appPublish, { id: "valid-app", html: "<p>a</p>", file: "/tmp/a.html" } as never),
  ).rejects.toThrow(/exactly one/);
  await expect(host.call(appPublish, { id: "_", html: "<p>a</p>" } as never)).rejects.toThrow();
  await expect(host.call(appPublish, { id: "bad..id", html: "<p>a</p>" } as never)).rejects.toThrow();
  await expect(host.call(appPublish, { id: "BadCase", html: "<p>a</p>" } as never)).rejects.toThrow();
  await expect(host.call(appPublish, { id: "a".repeat(65), html: "<p>a</p>" } as never)).rejects.toThrow();
});

test("Level 0 single file supports both HTML (normalized to index.html) and TSX entries", async () => {
  const { host, home } = await startAppsWorld();
  const srcDir = makeTempDir("niwa-apps-file-");

  const htmlFile = join(srcDir, "board.html");
  writeFileSync(htmlFile, "<!doctype html><title>Board File</title><main>ok</main>", "utf8");
  const htmlPub = await host.call(appPublish, { id: "board-html", file: htmlFile });
  expect(htmlPub.entry).toBe("index.html");
  expect(htmlPub.title).toBe("Board File");
  expect(existsSync(join(appVersionDir(home, htmlPub.id, htmlPub.version), "index.html"))).toBe(true);

  const tsxFile = join(srcDir, "dashboard.tsx");
  writeFileSync(tsxFile, "export default function App() { return <div>Dashboard</div>; }\n", "utf8");
  const tsxPub = await host.call(appPublish, { id: "board-tsx", file: tsxFile, title: "TSX Board" });
  expect(tsxPub.entry).toBe("dashboard.tsx");
  expect(tsxPub.title).toBe("TSX Board");
  expect(existsSync(join(appVersionDir(home, tsxPub.id, tsxPub.version), "dashboard.tsx"))).toBe(true);
});

test("Level 1 dir bundle parses app.json, excludes node_modules/.git/.DS_Store, and rejects escaping symlinks", async () => {
  const { host, home } = await startAppsWorld();
  const bundleDir = makeTempDir("niwa-apps-dir-");
  const outsideFile = join(makeTempDir("niwa-apps-outside-"), "secret.txt");
  writeFileSync(outsideFile, "top-secret", "utf8");

  writeFileSync(
    join(bundleDir, "app.json"),
    JSON.stringify({
      title: "Metrics Dashboard",
      description: "Live metrics viewer",
      icon: "chart",
      entry: "main.html",
      external: ["https://cdn.jsdelivr.net/npm/chart.js", "https://cdn.jsdelivr.net/other"],
      pinned: true,
    }),
    "utf8",
  );
  writeFileSync(join(bundleDir, "main.html"), "<!doctype html><title>Ignored</title><script src='./app.js'></script>", "utf8");
  writeFileSync(join(bundleDir, "app.js"), "console.log('ready');\n", "utf8");
  mkdirSync(join(bundleDir, "assets"), { recursive: true });
  writeFileSync(join(bundleDir, "assets", "logo.svg"), "<svg></svg>", "utf8");

  // Excluded files/directories that must not appear in bundle or hash.
  mkdirSync(join(bundleDir, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(bundleDir, "node_modules", "left-pad", "index.js"), "module.exports = 1;", "utf8");
  mkdirSync(join(bundleDir, ".git"), { recursive: true });
  writeFileSync(join(bundleDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  writeFileSync(join(bundleDir, ".DS_Store"), "junk", "utf8");

  const pub = await host.call(appPublish, { id: "metrics", dir: bundleDir });
  expect(pub.title).toBe("Metrics Dashboard");
  expect(pub.description).toBe("Live metrics viewer");
  expect(pub.icon).toBe("chart");
  expect(pub.entry).toBe("main.html");
  expect(pub.external).toEqual(["https://cdn.jsdelivr.net"]);
  expect(pub.pinned).toBe(true);
  expect(pub.fileCount).toBe(4); // app.json, app.js, assets/logo.svg, main.html
  // External network origins require explicit owner approval before activating!
  expect(pub.status).toBe("pendingApproval");

  const approved = await host.call(appApprove, { id: "metrics", version: pub.version, approve: true });
  expect(approved.activated).toBe(true);
  expect(approved.approvalStatus).toBe("approved");

  const detail = await host.call(appGet, { id: "metrics", detail: "full" });
  expect(Object.keys(detail.bundleFiles ?? {}).sort()).toEqual(["app.js", "app.json", "assets/logo.svg", "main.html"]);
  expect(existsSync(join(appVersionDir(home, pub.id, pub.version), "node_modules"))).toBe(false);
  expect(existsSync(join(appVersionDir(home, pub.id, pub.version), ".git"))).toBe(false);
  expect(existsSync(join(appVersionDir(home, pub.id, pub.version), BUILT_DOCUMENT_REL_PATH))).toBe(true);

  // Add an escaping symlink and verify publish refuses without changing active head.
  symlinkSync(outsideFile, join(bundleDir, "leak.txt"));
  let refusal: unknown;
  try {
    await host.call(appPublish, { id: "metrics", dir: bundleDir });
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(AppRefusal);
  expect((refusal as AppRefusal).code).toBe("symlink-escape");

  const after = await host.call(appGet, { id: "metrics" });
  expect(after.version).toBe(pub.version);
});

test("Level 1 dir without app.json infers index.tsx entry and falls back title to id", async () => {
  const { host } = await startAppsWorld();
  const dir = makeTempDir("niwa-apps-tsx-dir-");
  writeFileSync(join(dir, "index.tsx"), "export default function App() { return null; }\n", "utf8");

  const pub = await host.call(appPublish, { id: "tsx-auto", dir });
  expect(pub.entry).toBe("index.tsx");
  expect(pub.title).toBe("tsx-auto");
});

test("Level 2 dir checks and registers workflows/*.ts, exposes callable flow.<wf-id>, and preserves wf-id across updates", async () => {
  const { host, home } = await startAppsWorld();
  const dir = makeTempDir("niwa-apps-wf-");
  mkdirSync(join(dir, "workflows"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Greeter App</title><main></main>", "utf8");
  writeFileSync(join(dir, "workflows", "_fmt.ts"), 'export function fmt(name: string): string { return `Hello, ${name}!`; }\n', "utf8");
  writeFileSync(
    join(dir, "workflows", "greet.ts"),
    [
      'import { fmt } from "./_fmt.ts";',
      "export default workflow(",
      "  {",
      '    description: "Greet a user by name",',
      "    input: z.object({ name: z.string() }),",
      "    output: z.object({ greeting: z.string() }),",
      "  },",
      "  async ({ name }) => ({ greeting: fmt(name) }),",
      ");",
      "",
    ].join("\n"),
    "utf8",
  );

  const v1 = await host.call(appPublish, { id: "greeter", dir });
  expect(Object.keys(v1.workflows)).toEqual(["greet"]);
  const wfId = v1.workflows["greet"]!;
  expect(wfId).toMatch(/^wf-[0-9a-f]{6,8}$/);

  // Manifest and app.get both carry the workflow mapping.
  const manifest = AppManifestSchema.parse(
    JSON.parse(readFileSync(appManifestPath(home, v1.id, v1.version), "utf8")),
  );
  expect(manifest.workflows).toEqual({ greet: wfId });

  const detail = await host.call(appGet, { id: "greeter" });
  expect(detail.workflows).toEqual({ greet: wfId });

  // Invoke the registered workflow as a native `flow.<wf-id>` action!
  const result = await host.call(actionName(`flow.${wfId}`), { name: "Niwa" });
  expect(result).toEqual({ greeting: "Hello, Niwa!" });

  // Update the workflow helper and republish: registers a fresh immutable workflow artifact
  // (never mutating v1's live wf-id before commit) and binds the new generation atomically!
  writeFileSync(join(dir, "workflows", "_fmt.ts"), 'export function fmt(name: string): string { return `Welcome, ${name}!`; }\n', "utf8");
  const v2 = await host.call(appPublish, { id: "greeter", dir });
  expect(v2.version).not.toBe(v1.version);
  expect(v2.previousVersion).toBe(v1.version);
  const wfId2 = v2.workflows["greet"]!;
  expect(wfId2).toMatch(/^wf-[0-9a-f]{6,8}$/);
  expect(wfId2).not.toBe(wfId);

  const result2 = await host.call(actionName(`flow.${wfId2}`), { name: "Niwa" });
  expect(result2).toEqual({ greeting: "Welcome, Niwa!" });
  // v1's immutable workflow artifact remains intact for rollback!
  const result1Still = await host.call(actionName(`flow.${wfId}`), { name: "Niwa" });
  expect(result1Still).toEqual({ greeting: "Hello, Niwa!" });
});

test("invalid workflow script aborts publish atomically without moving head or leaving staged files", async () => {
  const { host, home } = await startAppsWorld();
  const dir = makeTempDir("niwa-apps-bad-wf-");
  mkdirSync(join(dir, "workflows"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Stable App</title>", "utf8");
  writeFileSync(
    join(dir, "workflows", "ok.ts"),
    'export default workflow({ description: "Valid workflow", output: z.string() }, async () => "ok");\n',
    "utf8",
  );

  const v1 = await host.call(appPublish, { id: "atomic-app", dir });
  const beforeRecords = await host.records.read({ types: [AppPublished] });
  expect(beforeRecords).toHaveLength(1);

  // Add a broken workflow script (type error) and change HTML to produce a new bundle hash.
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Broken v2</title>", "utf8");
  writeFileSync(
    join(dir, "workflows", "broken.ts"),
    'export default workflow({ description: "Broken workflow", output: z.number() }, async () => "not-a-number");\n',
    "utf8",
  );

  let caught: unknown;
  try {
    await host.call(appPublish, { id: "atomic-app", dir });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(AppWorkflowCheckError);
  const checkErr = caught as AppWorkflowCheckError;
  expect(checkErr.code).toBe("workflow-check-failed");
  const brokenDiag = checkErr.diagnostics.find((d) => d.name === "broken");
  expect(brokenDiag?.ok).toBe(false);
  expect(brokenDiag?.errors.length).toBeGreaterThan(0);

  // Head did NOT move, no second app.published record emitted, and no temp/v2 files remain on disk.
  const current = await host.call(appGet, { id: "atomic-app", versions: true });
  expect(current.version).toBe(v1.version);
  expect(current.title).toBe("Stable App");
  expect(current.versionsCount).toBe(1);
  expect(Object.keys(current.workflows)).toEqual(["ok"]);
  expect(await host.records.read({ types: [AppPublished] })).toHaveLength(1);

  const onDisk = readdirSync(appDir(home, v1.id)).sort();
  expect(onDisk).toEqual([String(v1.version), `${String(v1.version)}.json`].sort());
});

test("app.json triggers installs event-triggered workflow and uninstalls cleanly on app.remove", async () => {
  const { host } = await startAppsWorld({ triggers: true });
  const dir = makeTempDir("niwa-apps-trigger-");
  mkdirSync(join(dir, "workflows"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Triggered App</title>", "utf8");
  writeFileSync(
    join(dir, "app.json"),
    JSON.stringify({
      title: "Triggered App",
      triggers: [{ workflow: "react", on: ["app.opened"] }],
    }),
    "utf8",
  );
  writeFileSync(
    join(dir, "workflows", "react.ts"),
    [
      "export default workflow(",
      '  { description: "React to app open", on: ["app.opened"], output: z.string() },',
      '  async () => "seen",',
      ");",
      "",
    ].join("\n"),
    "utf8",
  );

  const pub = await host.call(appPublish, { id: "triggered", dir });
  expect(pub.workflows["react"]).toMatch(/^wf-/);

  const detail = await host.call(appGet, { id: "triggered" });
  expect(detail.workflowEntries).toHaveLength(1);
  expect(detail.triggers).toHaveLength(1);
  expect(detail.triggers[0]?.workflow).toBe("react");
  expect(detail.triggers[0]?.on).toEqual(["app.opened"]);

  const removed = await host.call(appRemove, { id: "triggered" });
  expect(removed.removed).toBe(true);
  expect(removed.uninstalledTriggers).toBe(1);
});

test("deduplicated republish returns changed: false, and metadata updates refresh manifest without duplicate version row", async () => {
  const { host, home, clock } = await startAppsWorld();
  const html = "<!doctype html><title>Same Bytes</title><p>hello</p>";

  const first = await host.call(appPublish, { id: "dedup", html });
  expect(first.changed).toBe(true);

  clock.advance(5_000);
  const second = await host.call(appPublish, { id: "dedup", html });
  expect(second.changed).toBe(false);
  expect(second.version).toBe(first.version);
  expect(second.previousVersion).toBe(first.version);
  expect(await host.records.read({ types: [AppPublished] })).toHaveLength(1);

  // Updating metadata on identical bytes refreshes title & pinned cleanly without duplicating version rows.
  clock.advance(5_000);
  const metaUpdated = await host.call(appPublish, { id: "dedup", html, title: "Renamed App", pinned: true });
  expect(metaUpdated.changed).toBe(true);
  expect(metaUpdated.version).toBe(first.version);
  expect(metaUpdated.title).toBe("Renamed App");
  expect(metaUpdated.pinned).toBe(true);

  const detail = await host.call(appGet, { id: "dedup", versions: true });
  expect(detail.versionsCount).toBe(1);
  expect(detail.title).toBe("Renamed App");
  expect(detail.pinned).toBe(true);

  const manifest = AppManifestSchema.parse(
    JSON.parse(readFileSync(appManifestPath(home, first.id, first.version), "utf8")),
  );
  expect(manifest.title).toBe("Renamed App");
});

test("rollback via app.activate restores previous version while preserving kv state in app:<id>", async () => {
  const { host, clock } = await startAppsWorld();
  const v1 = await host.call(appPublish, {
    id: "checklist",
    html: "<!doctype html><title>Checklist v1</title><p>v1</p>",
    note: "first",
  });

  // Persist app state in kv namespace `app:checklist`.
  await host.call(kvSet, {
    namespace: appKvNamespace("checklist"),
    key: "items",
    value: [{ text: "Ship apps", done: true }],
  });

  clock.advance(10_000);
  const v2 = await host.call(appPublish, {
    id: "checklist",
    html: "<!doctype html><title>Checklist v2</title><p>v2</p>",
    note: "second",
  });
  expect(v2.previousVersion).toBe(v1.version);

  clock.advance(10_000);
  const rolledBack = await host.call(appActivate, { id: "checklist", version: v1.version });
  expect(rolledBack).toMatchObject({
    id: "checklist",
    version: v1.version,
    previousVersion: v2.version,
    title: "Checklist v1",
    entry: "index.html",
    changed: true,
  });

  // Activating the same version again is a no-op.
  const noop = await host.call(appActivate, { id: "checklist", version: v1.version });
  expect(noop.changed).toBe(false);

  // Verify app.activated record, version history, and preserved KV state.
  const activatedRecords = await host.records.read({ types: ["app.activated"] });
  expect(activatedRecords).toHaveLength(1);
  expect(activatedRecords[0]?.data).toEqual({
    id: "checklist",
    version: v1.version,
    previousVersion: v2.version,
    generation: 3,
  });

  const detail = await host.call(appGet, { id: "checklist", versions: true });
  expect(detail.version).toBe(v1.version);
  expect(detail.versionsCount).toBe(2);
  expect(detail.versions?.find((v) => v.version === v1.version)?.active).toBe(true);
  expect(detail.versions?.find((v) => v.version === v2.version)?.active).toBe(false);

  const storedState = await host.call(kvGet, {
    namespace: appKvNamespace("checklist"),
    key: "items",
    detail: "full",
  });
  expect(storedState.entry?.value).toEqual([{ text: "Ship apps", done: true }]);
});

test("app.open emits app.opened, app.report persists reports with non-silent stack truncation, and app.get lists persistent files", async () => {
  const { host, home, clock } = await startAppsWorld();
  const pub = await host.call(appPublish, { id: "inspector", html: "<!doctype html><title>Inspector</title>" });

  const opened = await host.call(appOpen, { id: "inspector", path: "runs/latest" });
  expect(opened).toEqual({
    id: appId("inspector"),
    version: pub.version,
    path: "/runs/latest",
    url: "/a/inspector/runs/latest",
    cockpitPath: "/apps/inspector?path=%2Fruns%2Flatest",
  });
  const openRecords = await host.records.read({ types: ["app.opened"] });
  expect(openRecords).toHaveLength(1);
  expect(openRecords[0]?.data).toEqual({ id: "inspector", path: "/runs/latest" });

  // Report a regular error with a very long stack trace (>1000 chars) + an unhandledrejection.
  const longStack = `Error: boom\n${"    at fn (/a/inspector/app.js:42:7)\n".repeat(40)}`;
  const r1 = await host.call(appReport, {
    id: "inspector",
    version: pub.version,
    message: "Cannot read properties of undefined",
    stack: longStack,
    source: "/a/inspector/app.js",
    line: 42,
    col: 7,
  });
  expect(r1.kind).toBe("error");
  expect(r1.reportId).toBeGreaterThan(0);

  clock.advance(1_000);
  const r2 = await host.call(appReport, {
    id: "inspector",
    version: pub.version,
    kind: "unhandledrejection",
    message: "Network timeout",
  });
  expect(r2.kind).toBe("unhandledrejection");

  const reportedRecords = await host.records.read({ types: ["app.reported"] });
  expect(reportedRecords).toHaveLength(2);

  // Add persistent user file under `<home>/apps/inspector/files/`.
  const filesDir = appFilesDir(home, pub.id);
  mkdirSync(filesDir, { recursive: true });
  writeFileSync(join(filesDir, "notes.md"), "# Saved Notes\n", "utf8");

  // Summary mode previews long stack with explicit truncation metadata & readHint.
  const summary = await host.call(appGet, { id: "inspector", includeReports: true });
  expect(summary.filesTotal).toBe(1);
  expect(summary.files).toHaveLength(1);
  expect(summary.files[0]).toMatchObject({
    name: "notes.md",
    size: Buffer.byteLength("# Saved Notes\n", "utf8"),
    contentType: "text/markdown; charset=utf-8",
    url: "/api/apps/inspector/files/notes.md",
  });
  expect(summary.reportsCount).toBe(2);
  expect(summary.reports?.[0]?.message).toBe("Network timeout");
  const clipped = summary.reports?.[1];
  expect(clipped?.stackTruncated).toBe(true);
  expect(clipped?.stackTotalChars).toBe(longStack.length);
  expect(clipped?.stackTotalBytes).toBe(Buffer.byteLength(longStack, "utf8"));
  expect(clipped?.readHint).toContain('detail: "full"');

  // Full mode returns the complete untruncated stack.
  const full = await host.call(appGet, { id: "inspector", includeReports: true, detail: "full" });
  expect(full.reports?.[1]?.stack).toBe(longStack);
  expect(full.reports?.[1]?.stackTruncated).toBeUndefined();
});

test("app.remove soft-removes reversibly, and app.remove({ purge: true }) deletes disk files and app:<id> kv entries", async () => {
  const { host, home } = await startAppsWorld();
  const pub = await host.call(appPublish, { id: "ephemeral", html: "<!doctype html><title>Ephemeral</title>" });

  // Populate persistent files and KV entries in both `app:ephemeral` and another namespace.
  const filesDir = appFilesDir(home, pub.id);
  mkdirSync(filesDir, { recursive: true });
  writeFileSync(join(filesDir, "upload.txt"), "data", "utf8");
  await host.call(kvSet, { namespace: appKvNamespace("ephemeral"), key: "k1", value: { a: 1 } });
  await host.call(kvSet, { namespace: appKvNamespace("ephemeral"), key: "k2", value: { b: 2 } });
  await host.call(kvSet, { namespace: "app:other", key: "keep", value: true });

  // Soft remove clears active head, hides from default list, blocks app.open, preserves files and KV.
  const soft = await host.call(appRemove, { id: "ephemeral" });
  expect(soft).toEqual({
    id: appId("ephemeral"),
    removed: true,
    purged: false,
    deletedKvKeys: 0,
    uninstalledTriggers: 0,
  });

  const listedActive = await host.call(appList, {});
  expect(listedActive.apps).toHaveLength(0);
  const listedAll = await host.call(appList, { includeRemoved: true });
  expect(listedAll.apps).toHaveLength(1);
  expect(listedAll.apps[0]?.removed).toBe(true);
  expect(listedAll.apps[0]?.version).toBeUndefined();

  await expect(host.call(appOpen, { id: "ephemeral" })).rejects.toThrow(/removed/);
  expect(existsSync(appDir(home, pub.id))).toBe(true);
  expect((await host.call(kvList, { namespace: appKvNamespace("ephemeral") })).total).toBe(2);

  // Soft-removed app can be restored via app.activate.
  const restored = await host.call(appActivate, { id: "ephemeral", version: pub.version });
  expect(restored.changed).toBe(true);
  expect((await host.call(appGet, { id: "ephemeral" })).removed).toBe(false);

  // Purge deletes disk directory, deletes all `app:ephemeral` KV keys, leaves `app:other` intact, and drops DB rows.
  const purged = await host.call(appRemove, { id: "ephemeral", purge: true });
  expect(purged).toEqual({
    id: appId("ephemeral"),
    removed: true,
    purged: true,
    deletedKvKeys: 2,
    uninstalledTriggers: 0,
  });

  expect(existsSync(appDir(home, pub.id))).toBe(false);
  expect((await host.call(kvList, { namespace: appKvNamespace("ephemeral") })).total).toBe(0);
  expect((await host.call(kvGet, { namespace: "app:other", key: "keep" })).entry?.value).toBe(true);
  await expect(host.call(appGet, { id: "ephemeral" })).rejects.toThrow(/no app/);

  const removedRecords = await host.records.read({ types: ["app.removed"] });
  expect(removedRecords.map((r) => r.data)).toEqual([
    { id: "ephemeral" },
    { id: "ephemeral", purge: true },
  ]);
  const recreated = await host.call(appPublish, { id: "ephemeral", html: "<!doctype html><title>Ephemeral</title>" });
  expect(recreated.version).toBe(pub.version);
  expect(recreated.generation).toBe(restored.generation + 1);
});

test("app.list supports pinnedOnly filter and cursor pagination", async () => {
  const { host, clock } = await startAppsWorld();
  for (const spec of [
    { id: "alpha", pinned: false, desc: "A".repeat(300) },
    { id: "beta", pinned: true, desc: "Pinned beta" },
    { id: "gamma", pinned: false, desc: "Regular gamma" },
    { id: "delta", pinned: true, desc: "Pinned delta" },
  ]) {
    clock.advance(1_000);
    await host.call(appPublish, {
      id: spec.id,
      html: `<!doctype html><title>${spec.id}</title>`,
      description: spec.desc,
      pinned: spec.pinned,
    });
  }

  const pinned = await host.call(appList, { pinnedOnly: true });
  expect(pinned.total).toBe(2);
  expect(pinned.apps.map((a) => String(a.id))).toEqual(["delta", "beta"]);

  // Paginate 2 per page across all 4 apps.
  const page1 = await host.call(appList, { limit: 2 });
  expect(page1.total).toBe(4);
  expect(page1.hasMore).toBe(true);
  expect(page1.apps.map((a) => String(a.id))).toEqual(["delta", "beta"]);

  const page2 = await host.call(appList, { limit: 2, cursor: page1.nextCursor });
  expect(page2.hasMore).toBeUndefined();
  expect(page2.apps.map((a) => String(a.id))).toEqual(["gamma", "alpha"]);

  // Long description in list is previewed with explicit truncation metadata.
  const alpha = page2.apps.find((a) => a.id === "alpha");
  expect(alpha?.descriptionTruncated).toBe(true);
  expect(alpha?.descriptionTotalChars).toBe(300);
});

test("caller session is recorded as author (both direct session id and SessionMarked -> SessionStarted resolution)", async () => {
  const { host, home, sessionClient } = await startAppsWorld();

  // Case 1: Session principal with direct id (`s-a1b2c3`).
  const directSession = await sessionClient("s-a1b2c3", ["app.*"]);
  const pub1 = await directSession.call(appPublish, {
    id: "authored-direct",
    html: "<!doctype html><title>Direct Author</title>",
  });
  expect(pub1.author).toBe("s-a1b2c3");
  expect((await host.call(appGet, { id: "authored-direct" })).author).toBe("s-a1b2c3");
  const manifest1 = AppManifestSchema.parse(
    JSON.parse(readFileSync(appManifestPath(home, pub1.id, pub1.version), "utf8")),
  );
  expect(manifest1.author).toBe("s-a1b2c3");

  // Case 2: Live session principal whose id is its `NIWA_SESSION_MARK`, mapped via journal records.
  // Register a tiny helper plugin in a fresh host or emit SessionStarted + SessionMarked via a stub plugin.
  const markHome = await tempHome();
  const markHost = createNiwa({ home: markHome.path });
  const sessionStub = {
    kind: "plugin" as const,
    name: "sessions" as never,
    version: "1" as never,
    setup(api: any) {
      api.declare(SessionStarted, SessionMarked);
    },
  };
  markHost.use(kv(), sessionStub, apps(), workflow());
  await markHost.serve();
  cleanups.push(async () => {
    await markHost.close();
    await markHome.cleanup();
  });

  await markHost.emit(SessionStarted, {
    session: "claude:native-99" as never,
    id: "s-deadbeef" as never,
  });
  await markHost.emit(SessionMarked, {
    session: "claude:native-99" as never,
    mark: "mark-secret-42",
  });

  const markedToken = markHost.issueToken(principalOf("session", "mark-secret-42"), { grant: grant(["app.*"]) });
  const markedClient = await connect({ home: markHome.path, id: "mcp-session", token: markedToken });
  cleanups.push(() => markedClient.close());

  const pub2 = await markedClient.call(appPublish, {
    id: "authored-marked",
    html: "<!doctype html><title>Marked Author</title>",
  });
  expect(pub2.author).toBe("s-deadbeef");
  const pubRecords = await markHost.records.read({ types: [AppPublished] });
  expect(pubRecords[0]?.data).toMatchObject({ id: "authored-marked", author: "s-deadbeef" });
});

test("apps persist across host restarts", async () => {
  const home = await tempHome();
  cleanups.push(() => home.cleanup());

  const first = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  first.use(kv(), apps(), workflow());
  await first.serve();
  const pub = await first.call(appPublish, {
    id: "durable-app",
    html: "<!doctype html><title>Durable</title>",
    pinned: true,
  });
  await first.call(appReport, { id: "durable-app", version: pub.version, message: "boot warning", kind: "custom" });
  await first.close();

  const second = createNiwa({ home: home.path });
  second.use(kv(), apps(), workflow());
  await second.serve();
  cleanups.push(() => second.close());

  const fetched = await second.call(appGet, { id: "durable-app", versions: true, includeReports: true });
  expect(fetched.version).toBe(pub.version);
  expect(fetched.title).toBe("Durable");
  expect(fetched.pinned).toBe(true);
  expect(fetched.versionsCount).toBe(1);
  expect(fetched.reportsCount).toBe(1);
  expect(fetched.reports?.[0]?.message).toBe("boot warning");
});

test("workflow missing description or unknown app.json trigger aborts publish cleanly", async () => {
  const { host } = await startAppsWorld();

  // Missing description inside workflow({...})
  const noDescDir = makeTempDir("niwa-apps-nodesc-");
  mkdirSync(join(noDescDir, "workflows"), { recursive: true });
  writeFileSync(join(noDescDir, "index.html"), "<!doctype html><title>No Desc</title>", "utf8");
  writeFileSync(
    join(noDescDir, "workflows", "nodesc.ts"),
    'export default workflow({ output: z.string() }, async () => "hi");\n',
    "utf8",
  );

  let noDescErr: unknown;
  try {
    await host.call(appPublish, { id: "nodesc-app", dir: noDescDir });
  } catch (error) {
    noDescErr = error;
  }
  expect(noDescErr).toBeInstanceOf(AppWorkflowCheckError);
  expect((noDescErr as AppWorkflowCheckError).diagnostics[0]?.errors.some((e) => e.code === "no-description")).toBe(true);
  await expect(host.call(appGet, { id: "nodesc-app" })).rejects.toThrow(/no app/);

  // app.json trigger pointing at a workflow that does not exist
  const badTriggerDir = makeTempDir("niwa-apps-badtrig-");
  writeFileSync(join(badTriggerDir, "index.html"), "<!doctype html><title>Bad Trigger</title>", "utf8");
  writeFileSync(
    join(badTriggerDir, "app.json"),
    JSON.stringify({ triggers: [{ workflow: "missing", on: ["app.opened"] }] }),
    "utf8",
  );

  let trigErr: unknown;
  try {
    await host.call(appPublish, { id: "badtrig-app", dir: badTriggerDir });
  } catch (error) {
    trigErr = error;
  }
  expect(trigErr).toBeInstanceOf(AppRefusal);
  expect((trigErr as AppRefusal).code).toBe("invalid-trigger");
});

test("activating an older version restores its workflows map and concurrent publishes serialize safely", async () => {
  const { host } = await startAppsWorld();

  const dir = makeTempDir("niwa-apps-wf-rollback-");
  mkdirSync(join(dir, "workflows"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>WF Rollback v1</title>", "utf8");
  writeFileSync(
    join(dir, "workflows", "ping.ts"),
    'export default workflow({ description: "Pingpong helper", output: z.string() }, async () => "pong");\n',
    "utf8",
  );

  const v1 = await host.call(appPublish, { id: "wf-rollback", dir });
  const pingWfId = v1.workflows["ping"]!;
  expect(pingWfId).toMatch(/^wf-/);

  const v2 = await host.call(appPublish, { id: "wf-rollback", html: "<!doctype html><title>WF Rollback v2</title>" });
  expect(v2.workflows).toEqual({});
  expect((await host.call(appGet, { id: "wf-rollback" })).workflows).toEqual({});

  await host.call(appActivate, { id: "wf-rollback", version: v1.version });
  expect((await host.call(appGet, { id: "wf-rollback" })).workflows).toEqual({ ping: pingWfId });

  // Concurrent publishes on the same app id serialize cleanly via per-app lock.
  const [c1, c2] = await Promise.all([
    host.call(appPublish, { id: "concurrent-app", html: "<!doctype html><title>First</title><p>1</p>" }),
    host.call(appPublish, { id: "concurrent-app", html: "<!doctype html><title>Second</title><p>2</p>" }),
  ]);
  expect(c1.changed).toBe(true);
  expect(c2.changed).toBe(true);
  const finalState = await host.call(appGet, { id: "concurrent-app", versions: true });
  expect(finalState.versionsCount).toBe(2);
  expect(finalState.version).toBeDefined();
  expect([c1.version, c2.version]).toContain(finalState.version!);
});

test("plugin exposes summary, skill, launch provenance, and live status counts", async () => {
  const { host } = await startAppsWorld();

  const described = await host.describe();
  const appsPlugin = (described.plugins ?? []).find((p) => String(p.name) === "apps");
  expect(appsPlugin).toMatchObject({
    name: "apps",
    summary: "Published sandboxed interactive web apps hosted on Niwa",
    skill: "niwa-apps",
  });

  const actionNames = described.actions.map((a) => String(a.name)).filter((n) => n.startsWith("app.")).sort();
  expect(actionNames).toEqual([
    "app.activate",
    "app.approve",
    "app.get",
    "app.list",
    "app.open",
    "app.publish",
    "app.remove",
    "app.report",
    "app.workflow.provenance",
    "app.workflow.start",
  ]);

  await host.call(appPublish, { id: "pinned-one", html: "<!doctype html><title>One</title>", pinned: true });
  await host.call(appPublish, { id: "removed-one", html: "<!doctype html><title>Two</title>" });
  await host.call(appRemove, { id: "removed-one" });

  const status = (await host.call(actionName("niwa.host.status"), { detail: "full" })) as {
    plugins?: Array<{ name: string; summary?: Record<string, number> }>;
  };
  const appsStatus = status.plugins?.find((p) => p.name === "apps");
  expect(appsStatus?.summary).toMatchObject({
    active: 1,
    removed: 1,
    pinned: 1,
    versions: 2,
    workflows: 0,
    reports: 0,
  });
});

// -----------------------------------------------------------------------------
// Astra §2.7 / §2.12 + Owner Override #1 Acceptance Tests

test("zero-ceremony single-file HTML works on minimal host WITHOUT workflow or surface installed", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  // Minimal host: kv + apps ONLY (NO workflow, NO surface, NO Cockpit)!
  host.use(kv(), apps());
  await host.serve();
  cleanups.push(async () => {
    await host.close();
    await home.cleanup();
  });

  const html = `<!doctype html><html><head><title>Plain Counter</title></head><body><button id="count">0</button><script type="module">const row = await window.niwa.state.get("n");</script></body></html>`;
  const v1 = await host.call(appPublish, { id: "plain-counter", html, expectedHead: null });
  expect(v1.status).toBe("active");
  expect(v1.generation).toBe(1);
  expect(v1.title).toBe("Plain Counter");

  // Built document & SHA-256 script hashes are stored at publish time.
  const builtPath = join(appVersionDir(home.path, v1.id, v1.version), BUILT_DOCUMENT_REL_PATH);
  expect(existsSync(builtPath)).toBe(true);
  const manifest = AppManifestSchema.parse(
    JSON.parse(readFileSync(appManifestPath(home.path, v1.id, v1.version), "utf8")),
  );
  expect(manifest.scriptHashes).toHaveLength(1);
  expect(manifest.scriptHashes![0]).toMatch(/^'sha256-[A-Za-z0-9+/=]+'$/);

  // Own KV enabled by default without any manifest!
  const detail = await host.call(appGet, { id: "plain-counter" });
  expect(detail.policy.capabilities.state).toBe(true);

  // expectedHead CAS conflict refuses stale publish without modifying active head!
  let conflictErr: unknown;
  try {
    await host.call(appPublish, {
      id: "plain-counter",
      html: "<!doctype html><title>Stale</title>",
      expectedHead: null,
    });
  } catch (err) {
    conflictErr = err;
  }
  expect(conflictErr).toBeInstanceOf(AppRefusal);
  expect((conflictErr as AppRefusal).code).toBe("head-conflict");
  expect((conflictErr as AppRefusal).details?.currentHead).toBe(String(v1.version));
  expect((await host.call(appGet, { id: "plain-counter" })).version).toBe(v1.version);
});

test("publish-time security rejects internal symlinks, inline on*= handlers, network imports, author build configs, and normalized duplicates", async () => {
  const { host } = await startAppsWorld();

  // 1. Inline onclick= handler rejected before activation.
  await expect(
    host.call(appPublish, {
      id: "bad-inline",
      html: `<!doctype html><button onclick="alert(1)">boom</button>`,
    }),
  ).rejects.toMatchObject({ code: "unsafe-inline-handler" });

  // 2. javascript: URL rejected.
  await expect(
    host.call(appPublish, {
      id: "bad-jsurl",
      html: `<!doctype html><a href="javascript:alert(1)">boom</a>`,
    }),
  ).rejects.toMatchObject({ code: "unsafe-inline-handler" });

  // 3. Network import inside script rejected.
  await expect(
    host.call(appPublish, {
      id: "bad-net",
      html: `<!doctype html><script type="module">import x from "https://cdn.evil.test/x.js";</script>`,
    }),
  ).rejects.toMatchObject({ code: "network-import" });

  // 4. Internal symlink (even staying inside bundle) rejected!
  const symDir = makeTempDir("niwa-apps-internal-sym-");
  writeFileSync(join(symDir, "index.html"), "<!doctype html><title>Sym</title>", "utf8");
  writeFileSync(join(symDir, "real.txt"), "ok", "utf8");
  symlinkSync(join(symDir, "real.txt"), join(symDir, "alias.txt"));
  await expect(host.call(appPublish, { id: "bad-sym", dir: symDir })).rejects.toMatchObject({ code: "symlink-escape" });

  // 5. Author build config (`vite.config.ts`) rejected!
  const cfgDir = makeTempDir("niwa-apps-buildcfg-");
  writeFileSync(join(cfgDir, "index.html"), "<!doctype html><title>Cfg</title>", "utf8");
  writeFileSync(join(cfgDir, "vite.config.ts"), "export default {};", "utf8");
  await expect(host.call(appPublish, { id: "bad-cfg", dir: cfgDir })).rejects.toMatchObject({ code: "invalid-source" });
});

test("Owner Override #1: fullAccessPlugins auto-approves selected plugins while unlisted plugins require pendingApproval + app.approve", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  host.use(kv(), apps({ fullAccessPlugins: ["forge", "memory"] }));
  await host.serve();
  cleanups.push(async () => {
    await host.close();
    await home.cleanup();
  });

  // 1. Release requesting ONLY plugins in `fullAccessPlugins` activates IMMEDIATELY (zero prompts!).
  const dir1 = makeTempDir("niwa-apps-full-access-");
  writeFileSync(join(dir1, "index.html"), "<!doctype html><title>Auto Approved</title>", "utf8");
  writeFileSync(
    join(dir1, "app.json"),
    JSON.stringify({
      title: "Auto Approved",
      permissions: { plugins: ["forge", "memory"], actions: ["forge.pr.list", "memory.search"] },
    }),
    "utf8",
  );
  const v1 = await host.call(appPublish, { id: "override-app", dir: dir1 });
  expect(v1.status).toBe("active");
  expect(v1.generation).toBe(1);
  expect((await host.call(appGet, { id: "override-app" })).policy.fullAccessPlugins).toEqual(["forge", "memory"]);

  // 2. Release requesting an unlisted plugin (`delegate`) enters `pendingApproval` while v1 keeps serving!
  const dir2 = makeTempDir("niwa-apps-unlisted-");
  writeFileSync(join(dir2, "index.html"), "<!doctype html><title>Needs Approval</title>", "utf8");
  writeFileSync(
    join(dir2, "app.json"),
    JSON.stringify({
      title: "Needs Approval",
      permissions: { plugins: ["forge", "delegate"] },
    }),
    "utf8",
  );
  const v2 = await host.call(appPublish, { id: "override-app", dir: dir2 });
  expect(v2.status).toBe("pendingApproval");
  expect(v2.pendingPermissions).toContain("delegate");
  // v1 MUST still be the active head!
  expect((await host.call(appGet, { id: "override-app" })).version).toBe(v1.version);

  // `app.activate` refuses unapproved release until owner approves it!
  await expect(host.call(appActivate, { id: "override-app", version: v2.version })).rejects.toMatchObject({
    code: "not-approved",
  });

  // `app.approve` approves and atomically activates v2 in generation 2!
  const approved = await host.call(appApprove, { id: "override-app", version: v2.version, approve: true });
  expect(approved.approvalStatus).toBe("approved");
  expect(approved.activated).toBe(true);
  expect(approved.generation).toBe(2);
  expect((await host.call(appGet, { id: "override-app" })).version).toBe(v2.version);

  // 3. Hard-blocked security permissions (`access.grant`, `kv.get`) are rejected outright!
  const dir3 = makeTempDir("niwa-apps-forbidden-");
  writeFileSync(join(dir3, "index.html"), "<!doctype html><title>Forbidden</title>", "utf8");
  writeFileSync(
    join(dir3, "app.json"),
    JSON.stringify({ title: "Forbidden", permissions: { actions: ["access.grant"] } }),
    "utf8",
  );
  await expect(host.call(appPublish, { id: "override-app", dir: dir3 })).rejects.toMatchObject({ code: "policy-denied" });
});

test("autoApprovedActions grants zero-ceremony read access while gating unlisted write actions behind app.approve", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  host.use(kv(), apps({ autoApprovedActions: ["items.list", "search.query", "metrics.read.*"] }));
  await host.serve();
  cleanups.push(async () => {
    await host.close();
    await home.cleanup();
  });

  // 1. Single-file HTML app publishes immediately as approved and inherits autoApprovedActions.
  const htmlApp = await host.call(appPublish, {
    id: "readonly-dash",
    html: "<!doctype html><title>Read-Only Dashboard</title><main>ok</main>",
  });
  expect(htmlApp.status).toBe("active");
  expect(htmlApp.generation).toBe(1);
  const htmlDetail = await host.call(appGet, { id: "readonly-dash" });
  expect(htmlDetail.policy.approvalStatus).toBe("approved");
  expect(htmlDetail.policy.approvedActions).toEqual(["items.list", "search.query", "metrics.read.*"]);

  // 2. App explicitly requesting only autoApprovedActions (exact or prefix.*) publishes immediately as approved.
  const readerPub = await host.call(appPublish, {
    id: "explicit-reader",
    html: "<!doctype html><title>Explicit Reader</title><main>ok</main>",
    permissions: { actions: ["items.list", "search.query", "metrics.read.recent"] },
  });
  expect(readerPub.status).toBe("active");
  const readerDetail = await host.call(appGet, { id: "explicit-reader" });
  expect(readerDetail.policy.approvalStatus).toBe("approved");
  expect(readerDetail.policy.approvedActions).toContain("items.list");
  expect(readerDetail.policy.approvedActions).toContain("search.query");
  expect(readerDetail.policy.approvedActions).toContain("metrics.read.recent");

  // 3. App requesting both an auto-approved read action and an unlisted write action enters pendingApproval
  //    with ONLY the unlisted write action in pendingPermissions.
  const mixedV1 = await host.call(appPublish, {
    id: "mixed-board",
    html: "<!doctype html><title>Board v1</title><main>read</main>",
  });
  expect(mixedV1.status).toBe("active");

  const mixedV2 = await host.call(appPublish, {
    id: "mixed-board",
    html: "<!doctype html><title>Board v2</title><main>write</main>",
    permissions: { actions: ["items.list", "board.create"] },
  });
  expect(mixedV2.status).toBe("pendingApproval");
  expect(mixedV2.pendingPermissions).toEqual(["board.create"]);

  // Active head remains v1 and policy never grants unapproved `board.create` before app.approve.
  const beforeApprove = await host.call(appGet, { id: "mixed-board" });
  expect(beforeApprove.version).toBe(mixedV1.version);
  expect(beforeApprove.policy.approvedActions).toEqual(["items.list", "search.query", "metrics.read.*"]);
  expect(beforeApprove.policy.approvedActions).not.toContain("board.create");

  // Approving activates v2 and adds `board.create` alongside autoApprovedActions.
  const approved = await host.call(appApprove, { id: "mixed-board", version: mixedV2.version, approve: true });
  expect(approved.approvalStatus).toBe("approved");
  expect(approved.activated).toBe(true);
  const afterApprove = await host.call(appGet, { id: "mixed-board" });
  expect(afterApprove.version).toBe(mixedV2.version);
  expect(afterApprove.policy.approvedActions).toContain("items.list");
  expect(afterApprove.policy.approvedActions).toContain("search.query");
  expect(afterApprove.policy.approvedActions).toContain("board.create");
});

test("autoApprovedActions sanitizes and ignores hard-blocked items and wildcards without weakening policy", async () => {
  const dirtyAutoApproved = [
    "",
    "   ",
    "*",
    "access",
    "plugin",
    "host",
    "kv",
    "niwa.host",
    "access.grant",
    "access.*",
    "plugin.install",
    "niwa.host.stop",
    "app.approve",
    "app.publish",
    "kv.get",
    "request.answer",
    "delegate.decide",
    "tool_call",
    "  items.list  ",
    "items.list",
    "search.query",
  ];

  // Direct policy evaluation keeps only safe, trimmed, deduplicated actions even during pendingApproval.
  const pendingEval = evaluateReleasePolicy({
    fullAccessPlugins: [],
    autoApprovedActions: dirtyAutoApproved,
    requested: { actions: ["items.list", "board.create"] },
    previouslyApproved: ["records.list"],
    workflowBindings: {},
  });
  expect(pendingEval.approvalStatus).toBe("pendingApproval");
  expect(pendingEval.pendingPermissions).toEqual(["board.create"]);
  expect(pendingEval.effectivePolicy.approvedActions).toEqual(["items.list", "search.query", "records.list"]);
  expect(pendingEval.effectivePolicy.approvedActions).not.toContain("board.create");

  const home = await tempHome();
  const host = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  host.use(kv(), apps({ autoApprovedActions: dirtyAutoApproved }));
  await host.serve();
  cleanups.push(async () => {
    await host.close();
    await home.cleanup();
  });

  const pub = await host.call(appPublish, {
    id: "sanitized-app",
    html: "<!doctype html><title>Sanitized</title><main>ok</main>",
  });
  expect(pub.status).toBe("active");

  const detail = await host.call(appGet, { id: "sanitized-app" });
  expect(detail.policy.approvedActions).toEqual(["items.list", "search.query"]);

  // Hard-blocked items remain rejected even when passed in autoApprovedActions.
  for (const forbidden of ["*", "access.grant", "app.approve", "kv.get"]) {
    await expect(
      host.call(appPublish, {
        id: "sanitized-app",
        html: `<!doctype html><title>${forbidden}</title><main>${forbidden}</main>`,
        permissions: { actions: [forbidden] },
      }),
    ).rejects.toMatchObject({ code: "policy-denied" });
  }
});

test("generation-atomic publish/rollback restores exact prior workflow & triggers, pins active runs, and deduplicates/rejects stale triggers", async () => {
  const home = await tempHome();
  const clock = testClock(1_700_000_000_000);
  let triggerEngine: AppTriggerEngine | undefined;
  const host = createNiwa({ home: home.path, clock });
  host.use(
    kv(),
    apps({
      onTriggerEngine: (engine) => {
        triggerEngine = engine;
      },
    }),
    workflow(),
  );
  await host.serve();
  cleanups.push(async () => {
    await host.close();
    await home.cleanup();
  });

  // Publish v1 -> generation 1 (`job.ts` returns "v1", trigger T1).
  const dir = makeTempDir("niwa-apps-gen-");
  mkdirSync(join(dir, "workflows"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Gen v1</title>", "utf8");
  writeFileSync(
    join(dir, "app.json"),
    JSON.stringify({
      title: "Gen v1",
      dataSchema: { version: 1 },
      triggers: [{ id: "on-open-v1", workflow: "job", on: ["app.opened"] }],
    }),
    "utf8",
  );
  writeFileSync(
    join(dir, "workflows", "job.ts"),
    'export default workflow({ description: "Release v1 job", output: z.string() }, async () => "v1");\n',
    "utf8",
  );
  const v1 = await host.call(appPublish, { id: "gen-app", dir, expectedHead: null });
  expect(v1.generation).toBe(1);

  // Publish v2 -> generation 2 (`job.ts` returns "v2", trigger T2, compatible dataSchema v1).
  clock.advance(1_000);
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Gen v2</title>", "utf8");
  writeFileSync(
    join(dir, "app.json"),
    JSON.stringify({
      title: "Gen v2",
      dataSchema: { version: 1 },
      triggers: [{ id: "on-open-v2", workflow: "job", on: ["app.opened"] }],
    }),
    "utf8",
  );
  writeFileSync(
    join(dir, "workflows", "job.ts"),
    'export default workflow({ description: "Release v2 job", output: z.string() }, async () => "v2");\n',
    "utf8",
  );
  const v2 = await host.call(appPublish, { id: "gen-app", dir, expectedHead: v1.version });
  expect(v2.generation).toBe(2);

  // Stale trigger from generation 1 MUST be rejected and NEVER fire v2 code!
  expect(triggerEngine).toBeDefined();
  const staleOutcome = await triggerEngine!.dispatchOccurrence({
    appId: "gen-app",
    expectedGeneration: 1,
    triggerId: "on-open-v1",
    workflowName: "job",
    occurrence: "occ-stale-1",
    payload: {},
  });
  expect(staleOutcome).toEqual({ dispatched: false, reason: "stale-generation" });

  // Active generation 2 trigger dispatches ONCE; duplicate occurrence is deduplicated!
  const firstDispatch = await triggerEngine!.dispatchOccurrence({
    appId: "gen-app",
    expectedGeneration: 2,
    triggerId: "on-open-v2",
    workflowName: "job",
    occurrence: "occ-dup-1",
    payload: {},
  });
  expect(firstDispatch.dispatched).toBe(true);
  const dupDispatch = await triggerEngine!.dispatchOccurrence({
    appId: "gen-app",
    expectedGeneration: 2,
    triggerId: "on-open-v2",
    workflowName: "job",
    occurrence: "occ-dup-1",
    payload: {},
  });
  expect(dupDispatch).toEqual({ dispatched: false, reason: "duplicate-occurrence" });

  // Start a run on v2 (pinned to v2's digest/workflow), then immediately roll back to v1!
  const v2Started = await host.call(appWorkflowStart, { id: "gen-app", workflow: "job" });
  const proof = await host.call(appWorkflowProvenance, { runs: [v2Started.run, "run-unknown"] });
  expect(proof.entries).toEqual([{ ...v2Started, workflow: "job" }]);
  expect(v2Started.generation).toBe(2);
  expect(v2Started.digest).toBe(v2.version);

  const rolledBack = await host.call(appActivate, { id: "gen-app", version: v1.version });
  expect(rolledBack.generation).toBe(3);
  expect(rolledBack.version).toBe(v1.version);

  // Active generation 3 now has v1's exact trigger set and runs v1 code!
  const detailGen3 = await host.call(appGet, { id: "gen-app" });
  expect(detailGen3.generation).toBe(3);
  expect(detailGen3.triggers.map((t) => t.id)).toEqual(["on-open-v1"]);

  const v3Started = await host.call(appWorkflowStart, { id: "gen-app", workflow: "job" });
  for (const mismatch of [{ expectedGeneration: 1 }, { expectedHead: v2.version },
    { expectedWorkflowVersion: v2Started.workflowVersion }, { expectedWorkflowId: v2Started.workflowId }]) {
    await expect(host.call(appWorkflowStart, { id: "gen-app", workflow: "job", ...mismatch })).rejects.toThrow();
  }
  await expect(host.call(appWorkflowStart, { id: "gen-app", workflow: "constructor" })).rejects.toThrow();
  expect(v3Started.generation).toBe(3);
  expect(v3Started.digest).toBe(v1.version);

  // Wait for BOTH runs: v2's run stays pinned to "v2", gen 3's run returns restored "v1"!
  const v2Done = await host.call(workflowWait, { run: v2Started.run, timeoutMs: 10_000, includeResult: true });
  const v3Done = await host.call(workflowWait, { run: v3Started.run, timeoutMs: 10_000, includeResult: true });
  expect(v2Done.outcome).toMatchObject({ status: "done", result: "v2" });
  expect(v3Done.outcome).toMatchObject({ status: "done", result: "v1" });
});

test("incompatible dataSchema blocks app.activate rollback unless forceIncompatibleSchema is explicit", async () => {
  const { host } = await startAppsWorld();

  const dir1 = makeTempDir("niwa-apps-schema1-");
  writeFileSync(join(dir1, "index.html"), "<!doctype html><title>Schema v1</title>", "utf8");
  writeFileSync(join(dir1, "app.json"), JSON.stringify({ title: "Schema v1", dataSchema: { version: 1 } }), "utf8");
  const v1 = await host.call(appPublish, { id: "schema-app", dir: dir1 });

  const dir2 = makeTempDir("niwa-apps-schema2-");
  writeFileSync(join(dir2, "index.html"), "<!doctype html><title>Schema v2</title>", "utf8");
  writeFileSync(
    join(dir2, "app.json"),
    JSON.stringify({ title: "Schema v2", dataSchema: { version: 2, minCompatible: 2 } }),
    "utf8",
  );
  const v2 = await host.call(appPublish, { id: "schema-app", dir: dir2, allowIncompatibleSchema: true });
  expect(v2.version).not.toBe(v1.version);

  // Rollback from schema v2 (minCompatible: 2) to schema v1 is blocked by default!
  await expect(host.call(appActivate, { id: "schema-app", version: v1.version })).rejects.toMatchObject({
    code: "incompatible-schema",
  });

  // Explicit forceIncompatibleSchema permits the switch.
  const forced = await host.call(appActivate, {
    id: "schema-app",
    version: v1.version,
    forceIncompatibleSchema: true,
  });
  expect(forced.version).toBe(v1.version);
});

test("app.report sanitizes tokens/HTML and deduplicates identical errors within window", async () => {
  const { host } = await startAppsWorld();
  const v1 = await host.call(appPublish, { id: "reporter", html: "<!doctype html><title>Reporter</title>" });

  const first = await host.call(appReport, {
    id: "reporter",
    version: v1.version,
    kind: "error",
    code: "runtime",
    message: "Failed Bearer topsecret123 niwa_tok_leak999 <div>raw</div>",
    stack: "Error at ?token=abc123",
  });
  const second = await host.call(appReport, {
    id: "reporter",
    version: v1.version,
    kind: "error",
    code: "runtime",
    message: "Failed Bearer topsecret123 niwa_tok_leak999 <div>raw</div>",
    stack: "Error at ?token=abc123",
  });
  expect(second.id).toBe(first.id);
  expect(second.occurrences).toBe(2);

  const detail = await host.call(appGet, { id: "reporter", includeReports: true });
  expect(detail.reportsCount).toBe(1);
  expect(detail.reports?.[0]?.occurrences).toBe(2);
  expect(detail.reports?.[0]?.message).not.toContain("topsecret123");
  expect(detail.reports?.[0]?.message).not.toContain("niwa_tok_leak999");
  expect(detail.reports?.[0]?.message).not.toContain("<div>");
  expect(detail.reports?.[0]?.stack).not.toContain("abc123");
});

test("viewer retry keys survive concurrent direct calls and host restart without a second run", async () => {
  const home = await tempHome();
  const start = async () => {
    const host = createNiwa({ home: home.path });
    host.use(kv(), apps(), workflow());
    await host.serve();
    return host;
  };
  let host = await start();
  try {
    const dir = makeTempDir("niwa-app-retry-");
    mkdirSync(join(dir, "workflows"));
    writeFileSync(join(dir, "index.html"), "<h1>Retry</h1>");
    writeFileSync(join(dir, "workflows", "run.ts"),
      'export default workflow({description:"Test retry key",output:z.string()},async()=>"done");');
    const app = await host.call(appPublish, { id: "retry", dir, createOnly: true });
    const input = { id: "retry", workflow: "run", expectedHead: app.version, expectedGeneration: app.generation,
      viewerId: "alice", requestId: "request" };
    const [one, two] = await Promise.all([host.call(appWorkflowStart, input), host.call(appWorkflowStart, input)]);
    expect(two).toEqual(one);
    expect((await host.call(workflowWait, { run: one.run, timeoutMs: 10000 })).outcome?.status).toBe("done");
    await host.close();
    host = await start();
    expect(await host.call(appWorkflowStart, input)).toEqual(one);
    await expect(host.call(appWorkflowStart, { ...input, args: { changed: true } })).rejects.toThrow("different launch");
    const bob = await host.call(appWorkflowStart, { ...input, viewerId: "bob" });
    expect(bob.run).not.toBe(one.run);
    await host.call(workflowWait, { run: bob.run, timeoutMs: 10000 });
    await host.call(appRemove, { id: "retry" });
    await expect(host.call(appPublish, { id: "retry", dir, expectedHead: null, createOnly: true })).rejects.toThrow("reserved");
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 30000);

test("approval is pinned to the pending digest, active head and exact reviewed permission set", async () => {
  const { host } = await startAppsWorld();
  const input = { id: "approve-bound", html: "<h1>Pending</h1>", permissions: { actions: ["forge.pr.list"] } };
  const pub = await host.call(appPublish, { ...input, createOnly: true });
  await expect(host.call(appPublish, { ...input, expectedHead: null, createOnly: true })).rejects.toThrow("reserved");
  const pending = await host.call(appGet, { id: input.id, versions: true, versionDigest: pub.version });
  expect(pending.versions?.[0]?.pendingPermissions).toEqual(["forge.pr.list"]);
  const expectedCapabilities = pending.versions![0]!.capabilities!;
  expect(expectedCapabilities).toEqual({ state: true, files: true, workflows: false, sessions: false, requests: false });
  const decision = { id: input.id, version: pub.version, expectedHead: null, expectedPermissions: ["forge.pr.list"],
    expectedCapabilities, expectedAudience: null };
  const restricted = await host.call(appGet, { id: input.id, versions: true, viewerId: "employee" });
  expect(restricted.versions?.[0]?.capabilities).toBeUndefined();
  expect(restricted.versions?.[0]?.pendingPermissions).toBeUndefined();
  await expect(host.call(appApprove, { ...decision, expectedAudience: ["other"] })).rejects.toThrow("audience changed");
  await expect(host.call(appApprove, { ...decision, expectedPermissions: [] })).rejects.toThrow("permissions changed");
  await expect(host.call(appApprove, { ...decision, approve: false, expectedHead: pub.version })).rejects.toThrow("head conflict");
  const changed = await host.call(appPublish, { ...input, permissions: { ...input.permissions, files: false, workflows: true } });
  expect(changed.version).toBe(pub.version);
  await expect(host.call(appApprove, decision)).rejects.toThrow("capabilities changed");
  const current = { ...expectedCapabilities, files: false, workflows: true };
  expect((await host.call(appApprove, { ...decision, expectedCapabilities: current })).activated).toBe(true);
  expect((await host.call(appGet, { id: input.id })).policy.capabilities).toEqual(current);
  await expect(host.call(appApprove, { ...decision, approve: false, expectedHead: pub.version })).rejects.toThrow("awaiting approval");
});
