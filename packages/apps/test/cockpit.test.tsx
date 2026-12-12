/**
 * Tests for the `@niwa-labs/apps` Cockpit module:
 * - Host `COCKPIT_MODULE` catalog offering & browser-target ESM bundle compilation
 * - Plugin registration, routes, reserved-path safety, entity registration, and slots
 * - Journal `record.view` renderers (`app.published`, `app.activated`, `app.reported`)
 * - Live refresh match rules for gallery & per-app frame views
 * - Live `app.opened` auto-open listener (fresh records only, backlog replay ignored)
 * - Bidirectional `postMessage`, theme, path, URL, gallery filter, and home tile logic
 */

import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  CORE_SLOTS,
  EntityLink,
  PageLink,
  assembleRegistry,
  createRecordStream,
  createViewer,
  definePlugin,
  isCockpitPlugin,
  isReserved,
  matchPath,
  matchRecord,
  runSetup,
  type CockpitRegistry,
  type HostClient,
  type StoredRecord,
} from "@niwa-labs/cockpit-sdk";
import { actionName } from "@niwa-labs/core";
import { createNiwa, kv, tempHome, workflow } from "@niwa-labs/testing";

import appsCockpit from "../src/cockpit/index.tsx";
import { FramePage } from "../src/cockpit/frame.tsx";
import {
  APP_FRAME_REFRESH_TYPES,
  APP_LIST_REFRESH_TYPES,
  appCockpitHref,
  appIframeSrc,
  appStandaloneHref,
  detectCockpitTheme,
  filterApps,
  formatBytes,
  parseAppBridgeMessage,
  parseAppOpenedTarget,
  pathSyncMessage,
  pluralRu,
  recordAppId,
  sanitizeAppPath,
  selectHomeApps,
  shortVersion,
  themeSyncMessage,
} from "../src/cockpit/protocol.ts";
import {
  AppActivatedRecordView,
  AppPublishedRecordView,
  AppReportedRecordView,
} from "../src/cockpit/records-view.tsx";
import { attachAppAutoOpen } from "../src/cockpit/shell-hooks.tsx";
import { AppId, AppVersion, type AppSummary } from "../src/records.ts";
import { apps } from "../src/index.ts";

const V1 = AppVersion.parse("a".repeat(64));
const V2 = AppVersion.parse("b".repeat(64));

function stubHost(infoResult: { actions: readonly string[]; seq?: number } = { actions: [], seq: 0 }): HostClient {
  return {
    call: (async () => {
      throw new Error("unexpected host.call in test");
    }) as HostClient["call"],
    info: async () => ({ ...infoResult }),
    records: {
      read: async () => [],
      async *since() {
        // idle stream
      },
    },
  };
}

function makeRecord(seq: number, type: string, data: unknown, at = 1_700_000_000_000 + seq * 1000): StoredRecord {
  return {
    id: `rec-${seq}` as StoredRecord["id"],
    seq: seq as StoredRecord["seq"],
    stream: "apps" as StoredRecord["stream"],
    type: type as StoredRecord["type"],
    schema: 1,
    root: `rec-${seq}` as StoredRecord["root"],
    cause: null,
    at: at as StoredRecord["at"],
    actor: { kind: "host" },
    data,
  };
}

function sampleSummary(overrides: Partial<AppSummary> = {}): AppSummary {
  return {
    id: AppId.parse("todo-board"),
    title: "Todo Board",
    description: "Interactive board over commitments",
    icon: "📋",
    entry: "index.html",
    version: V2,
    head: V2,
    url: "/a/todo-board/",
    cockpitPath: "/apps/todo-board",
    author: "s-author123456",
    pinned: true,
    removed: false,
    workflowsCount: 2,
    versionsCount: 2,
    reportsCount: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    ...overrides,
  };
}

