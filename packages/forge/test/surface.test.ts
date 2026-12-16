// Surface sources, keyed single-PR invalidation, glance slices, auth/redaction, and UI module for forge.

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { afterEach, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { grant, principalOf, type ClientId } from "@niwa-labs/niwa/core";
import { plugin, type PluginDb } from "@niwa-labs/niwa/plugin";
import {
  GLANCE_SLICE,
  ItemSchema,
  SURFACE_SOURCE,
  UI_MODULE,
  formatTarget,
  type Audience,
  type Change,
  type ReadContext,
  type ResolvedScope,
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import {
  FORGE_MIGRATIONS,
  forgeMergesTable,
  forgePrPipelinesTable,
  forgePrsTable,
} from "../src/db.ts";
import {
  forgePrMerge,
  forgeRepoSync,
  forgeRepoWatch,
} from "../src/index.ts";
import {
  ForgePollNotifier,
  createForgeSurface,
  forgePrKey,
  parseForgePrKey,
  type ForgePollRow,
  type ForgePrKey,
  type ForgePrRow,
} from "../src/surface.ts";
import forgeUiModule from "../src/ui/index.tsx";
import { sha } from "./fake-gitlab.ts";
import { BILLING, HOST, forgeHost, openMr, type ForgeHost } from "./support.ts";

const REPO = `${HOST}/${BILLING.path}`;
const GLOBAL_SCOPE: ResolvedScope = { kind: "global" };

const hosts: ForgeHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});

function makeAuth(opts: {
  readonly isOwner?: boolean;
  readonly audience?: Audience;
  readonly allowedActions?: readonly string[];
} = {}): ReadContext {
  const isOwner = opts.isOwner ?? true;
  const allowed = new Set(opts.allowedActions ?? []);
  return {
    caller: { kind: "client", id: "test-caller" as ClientId },
    principal: principalOf(isOwner ? "owner" : "session", isOwner ? "owner" : "guest"),
    grant: isOwner ? "unlimited" : grant([...allowed]),
    policy: "p-1",
    audience: opts.audience ?? "owner",
    scope: GLOBAL_SCOPE,
    isOwner,
    canCall: (action) => isOwner || allowed.has(action),
    canEmit: () => isOwner,
  };
}

function makeSliceCtx(auth: ReadContext, now = Date.now()): SliceContext {
  return { auth, scope: auth.scope, audience: auth.audience, now };
}

interface CapturedSurface {
  readonly sources: Map<string, Source<any, any, any>>;
  readonly slices: Map<string, SliceSpec<any>>;
  readonly uiModules: UiModule[];
}

function surfaceCapture(): { plugin: ReturnType<typeof plugin>; captured: CapturedSurface } {
  const captured: CapturedSurface = {
    sources: new Map(),
    slices: new Map(),
    uiModules: [],
  };
  const probe = plugin("surface", (api) => {
    for (const offer of api.offers(SURFACE_SOURCE)) captured.sources.set(offer.value.id, offer.value);
    for (const offer of api.offers(GLANCE_SLICE)) captured.slices.set(offer.value.id, offer.value);
    for (const offer of api.offers(UI_MODULE)) captured.uiModules.push(offer.value);
  });
  return { plugin: probe, captured };
}

test("forge offers sources, all 5 slices, and a valid UI_MODULE owning entity kind pr", async () => {
  const { plugin: probe, captured } = surfaceCapture();
  const host = await forgeHost({ after: [probe] });
  hosts.push(host);

  expect([...captured.sources.keys()].sort()).toEqual(["forge.poll", "forge.prs"]);
  expect([...captured.slices.keys()].sort()).toEqual([
    "forge.ci",
    "forge.merge",
    "forge.poll",
    "forge.prs",
    "forge.reviews",
  ]);

  expect(captured.uiModules).toHaveLength(1);
  const ui = captured.uiModules[0]!;
  expect(ui.id).toBe("forge");
  expect(existsSync(ui.entry)).toBe(true);
  const prScreen = ui.screens.find((s) => s.id === "forge.pr");
  expect(prScreen?.owns).toBe("pr");
  expect(prScreen?.layouts).toEqual(["full", "pane", "card"]);
  expect(forgeUiModule.id).toBe("forge");
  expect(Object.keys(forgeUiModule.screens).sort()).toEqual(["forge.pr", "forge.prs"]);
});

