// Tests for `@niwa-labs/niwa-apps` surface source (`apps.rows`), glance slices (`apps.pinned`, `apps.errors`),
// keyed `affected()` invalidation, auth-before-count & `publicLine`/`model` redaction,
// and trusted `UI_MODULE` (`src/ui/index.tsx`).

import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { grant, principalOf, type ClientId } from "@niwa-labs/niwa/core";
import {
  GLANCE_SLICE,
  ItemSchema,
  SURFACE_SOURCE,
  UI_MODULE,
  type Audience,
  type ReadContext,
  type ResolvedScope,
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";
import { createNiwa, kv, plugin, tempHome, testClock } from "@niwa-labs/niwa/testing";

import {
  appPublish,
  appReport,
  apps,
  appsErrorsSlice,
  appsPinnedSlice,
  appsUiModule,
} from "../src/index.ts";
import type { AppSurfaceRow, SafeAppSurfaceRow } from "../src/surface.ts";
import appsUiBundle from "../src/ui/index.tsx";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const GLOBAL_SCOPE: ResolvedScope = { kind: "global" };

function makeAuth(opts: {
  readonly isOwner?: boolean;
  readonly audience?: Audience;
  readonly allowedActions?: readonly string[];
} = {}): ReadContext {
  const isOwner = opts.isOwner ?? true;
  const allowed = new Set(opts.allowedActions ?? []);
  return {
    caller: { kind: "client", id: "test-caller" as ClientId },
    principal: principalOf(isOwner ? "owner" : "client", isOwner ? "owner" : "no-apps-viewer"),
    grant: isOwner ? "unlimited" : grant([...allowed]),
    policy: "p-1",
    audience: opts.audience ?? "owner",
    scope: GLOBAL_SCOPE,
    isOwner,
    canCall: (action) => isOwner || allowed.has(action),
    canEmit: () => isOwner,
  };
}

function makeSliceCtx(auth: ReadContext): SliceContext {
  return { auth, scope: GLOBAL_SCOPE, audience: auth.audience, now: 1_700_000_000_000 };
}

test("apps offers SURFACE_SOURCE, GLANCE_SLICE, and UI_MODULE with keyed invalidation, auth-before-count, and publicLine redaction", async () => {
  const home = await tempHome();
  const clock = testClock(1_700_000_000_000);
  let takenSource: Source<string, AppSurfaceRow, SafeAppSurfaceRow> | undefined;
  const takenSlices: SliceSpec<SafeAppSurfaceRow>[] = [];
  const takenModules: UiModule[] = [];

  const host = createNiwa({ home: home.path, clock });
  host.use(
    kv(),
    apps(),
    plugin("surface", (api) => {
      for (const offer of api.offers(SURFACE_SOURCE)) {
        if (offer.value.id === "apps.rows") {
          takenSource = offer.value as Source<string, AppSurfaceRow, SafeAppSurfaceRow>;
        }
      }
      for (const offer of api.offers(GLANCE_SLICE)) {
        takenSlices.push(offer.value as SliceSpec<SafeAppSurfaceRow>);
      }
      for (const offer of api.offers(UI_MODULE)) {
        takenModules.push(offer.value);
      }
    }),
  );
  await host.serve();
  cleanups.push(async () => {
    await host.close();
    await home.cleanup();
  });

  expect(takenSource).toBeDefined();
  expect(takenSlices.map((s) => s.id).sort()).toEqual(["apps.errors", "apps.pinned"]);
  expect(takenModules.map((m) => m.id)).toEqual(["apps"]);

  // Publish two apps: one pinned with an error, one unpinned clean.
  const pinned = await host.call(appPublish, {
    id: "daily-board",
    html: "<!doctype html><title>Private Daily Board</title>",
    pinned: true,
  });
  await host.call(appPublish, {
    id: "other-app",
    html: "<!doctype html><title>Other App</title>",
    pinned: false,
  });
  await host.call(appReport, {
    id: "daily-board",
    version: pinned.version,
    kind: "error",
    message: "Sensitive crash detail",
  });

  // 1. Keyed invalidation: commit touching `daily-board` invalidates ONLY `daily-board` (NOT `other-app`).
  const changes = takenSource!.affected({
    seq: 10,
    records: [{ id: 10, type: "app.reported", data: { id: "daily-board" }, at: clock.now() } as never],
  });
  expect(changes).toEqual([{ kind: "keys", keys: ["daily-board"] }]);

  // 2. O(K) keyed lookup fetches only requested app ids.
  const snap = await takenSource!.lookup!(["daily-board"], { seq: 10, at: clock.now() });
  expect(snap.rows.map((r) => r.id)).toEqual(["daily-board"]);
  const row = snap.rows[0]!;
  expect(row.pinned).toBe(true);
  expect(row.reportsCount).toBe(1);
  expect(row.latestError?.message).toBe("Sensitive crash detail");

  // 3. Owner sees full title + error message; slices project valid canonical Items!
  const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
  const ownerSafe = takenSource!.visible(ownerAuth, row);
  expect(ownerSafe).not.toBeNull();
  expect(ownerSafe!.title).toBe("Private Daily Board");
  expect(ownerSafe!.latestErrorMessage).toBe("Sensitive crash detail");

  const ownerCtx = makeSliceCtx(ownerAuth);
  expect(appsPinnedSlice.select?.(ownerSafe!, ownerCtx)).toBe(true);
  const pinnedItem = appsPinnedSlice.project(ownerSafe!, ownerCtx);
  expect(pinnedItem).not.toBeNull();
  expect(ItemSchema.safeParse(pinnedItem).success).toBe(true);
  expect(pinnedItem!.title).toBe("Private Daily Board");
  expect(pinnedItem!.slice).toBe("apps.pinned");

  expect(appsErrorsSlice.select?.(ownerSafe!, ownerCtx)).toBe(true);
  const errItem = appsErrorsSlice.project(ownerSafe!, ownerCtx);
  expect(errItem).not.toBeNull();
  expect(ItemSchema.safeParse(errItem).success).toBe(true);
  expect(errItem!.title).toContain("Sensitive crash detail");
  expect(errItem!.slice).toBe("apps.errors");

  // 4. `publicLine` and `model` audiences redact private titles & raw error messages to app id!
  for (const audience of ["publicLine", "model"] as const) {
    const safe = takenSource!.visible(makeAuth({ isOwner: true, audience }), row);
    expect(safe).not.toBeNull();
    expect(safe!.title).toBe("daily-board");
    expect(safe!.latestErrorMessage).toBeUndefined();
    const serialized = JSON.stringify(appsErrorsSlice.project(safe!, makeSliceCtx(ownerAuth)));
    expect(serialized).not.toContain("Private Daily Board");
    expect(serialized).not.toContain("Sensitive crash detail");
  }

  // 5. Unprivileged viewer without `app.list` / `app.get` receives `null` (auth-before-count!).
  const unprivAuth = makeAuth({ isOwner: false, audience: "delegate", allowedActions: [] });
  expect(takenSource!.visible(unprivAuth, row)).toBeNull();

  await host.call(appPublish, {
    id: "owner-app",
    title: "Owner-only result",
    html: "<h1>Owner's results</h1>",
    pinned: true,
    ownerOnly: true,
  });
  const { rows } = await takenSource!.lookup!(["owner-app"], { seq: 11, at: clock.now() });
  const privateRow = rows[0]!;
  const appReader = makeAuth({ isOwner: false, audience: "delegate", allowedActions: ["app.get", "app.list"] });
  expect(takenSource!.visible(appReader, privateRow)).toBeNull();
  expect(takenSource!.visible(makeAuth({ audience: "model" }), privateRow)).toBeNull();
  expect(takenSource!.visible(ownerAuth, privateRow)?.title).toBe("Owner-only result");
  expect(takenSource!.visible(appReader, row)?.title).toBe("Private Daily Board");
});

test("appsUiModule manifest matches src/ui/index.tsx screens, owns 'app', and builds cleanly for browser ESM", async () => {
  expect(appsUiModule.id).toBe("apps");
  expect(existsSync(appsUiModule.entry)).toBe(true);

  const manifestScreenIds = appsUiModule.screens.map((s) => s.id).sort();
  const bundleScreenIds = Object.keys(appsUiBundle.screens).sort();
  expect(bundleScreenIds).toEqual(manifestScreenIds);
  expect(manifestScreenIds).toEqual(["apps.gallery", "apps.record", "apps.view"]);

  const viewScreen = appsUiModule.screens.find((s) => s.id === "apps.view");
  expect(viewScreen?.owns).toBe("app");
  expect(appsUiModule.records?.map((r) => r.recordType)).toEqual([
    "app.published",
    "app.activated",
    "app.approved",
    "app.reported",
  ]);

  // Verify browser ESM build succeeds with only Cockpit shared externals (zero zod/core bundled).
  const built = await Bun.build({
    entrypoints: [appsUiModule.entry],
    target: "browser",
    format: "esm",
    external: ["react", "react-dom", "react/jsx-runtime", "@niwa-labs/niwa/ui", "@niwa-labs/niwa/ui-kit"],
    throw: false,
  });
  expect(built.success, built.logs.map((l) => l.message).join("\n")).toBe(true);
  const code = await built.outputs[0]!.text();
  expect(code).not.toContain("@niwa-labs/cockpit-sdk");
  expect(code.length).toBeLessThan(80_000);
});