async function setupRegistry(
  actions: readonly string[] = ["app.list", "app.publish", "app.activate", "app.remove", "session.send"],
): Promise<CockpitRegistry> {
  const host = stubHost({ actions, seq: 0 });
  const stream = createRecordStream(host);
  const viewer = createViewer({ id: "web", owner: true, actions });

  const sessionsStub = definePlugin({
    id: "sessions",
    setup(ctx) {
      ctx.entities.register("session", {
        label: "Сессия",
        prefix: "s",
        href: (id) => `/sessions/${encodeURIComponent(id)}`,
      });
    },
  });
  const workflowStub = definePlugin({
    id: "workflow",
    setup(ctx) {
      ctx.entities.register("run", {
        label: "Запуск",
        prefix: "run",
        href: (id) => `/runs/${encodeURIComponent(id)}`,
      });
    },
  });

  const drafts = [];
  for (const mod of [sessionsStub, workflowStub, appsCockpit]) {
    const res = await runSetup(mod, { viewer, host, records: stream });
    if ("fault" in res) throw new Error(`setup failed for ${mod.id}: ${res.fault.message}`);
    drafts.push(res.draft);
  }
  const { registry, faults } = assembleRegistry(CORE_SLOTS, drafts);
  expect(faults).toEqual([]);
  return registry;
}

/** Collect all matching React elements and visible text leaves from a pure component tree. */
function inspectTree(node: ReactNode): {
  texts: string[];
  elements: Array<{ type: unknown; props: Record<string, unknown> }>;
} {
  const texts: string[] = [];
  const elements: Array<{ type: unknown; props: Record<string, unknown> }> = [];
  const visit = (current: ReactNode): void => {
    if (current === null || current === undefined || typeof current === "boolean") return;
    if (typeof current === "string" || typeof current === "number") {
      texts.push(String(current));
      return;
    }
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (isValidElement(current)) {
      const props = (current.props ?? {}) as Record<string, unknown>;
      elements.push({ type: current.type, props });
      // Recurse into local hook-free helpers while leaving SDK/ui-kit components intact for prop assertions.
      if (typeof current.type === "function" && current.type !== EntityLink && current.type !== PageLink) {
        const name = current.type.name;
        if (name === "RecordStamp" || name === "RecordFamily") {
          visit((current.type as (p: Record<string, unknown>) => ReactNode)(props));
          return;
        }
      }
      if ("children" in props) visit(props.children as ReactNode);
    }
  };
  visit(node);
  return { texts, elements };
}

// -----------------------------------------------------------------------------
// 1. Host catalog & browser bundle compilation