test("single-PR keyed invalidation: updating PR 999 only dirties and looks up PR 999 without re-reading PR 412", async () => {
  const { plugin: probe, captured } = surfaceCapture();
  const host = await forgeHost({ after: [probe] });
  hosts.push(host);

  await host.niwa.call(forgeRepoWatch, { repo: BILLING });
  const mr412 = openMr(host, 412, "pr412-v1");
  mr412.title = "Stable PR 412";
  const mr999 = openMr(host, 999, "pr999-v1");
  mr999.title = "Active PR 999";
  await host.niwa.call(forgeRepoSync, { repo: BILLING });

  const prsSource = captured.sources.get("forge.prs") as Source<ForgePrKey, ForgePrRow, ForgePrRow>;
  expect(prsSource).toBeDefined();

  // Initial snapshot contains both PR 412 and PR 999.
  const beforeRecords = await host.records();
  const seqBefore = Number(beforeRecords.at(-1)?.seq ?? 0);
  const initialSnap = await prsSource.snapshot("default", { seq: seqBefore, at: 1_700_000_000_000 });
  const initialKeys = initialSnap.rows.map((r) => prsSource.key(r)).sort();
  expect(initialKeys).toEqual([forgePrKey(REPO, 412), forgePrKey(REPO, 999)]);
  expect(parseForgePrKey(forgePrKey(REPO, 999))).toEqual({
    host: HOST,
    path: BILLING.path,
    repo: REPO,
    number: 999,
  });

  // Update ONLY PR 999 (head + title + failing pipeline). Leave PR 412 completely untouched.
  mr999.sha = sha("pr999-v2");
  mr999.title = "Active PR 999 updated";
  host.server.pipeline(host.billing, {
    sha: sha("pr999-v2"),
    ref: "refs/merge-requests/999/head",
    source: "merge_request_event",
    status: "failed",
  });
  await host.niwa.call(forgeRepoSync, { repo: BILLING });

  const afterRecords = await host.records();
  const delta = afterRecords.filter((r) => Number(r.seq) > seqBefore);
  expect(delta.length).toBeGreaterThan(0);

  // affected(commit) MUST return keyed invalidation ONLY for PR 999 — NEVER reset and NEVER PR 412.
  const changes = prsSource.affected({
    records: delta,
    seq: Number(afterRecords.at(-1)!.seq),
  });
  expect(changes).toEqual([{ kind: "keys", keys: [forgePrKey(REPO, 999)] }]);

  // lookup(dirtyKeys, at) MUST query and return ONLY PR 999 (never re-reading PR 412).
  const dirtyKeys = changes.flatMap((c) => (c.kind === "keys" ? c.keys : []));
  const lookedUp = await prsSource.lookup(dirtyKeys, {
    seq: Number(afterRecords.at(-1)!.seq),
    at: 1_700_000_005_000,
  });

  expect(lookedUp.rows).toHaveLength(1);
  expect(lookedUp.rows[0]?.number).toBe(999);
  expect(lookedUp.rows[0]?.title).toBe("Active PR 999 updated");
  expect(lookedUp.rows[0]?.head).toBe(sha("pr999-v2"));
  expect(lookedUp.rows[0]?.checks).toBe("red");
  expect(lookedUp.rows.some((r) => r.number === 412)).toBe(false);

  // Also verify unrelated non-PR pipeline commit produces zero invalidations.
  const unrelatedChanges = prsSource.affected({
    records: [
      {
        id: "r-branch-pipe",
        seq: 9999,
        type: "forge.pipeline",
        stream: "default",
        at: 1_700_000_006_000,
        actor: { kind: "host" },
        data: {
          repo: { ...BILLING, projectId: 42 },
          pipeline: 777,
          kind: "branch",
          ref: "main",
          sourceSha: sha("main-1"),
          state: "success",
          source: { kind: "observed", version: 1 },
        },
      } as any,
    ],
    seq: 9999,
  });
  expect(unrelatedChanges).toEqual([]);
});

test("lookup SQL proof: looking up PR 999 executes only PR-999-scoped queries and never reads PR 412", async () => {
  const raw = new Database(":memory:");
  try {
    for (const m of FORGE_MIGRATIONS) {
      if (m.sql !== undefined) raw.exec(m.sql);
    }
    const client = drizzle(raw);

    // Seed PR 412 and PR 999 with pipelines and armed merges.
    for (const num of [412, 999]) {
      client
        .insert(forgePrsTable)
        .values({
          host: HOST,
          projectId: 42,
          number: num,
          path: BILLING.path,
          state: "open",
          title: `PR ${String(num)}`,
          branch: `branch-${String(num)}`,
          base: "main",
          draft: 0,
          author: "dev",
          head: sha(`head-${String(num)}`),
          checks: num === 999 ? "red" : "green",
          changedSeq: num,
          opens: 1,
          closes: 0,
          headVersion: 1,
          fieldsVersion: 1,
          checksVersion: 1,
          checksHead: sha(`head-${String(num)}`),
        })
        .run();
      client
        .insert(forgePrPipelinesTable)
        .values({
          host: HOST,
          projectId: 42,
          prNumber: num,
          pipeline: num * 10,
          kind: "head",
          state: num === 999 ? "failed" : "success",
          sourceSha: sha(`head-${String(num)}`),
          targetSha: null,
          mergeSha: null,
        })
        .run();
      client
        .insert(forgeMergesTable)
        .values({
          mergeKey: JSON.stringify([HOST, 42, num]),
          host: HOST,
          path: BILLING.path,
          projectId: 42,
          prNumber: num,
          phase: "armed",
          operation: `op-${String(num)}`,
          basedOn: null,
          mode: "auto-merge",
          externalId: `${REPO}!${String(num)}`,
          expectHead: sha(`head-${String(num)}`),
          method: "squash",
          whenMode: "pipeline",
        })
        .run();
    }

    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const origPrepare = raw.prepare.bind(raw);
    const origQuery = raw.query.bind(raw);
    const wrapStmt = (sqlText: string, stmt: any) => {
      for (const method of ["all", "get", "values"] as const) {
        if (typeof stmt[method] === "function") {
          const orig = stmt[method].bind(stmt);
          stmt[method] = (...params: unknown[]) => {
            executed.push({ sql: sqlText, params });
            return orig(...params);
          };
        }
      }
      return stmt;
    };
    raw.prepare = ((sqlText: string) => wrapStmt(sqlText, origPrepare(sqlText))) as typeof raw.prepare;
    raw.query = ((sqlText: string) => wrapStmt(sqlText, origQuery(sqlText))) as typeof raw.query;

    const fakeDb = { open: true, client } as unknown as PluginDb;
    const { prsSource } = createForgeSurface({
      db: fakeDb,
      statuses: new Map(),
      pollNotifier: new ForgePollNotifier(),
    });

    const batch = await prsSource.lookup([forgePrKey(REPO, 999)], { seq: 1000, at: 1_700_000_000_000 });
    expect(batch.rows.map((r) => r.number)).toEqual([999]);
    expect(batch.rows[0]?.pipelines.map((p) => p.pipeline)).toEqual([9990]);
    expect(batch.rows[0]?.merge?.externalId).toBe(`${REPO}!999`);

    // Every SQL statement executed during lookup MUST have a WHERE clause targeting PR 999 and NEVER PR 412.
    expect(executed.length).toBeGreaterThan(0);
    for (const q of executed) {
      expect(q.sql.toLowerCase()).toContain("where");
      expect(q.params).toContain(999);
      expect(q.params).not.toContain(412);
    }
  } finally {
    raw.close();
  }
});