test("the plugin offers its cockpit module in the host catalog", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  try {
    niwa.use(kv());
    niwa.use(apps());
    niwa.use(workflow());
    await niwa.serve();
    const catalog = (await niwa.call(actionName("niwa.cockpit.catalog"), {})) as {
      modules: Array<{ id: string; plugin: string; entry: string }>;
    };
    expect(catalog.modules).toContainEqual(expect.objectContaining({ id: "apps", plugin: "apps" }));
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("the cockpit module compiles cleanly as a browser ESM bundle with Cockpit shared externals", async () => {
  const entry = fileURLToPath(new URL("../src/cockpit/index.tsx", import.meta.url));
  const shared = [
    "react",
    "react/jsx-runtime",
    "react/compiler-runtime",
    "react-dom",
    "react-dom/client",
    "@tanstack/react-query",
    "@niwa-labs/cockpit-sdk",
    "@niwa-labs/ui-kit",
    "zod",
    "zod/v4",
  ];
  const result = await Bun.build({
    throw: false,
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    external: shared,
    minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    jsx: { runtime: "automatic", importSource: "react", development: false },
  });
  expect(result.logs.filter((l) => l.level === "error")).toEqual([]);
  expect(result.success).toBe(true);
  expect(result.outputs.length).toBeGreaterThan(0);
});

// -----------------------------------------------------------------------------
// 2. Plugin registration, routes, reserved paths, entities, and slots

test("registers routes, nav icon, publish command, entity kind, record views, shell auto-open, and home tile", async () => {
  expect(isCockpitPlugin(appsCockpit)).toBe(true);
  expect(appsCockpit.id).toBe("apps");

  // Reserved-path safety: `/apps` and `/apps/$appId` are valid plugin routes while `/a` is reserved.
  expect(isReserved("/apps")).toBe(false);
  expect(isReserved("/apps/$appId")).toBe(false);
  expect(isReserved("/a/todo")).toBe(true);

  const registry = await setupRegistry();
  expect(registry.plugins).toContain("apps");

  // Routes & page commands
  const galleryRoute = registry.pages.find((p) => p.path === "/apps");
  const frameRoute = registry.pages.find((p) => p.path === "/apps/$appId");
  expect(galleryRoute).toBeDefined();
  expect(galleryRoute?.commandHeading).toBe(true);
  expect(galleryRoute?.nav?.label).toBe("Приложения");
  expect(galleryRoute?.nav?.group).toBe("workspace");
  expect(galleryRoute?.nav?.shortcuts).toBeDefined();
  expect(galleryRoute?.nav?.icon).toBeDefined();
  const Icon = galleryRoute!.nav!.icon!;
  expect(renderToStaticMarkup(<Icon className="size-4" />)).toContain("<svg");
  expect(Array.isArray(galleryRoute?.commands) ? galleryRoute.commands : []).toContainEqual(
    expect.objectContaining({ action: "app.publish" }),
  );

  expect(frameRoute).toBeDefined();
  expect(frameRoute?.nav).toBeUndefined();
  expect(matchPath("/apps/$appId", "/apps/pr-review")).toEqual({ appId: "pr-review" });
  expect(matchPath("/apps/$appId", "/apps/git.forge")).toEqual({ appId: "git.forge" });

  // Sidebar navigation
  expect(registry.nav).toContainEqual(expect.objectContaining({ path: "/apps", plugin: "apps" }));

  // Entity registration
  const appEntity = registry.entities.get("app");
  expect(appEntity).toBeDefined();
  expect(registry.entities.href({ kind: "app", id: "pr-review" })).toBe("/apps/pr-review");
  expect(registry.entities.href({ kind: "app", id: "git.forge" })).toBe("/apps/git.forge");

  // Slots
  expect(registry.slot("record.view").map((c) => c.key)).toEqual(
    expect.arrayContaining(["app.published", "app.activated", "app.reported"]),
  );
  expect(registry.slot("shell.status")).toContainEqual(
    expect.objectContaining({ plugin: "apps", key: "apps-auto-open" }),
  );
  expect(registry.slot("home.tile")).toContainEqual(
    expect.objectContaining({ plugin: "apps", key: "apps" }),
  );
});

test("omits home.tile contribution when viewer lacks app.list capability", async () => {
  const registry = await setupRegistry([]);
  expect(registry.nav.find(item => item.path === "/apps")?.shortcuts).toBeUndefined();
  expect(registry.slot("home.tile").find((c) => c.plugin === "apps")).toBeUndefined();
  expect(registry.slot("shell.status").find((c) => c.key === "apps-auto-open")).toBeDefined();
  expect(registry.slot("record.view").find((c) => c.key === "app.published")).toBeDefined();
});

// -----------------------------------------------------------------------------
// 3. Journal record.view renderers & invalid FramePage guard

test("record.view components render clickable app/author chips, short versions, notes, workflows, and errors", async () => {
  const registry = await setupRegistry();
  expect(registry.slot("record.view").find((c) => c.key === "app.published")?.component).toBe(AppPublishedRecordView);
  expect(registry.slot("record.view").find((c) => c.key === "app.activated")?.component).toBe(AppActivatedRecordView);
  expect(registry.slot("record.view").find((c) => c.key === "app.reported")?.component).toBe(AppReportedRecordView);

  // `app.published`
  const pubTree = inspectTree(
    AppPublishedRecordView({
      record: makeRecord(12, "app.published", {
        id: "todo-board",
        version: V2,
        previousVersion: V1,
        title: "Todo Board",
        note: "Added drag-and-drop",
        author: "s-author123456",
        workflows: { triage: "wf-1", sync: "wf-2" },
        entry: "index.html",
      }),
    }),
  );
  expect(pubTree.elements).toContainEqual(
    expect.objectContaining({
      type: EntityLink,
      props: expect.objectContaining({
        entity: { kind: "app", id: "todo-board" },
        label: "Todo Board (todo-board)",
      }),
    }),
  );
  expect(pubTree.elements).toContainEqual(
    expect.objectContaining({
      type: EntityLink,
      props: expect.objectContaining({
        entity: { kind: "session", id: "s-author123456" },
        short: true,
      }),
    }),
  );
  const pubText = pubTree.texts.join(" ");
  expect(pubText).toContain(`${V1.slice(0, 8)} → ${V2.slice(0, 8)}`);
  expect(pubText).toContain("2 сценария");
  expect(pubText).toContain("Added drag-and-drop");

  // `app.activated`
  const actTree = inspectTree(
    AppActivatedRecordView({
      record: makeRecord(13, "app.activated", {
        id: "todo-board",
        version: V1,
        previousVersion: V2,
      }),
    }),
  );
  expect(actTree.elements).toContainEqual(
    expect.objectContaining({
      type: EntityLink,
      props: expect.objectContaining({ entity: { kind: "app", id: "todo-board" } }),
    }),
  );
  expect(actTree.texts.join(" ")).toContain(`${V2.slice(0, 8)} → ${V1.slice(0, 8)}`);

  // `app.reported`
  const repTree = inspectTree(
    AppReportedRecordView({
      record: makeRecord(14, "app.reported", {
        id: "todo-board",
        version: V2,
        kind: "unhandledrejection",
        message: "Failed to fetch /api/call",
        source: "app.js",
        line: 42,
        col: 9,
      }),
    }),
  );
  expect(repTree.elements).toContainEqual(
    expect.objectContaining({
      type: EntityLink,
      props: expect.objectContaining({ entity: { kind: "app", id: "todo-board" } }),
    }),
  );
  const repText = repTree.texts.join(" ");
  expect(repText).toContain("unhandledrejection");
  expect(repText).toContain(V2.slice(0, 8));
  expect(repText).toContain("Failed to fetch /api/call");
  expect(repText).toContain("app.js:42:9");

  // Defensively survives malformed record data without throwing.
  expect(() => AppPublishedRecordView({ record: makeRecord(15, "app.published", null) })).not.toThrow();
  expect(() => AppActivatedRecordView({ record: makeRecord(16, "app.activated", "bad") })).not.toThrow();
  expect(() => AppReportedRecordView({ record: makeRecord(17, "app.reported", {}) })).not.toThrow();

  // FramePage rejects invalid `$appId` safely without mounting the iframe.
  const invalidTree = inspectTree(FramePage({ params: { appId: "../escape" }, search: {} }));
  expect(invalidTree.texts.join(" ")).toContain("Некорректный идентификатор приложения");
  expect(invalidTree.elements).toContainEqual(
    expect.objectContaining({
      type: PageLink,
      props: expect.objectContaining({ to: "/apps" }),
    }),
  );
});

// -----------------------------------------------------------------------------
// 4. Live refresh matching rules

test("gallery and per-app frame refresh rules match the expected app.* lifecycle records", () => {
  const listMatch = { types: APP_LIST_REFRESH_TYPES };
  for (const type of ["app.published", "app.activated", "app.removed", "app.reported"]) {
    expect(matchRecord(listMatch, makeRecord(1, type, { id: "todo" }))).toBe(true);
  }
  expect(matchRecord(listMatch, makeRecord(2, "app.opened", { id: "todo" }))).toBe(false);
  expect(matchRecord(listMatch, makeRecord(3, "session.turn-ended", { id: "s-1" }))).toBe(false);

  const frameMatch = {
    types: APP_FRAME_REFRESH_TYPES,
    where: (record: StoredRecord) => recordAppId(record.data) === "todo",
  };
  expect(matchRecord(frameMatch, makeRecord(4, "app.published", { id: "todo", version: V1 }))).toBe(true);
  expect(matchRecord(frameMatch, makeRecord(5, "app.reported", { id: "todo", version: V1 }))).toBe(true);
  expect(matchRecord(frameMatch, makeRecord(6, "app.published", { id: "other", version: V1 }))).toBe(false);
});

// -----------------------------------------------------------------------------
// 5. Auto-open listener (`shell.status`) — fresh records only, never replays history

test("auto-open listener ignores pre-mount history and backlog replay, navigates only on fresh app.opened", async () => {
  let resolveInfo!: (info: { actions: readonly string[]; seq: number }) => void;
  const infoPromise = new Promise<{ actions: readonly string[]; seq: number }>((resolve) => {
    resolveInfo = resolve;
  });

  const host: Pick<HostClient, "info"> = { info: () => infoPromise };
  const stream = createRecordStream(stubHost());
  // Pre-existing historical record before mount (seq 10).
  stream.ingest([makeRecord(10, "app.opened", { id: "old-app" })]);

  const navigated: string[] = [];
  const detach = attachAppAutoOpen({
    host,
    records: stream,
    navigator: {
      navigate: (to) => {
        navigated.push(to);
      },
    },
  });

  // Simulated async backlog delivery right after boot (seq 15 <= head seq 20).
  stream.ingest([makeRecord(15, "app.opened", { id: "backlog-app", path: "/old" })]);
  // Fresh record emitted right after boot while `host.info()` is still resolving (seq 21 > head seq 20).
  stream.ingest([makeRecord(21, "app.opened", { id: "todo-board", path: "/runs/latest" })]);
  expect(navigated).toEqual([]);

  // `host.info()` reports head seq = 20 at mount time.
  resolveInfo({ actions: [], seq: 20 });
  await Promise.resolve();
  await Promise.resolve();

  expect(navigated).toEqual(["/apps/todo-board?path=%2Fruns%2Flatest"]);

  // Another fresh `app.opened` without path navigates cleanly.
  stream.ingest([makeRecord(22, "app.opened", { id: "pr-review" })]);
  expect(navigated).toEqual(["/apps/todo-board?path=%2Fruns%2Flatest", "/apps/pr-review"]);

  // Malformed / traversal path in `app.opened` is ignored.
  stream.ingest([makeRecord(23, "app.opened", { id: "pr-review", path: "/../secret" })]);
  expect(navigated).toEqual(["/apps/todo-board?path=%2Fruns%2Flatest", "/apps/pr-review"]);

  // After detach, subsequent `app.opened` events do not navigate.
  detach();
  stream.ingest([makeRecord(24, "app.opened", { id: "after-unmount" })]);
  expect(navigated).toEqual(["/apps/todo-board?path=%2Fruns%2Flatest", "/apps/pr-review"]);
});

test("auto-open listener falls back to mountSeq when host.info() fails", async () => {
  const host: Pick<HostClient, "info"> = {
    info: async () => {
      throw new Error("offline");
    },
  };
  const stream = createRecordStream(stubHost());
  stream.ingest([makeRecord(5, "app.opened", { id: "pre-existing" })]);

  const navigated: string[] = [];
  const detach = attachAppAutoOpen({
    host,
    records: stream,
    navigator: { navigate: (to) => navigated.push(to) },
  });

  await Promise.resolve();
  await Promise.resolve();
  expect(navigated).toEqual([]);

  stream.ingest([makeRecord(6, "app.opened", { id: "live-app", path: "items/42" })]);
  expect(navigated).toEqual(["/apps/live-app?path=%2Fitems%2F42"]);
  detach();
});

// -----------------------------------------------------------------------------
// 6. Bidirectional postMessage, theme, path, URL, and gallery/home helpers

test("postMessage protocol matches @niwa-labs/web bridge.ts message shapes 100%", () => {
  // Parent -> App messages expected by `bridge.ts:1123-1129`
  expect(themeSyncMessage("dark")).toEqual({ type: "niwa:theme", theme: "dark" });
  expect(themeSyncMessage("light")).toEqual({ type: "niwa:theme", theme: "light" });
  expect(pathSyncMessage("/settings")).toEqual({ type: "niwa:path", path: "/settings" });
  expect(pathSyncMessage(undefined)).toEqual({ type: "niwa:path", path: "/" });

  const resolve = (ref: { kind: string; id: string }) =>
    ref.kind === "session"
      ? `/sessions/${encodeURIComponent(ref.id)}`
      : ref.kind === "run"
        ? `/runs/${encodeURIComponent(ref.id)}`
        : undefined;

  // `bridge.ts:1144` niwa:ready
  expect(parseAppBridgeMessage({ type: "niwa:ready", app: { id: "todo", version: V1 } }, "todo", resolve)).toEqual({
    kind: "ready",
    appId: "todo",
    version: V1,
  });
  expect(parseAppBridgeMessage({ type: "niwa:ready", app: { id: "other", version: V1 } }, "todo", resolve)).toBeUndefined();

  // `bridge.ts:1163` niwa.ui.navigate -> niwa:path
  expect(parseAppBridgeMessage({ type: "niwa:path", appId: "todo", path: "/board/1" }, "todo", resolve)).toEqual({
    kind: "path",
    appId: "todo",
    path: "/board/1",
  });
  expect(parseAppBridgeMessage({ type: "niwa:navigate", path: "items" }, "todo", resolve)).toEqual({
    kind: "path",
    path: "/items",
  });
  // Rejects mismatched appId & path traversal
  expect(parseAppBridgeMessage({ type: "niwa:path", appId: "other", path: "/ok" }, "todo", resolve)).toBeUndefined();
  expect(parseAppBridgeMessage({ type: "niwa:path", appId: "todo", path: "/../etc" }, "todo", resolve)).toBeUndefined();

  // `bridge.ts:1180` niwa.ui.openApp -> niwa:open target="app"
  expect(
    parseAppBridgeMessage(
      { type: "niwa:open", target: "app", id: "pr-review", path: "/pr/12", href: "/apps/pr-review?path=%2Fpr%2F12" },
      "todo",
      resolve,
    ),
  ).toEqual({
    kind: "open",
    target: "app",
    id: "pr-review",
    path: "/pr/12",
    href: "/apps/pr-review?path=%2Fpr%2F12",
  });

  // `bridge.ts:1190` niwa.ui.openSession -> niwa:open target="session"
  expect(
    parseAppBridgeMessage(
      { type: "niwa:open", target: "session", id: "s-abc", href: "/sessions/s-abc" },
      "todo",
      resolve,
    ),
  ).toEqual({
    kind: "open",
    target: "session",
    id: "s-abc",
    href: "/sessions/s-abc",
  });

  // `bridge.ts:1199` niwa.ui.openRun -> niwa:open target="run"
  expect(
    parseAppBridgeMessage(
      { type: "niwa:open", target: "run", id: "run-99", href: "/runs/run-99" },
      "todo",
      resolve,
    ),
  ).toEqual({
    kind: "open",
    target: "run",
    id: "run-99",
    href: "/runs/run-99",
  });

  // Shorthand message types
  expect(parseAppBridgeMessage({ type: "niwa:openApp", id: "pr-review", path: "diff" }, "todo", resolve)).toEqual({
    kind: "open",
    target: "app",
    id: "pr-review",
    path: "/diff",
    href: "/apps/pr-review?path=%2Fdiff",
  });
  expect(parseAppBridgeMessage({ type: "niwa:openSession", id: "s-42" }, "todo", resolve)).toEqual({
    kind: "open",
    target: "session",
    id: "s-42",
    href: "/sessions/s-42",
  });
  expect(parseAppBridgeMessage({ type: "niwa:openRun", id: "run-7" }, "todo", resolve)).toEqual({
    kind: "open",
    target: "run",
    id: "run-7",
    href: "/runs/run-7",
  });

  // Rejects unsafe fallback hrefs (protocol-relative, /api, /a)
  expect(parseAppBridgeMessage({ type: "niwa:open", href: "//evil.example/x" }, "todo", resolve)).toBeUndefined();
  expect(parseAppBridgeMessage({ type: "niwa:open", href: "/api/call" }, "todo", resolve)).toBeUndefined();
  expect(parseAppBridgeMessage({ type: "niwa:open", href: "/a/other/" }, "todo", resolve)).toBeUndefined();
  expect(parseAppBridgeMessage({ type: "niwa:open", href: "/journal" }, "todo", resolve)).toEqual({
    kind: "openHref",
    href: "/journal",
  });

  // `bridge.ts:1222` niwa:version
  expect(parseAppBridgeMessage({ type: "niwa:version", appId: "todo", version: V2 }, "todo", resolve)).toEqual({
    kind: "version",
    appId: "todo",
    version: V2,
  });
  expect(parseAppBridgeMessage({ type: "niwa:version", appId: "todo", version: "not-a-hash" }, "todo", resolve)).toBeUndefined();
});

test("URL, theme, path sanitization, gallery filtering, and home tile selection handle edge cases", () => {
  expect(sanitizeAppPath("settings")).toBe("/settings");
  expect(sanitizeAppPath("/")).toBe("/");
  expect(sanitizeAppPath("  /runs/1?tab=logs  ")).toBe("/runs/1?tab=logs");
  expect(sanitizeAppPath("/../escape")).toBeUndefined();
  expect(sanitizeAppPath("/bad\npath")).toBeUndefined();
  expect(sanitizeAppPath("/bad\\path")).toBeUndefined();

  expect(appCockpitHref("todo")).toBe("/apps/todo");
  expect(appCockpitHref("todo", "/")).toBe("/apps/todo");
  expect(appCockpitHref("todo", "/settings")).toBe("/apps/todo?path=%2Fsettings");

  expect(appIframeSrc("todo", V1)).toBe(`/a/todo/${V1}/`);
  expect(appIframeSrc("todo", V1, "/settings")).toBe(`/a/todo/${V1}/?path=%2Fsettings`);
  expect(appStandaloneHref("todo")).toBe("/a/todo/");
  expect(appStandaloneHref("todo", V1, "/x")).toBe(`/a/todo/${V1}/?path=%2Fx`);

  expect(shortVersion(V1)).toBe("aaaaaaaa");
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(2048)).toBe("2 KB");
  expect(formatBytes(1_572_864)).toBe("1.5 MB");
  expect(pluralRu(1, "версия", "версии", "версий")).toBe("1 версия");
  expect(pluralRu(3, "версия", "версии", "версий")).toBe("3 версии");
  expect(pluralRu(11, "версия", "версии", "версий")).toBe("11 версий");

  // Theme detection precedence matches `bridge.ts`
  const makeEl = (attr: string | null, classes: string[]) => ({
    getAttribute: (name: string) => (name === "data-theme" ? attr : null),
    classList: { contains: (token: string) => classes.includes(token) } as DOMTokenList,
  });
  expect(detectCockpitTheme(makeEl("light", ["dark"]), null)).toBe("light");
  expect(detectCockpitTheme(makeEl(null, ["dark"]), null)).toBe("dark");
  expect(detectCockpitTheme(makeEl(null, ["light"]), null)).toBe("light");
  expect(
    detectCockpitTheme(makeEl(null, []), {
      matchMedia: () => ({ matches: true }) as MediaQueryList,
    }),
  ).toBe("dark");
  expect(detectCockpitTheme(makeEl(null, []), null)).toBe("light");

  // `parseAppOpenedTarget`
  expect(parseAppOpenedTarget(makeRecord(1, "app.opened", { id: "todo", path: "/a/b" }))).toBe(
    "/apps/todo?path=%2Fa%2Fb",
  );
  expect(parseAppOpenedTarget(makeRecord(2, "app.published", { id: "todo" }))).toBeUndefined();
  expect(parseAppOpenedTarget(makeRecord(3, "app.opened", { id: "INVALID_ID" }))).toBeUndefined();

  // `filterApps` & `selectHomeApps`
  const pinnedApp = sampleSummary({ id: AppId.parse("todo"), title: "Todo Board", pinned: true, author: "s-one" });
  const regularApp = sampleSummary({
    id: AppId.parse("review"),
    title: "PR Review",
    description: "Forge reviewer",
    pinned: false,
    author: "s-two",
  });
  const list = [pinnedApp, regularApp];
  expect(filterApps(list, "all", "").map((a) => a.id)).toEqual([AppId.parse("todo"), AppId.parse("review")]);
  expect(filterApps(list, "pinned", "").map((a) => a.id)).toEqual([AppId.parse("todo")]);
  expect(filterApps(list, "all", "forge").map((a) => a.id)).toEqual([AppId.parse("review")]);
  expect(filterApps(list, "all", "s-one").map((a) => a.id)).toEqual([AppId.parse("todo")]);

  expect(selectHomeApps(list)).toEqual({ pinnedOnly: true, items: [pinnedApp] });
  expect(selectHomeApps([regularApp])).toEqual({ pinnedOnly: false, items: [regularApp] });
  expect(selectHomeApps([])).toEqual({ pinnedOnly: false, items: [] });
});