test("forge.prs, forge.ci, forge.reviews, forge.merge, and forge.poll slices project valid items and poll listen() fires", async () => {
  const { plugin: probe, captured } = surfaceCapture();
  const host = await forgeHost({ after: [probe] });
  hosts.push(host);

  const pollSource = captured.sources.get("forge.poll") as Source<string, ForgePollRow, ForgePollRow>;
  const pollEvents: Array<{ event: Change<string>; generation: number }> = [];
  const disposeListen = pollSource.listen!((event, generation) => {
    pollEvents.push({ event, generation });
  });

  try {
    const genBefore = pollSource.generation!();
    await host.niwa.call(forgeRepoWatch, { repo: BILLING });
    const mr = openMr(host, 7, "topic-1");
    mr.title = "Secret billing refactor";
    host.server.pipeline(host.billing, {
      sha: sha("topic-1"),
      ref: "refs/merge-requests/7/head",
      source: "merge_request_event",
      status: "failed",
    });
    host.server.event(host.billing, {
      action_name: "approved",
      target_type: "MergeRequest",
      target_iid: 7,
      author: { username: "reviewer1" },
    });
    host.server.event(host.billing, {
      action_name: "commented on",
      target_type: "Note",
      note: { id: 501, body: "Please double-check edge case", noteable_type: "MergeRequest", noteable_iid: 7, author: { username: "reviewer2" } },
    });

    await host.niwa.call(forgeRepoSync, { repo: BILLING });
    await host.niwa.call(forgePrMerge, {
      repo: BILLING,
      number: 7,
      expectHead: sha("topic-1"),
      method: "squash",
      when: "pipeline",
    });

    // listen() MUST have been notified when poller updated repo status!
    expect(pollSource.generation!()).toBeGreaterThan(genBefore);
    expect(pollEvents.some((e) => e.event.kind === "keys" && e.event.keys.includes(REPO))).toBe(true);

    const prsSource = captured.sources.get("forge.prs") as Source<ForgePrKey, ForgePrRow, ForgePrRow>;
    const snap = { seq: 100, at: 1_700_000_010_000 };
    const prBatch = await prsSource.snapshot("default", snap);
    const pollBatch = await pollSource.snapshot("default", snap);

    const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
    const ownerCtx = makeSliceCtx(ownerAuth, snap.at);

    const visiblePrs = prBatch.rows
      .map((r) => prsSource.visible(ownerAuth, r))
      .filter((r): r is ForgePrRow => r !== null);
    expect(visiblePrs).toHaveLength(1);

    // 1. forge.prs slice
    const prsSlice = captured.slices.get("forge.prs")!;
    const prItems = visiblePrs
      .filter((r) => (prsSlice.select ? prsSlice.select(r, ownerCtx) : true))
      .map((r) => prsSlice.project(r, ownerCtx))
      .filter((item): item is NonNullable<typeof item> => item !== null);
    expect(prItems).toHaveLength(1);
    expect(ItemSchema.safeParse(prItems[0]).success).toBe(true);
    expect(prItems[0]!.subject).toEqual({ kind: "pr", repo: REPO, number: 7 });
    expect(formatTarget(prItems[0]!.open)).toBe("niwa://entity/pr/gitlab.example.com%2Facme%2Fbilling/7");
    expect(prItems[0]!.title).toBe("Secret billing refactor");

    // 2. forge.ci slice
    const ciSlice = captured.slices.get("forge.ci")!;
    const ciItems = visiblePrs
      .filter((r) => (ciSlice.select ? ciSlice.select(r, ownerCtx) : true))
      .map((r) => ciSlice.project(r, ownerCtx))
      .filter((item): item is NonNullable<typeof item> => item !== null);
    expect(ciItems).toHaveLength(1);
    expect(ItemSchema.safeParse(ciItems[0]).success).toBe(true);
    expect(ciItems[0]!.severity).toBe("act");
    expect(formatTarget(ciItems[0]!.open)).toBe("niwa://entity/pr/gitlab.example.com%2Facme%2Fbilling/7?section=checks");

    // 3. forge.reviews slice
    const reviewsSlice = captured.slices.get("forge.reviews")!;
    const reviewItems = visiblePrs
      .filter((r) => (reviewsSlice.select ? reviewsSlice.select(r, ownerCtx) : true))
      .map((r) => reviewsSlice.project(r, ownerCtx))
      .filter((item): item is NonNullable<typeof item> => item !== null);
    expect(reviewItems).toHaveLength(1);
    expect(ItemSchema.safeParse(reviewItems[0]).success).toBe(true);
    expect(formatTarget(reviewItems[0]!.open)).toBe("niwa://entity/pr/gitlab.example.com%2Facme%2Fbilling/7?section=reviews");
    expect(reviewItems[0]!.subtitle).toContain("1 comments");
    expect(reviewItems[0]!.subtitle).toContain("1 approved");

    // 4. forge.merge slice
    const mergeSlice = captured.slices.get("forge.merge")!;
    const mergeItems = visiblePrs
      .filter((r) => (mergeSlice.select ? mergeSlice.select(r, ownerCtx) : true))
      .map((r) => mergeSlice.project(r, ownerCtx))
      .filter((item): item is NonNullable<typeof item> => item !== null);
    expect(mergeItems).toHaveLength(1);
    expect(ItemSchema.safeParse(mergeItems[0]).success).toBe(true);
    expect(formatTarget(mergeItems[0]!.open)).toBe("niwa://entity/pr/gitlab.example.com%2Facme%2Fbilling/7?section=merge");
    expect(mergeItems[0]!.subtitle).toContain("auto-merge");
    expect(mergeItems[0]!.subtitle).toContain(sha("topic-1").slice(0, 8));

    // 5. forge.poll slice
    const pollSlice = captured.slices.get("forge.poll")!;
    const visiblePolls = pollBatch.rows
      .map((r) => pollSource.visible(ownerAuth, r))
      .filter((r): r is ForgePollRow => r !== null);
    expect(visiblePolls).toHaveLength(1);
    expect(visiblePolls[0]?.lastOkAt).toBeDefined();
    const pollItems = visiblePolls
      .map((r) => pollSlice.project(r, ownerCtx))
      .filter((item): item is NonNullable<typeof item> => item !== null);
    expect(pollItems).toHaveLength(1);
    expect(ItemSchema.safeParse(pollItems[0]).success).toBe(true);
    expect(pollItems[0]!.title).toBe(REPO);

    // Authorization & publicLine redaction checks
    const deniedAuth = makeAuth({ isOwner: false, allowedActions: [] });
    expect(prsSource.visible(deniedAuth, prBatch.rows[0]!)).toBeNull();
    expect(pollSource.visible(deniedAuth, pollBatch.rows[0]!)).toBeNull();

    const grantedPublicAuth = makeAuth({
      isOwner: false,
      audience: "publicLine",
      allowedActions: ["forge.pr.list", "forge.repo.status"],
    });
    const safePr = prsSource.visible(grantedPublicAuth, prBatch.rows[0]!);
    expect(safePr).not.toBeNull();
    expect(safePr!.title).toBe("PR #7");
    expect(safePr!.title).not.toContain("Secret billing refactor");
    expect(safePr!.branch).toBe("");
    expect(safePr!.author).toBeUndefined();
    expect(safePr!.reviews.latestReviewer).toBeUndefined();

    const publicCtx = makeSliceCtx(grantedPublicAuth, snap.at);
    const publicPrItem = prsSlice.project(safePr!, publicCtx)!;
    expect(publicPrItem.title).toBe("PR #7");
    expect(publicPrItem.subtitle).not.toContain("Secret");
  } finally {
    disposeListen();
  }
});
