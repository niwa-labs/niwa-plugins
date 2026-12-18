import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { PluginApi, PluginDb } from "@niwa-labs/niwa/plugin";

import { classifySource } from "../src/classifier.ts";
import { sha256Hex } from "../src/contracts.ts";
import { CONTINUITY_MIGRATIONS } from "../src/migrations.ts";
import {
  continuityCapsulesTable,
  continuityEvidenceTable,
  continuityPointsTable,
  continuitySourceAliasesTable,
  continuitySourceDetailsTable,
  continuitySourcesTable,
  continuityWorkstreamLinksTable,
  continuityWorkstreamsTable,
} from "../src/schema.ts";
import {
  applyReadObservation,
  createHostSourcePort,
  defaultScopeResolver,
  isProvisionalIncarnation,
  loadSelfSessions,
  matchesReadIncarnation,
  normalizeScopeFromCwd,
  persistSelfSession,
  rememberSelfSession,
  resolveCanonicalGitRoot,
  selfSessionIdentities,
  upsertSourceMetadata,
} from "../src/sources.ts";
import type { ContinuityTx } from "../src/journal.ts";
import type { ObservedSessionMetadata } from "../src/sources.ts";
import { projectCapsuleIntoWorkstreams } from "../src/workstreams.ts";
import type { ExtractedPointDraft } from "../src/distill.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openTestTx(): { tx: ContinuityTx; sqlite: Database; client: ReturnType<typeof drizzle> } {
  const sqlite = new Database(":memory:");
  const client = drizzle(sqlite);
  for (const migration of CONTINUITY_MIGRATIONS) {
    if (migration.sql !== undefined) sqlite.exec(migration.sql);
    migration.up?.({ sqlite, client });
  }
  let seq = 100;
  const tx = {
    select: client.select.bind(client),
    insert: client.insert.bind(client),
    update: client.update.bind(client),
    delete: client.delete.bind(client),
    sqlite,
    client,
    emit: (type: { name: string }, data: unknown) => ({ id: `rec-${++seq}`, seq: ++seq, type: type.name, data, at: 0 }),
    emitAll: () => [],
    transaction: (fn: (inner: unknown) => unknown) => fn(tx),
  };
  return { tx: tx as unknown as ContinuityTx, sqlite, client };
}

const scopeResolver = defaultScopeResolver("default");

function managedMeta(overrides: Partial<ObservedSessionMetadata> = {}): ObservedSessionMetadata {
  return {
    installation: "ncode",
    nativeId: "iso-1",
    managedId: "s-iso-1",
    harness: "ncode",
    scopeHint: "s-scope",
    lastMeaningfulAt: 1_000,
    head: 1,
    classification: { origin: "managed", isolatedContext: true, actorAuditTrusted: true },
    ...overrides,
  };
}

test("zombie supersession regression: unknown head/placeholder never rotates or bumps a covered long session", () => {
  const { tx } = openTestTx();
  const first = upsertSourceMetadata(tx, managedMeta(), {
    scopeResolver,
    now: 2_000,
    startupAt: 500,
  });
  expect(first.created).toBe(true);
  expect(first.generationBumped).toBe(true);

  // Simulate distillation covering 5 entries with real head 12 as reported by a transcript read.
  tx.update(continuitySourcesTable)
    .set({ head: 12, covered: 5 })
    .where(eq(continuitySourcesTable.id, first.sourceId))
    .run();

  // Listing metadata cannot know head/incarnation (omitted) and reports the same activity timestamp.
  const unknownMeta = { ...managedMeta(), head: undefined, incarnation: undefined };
  for (let i = 0; i < 8; i++) {
    const res = upsertSourceMetadata(tx, unknownMeta, { scopeResolver, now: 3_000 + i, startupAt: 500 });
    expect(res.skipped).toBe(false);
    expect(res.rotatedIncarnation).toBe(false);
    expect(res.generationBumped).toBe(false);
  }

  const rows = tx.select().from(continuitySourcesTable).all();
  expect(rows).toHaveLength(1);
  expect(rows[0]!).toMatchObject({ state: "active", head: 12, covered: 5, incarnation: "inc-1", generation: 1 });

  // Real read observations adopt the authoritative fingerprint/head without rotating or losing coverage.
  const adopted = applyReadObservation(tx, {
    sourceId: first.sourceId,
    readIncarnation: "inc_real_aaa",
    head: 12,
    prefixHash: "a".repeat(64),
    now: 4_000,
  });
  expect(adopted.outcome).toBe("adopted");
  expect(adopted.incarnation).toBe("inc_real_aaa");
  expect(adopted.head).toBe(12);
  expect(matchesReadIncarnation("inc_real_aaa", "inc_real_aaa")).toBe(true);
  expect(isProvisionalIncarnation("inc_real_aaa")).toBe(false);

  const afterAdopt = tx
    .select()
    .from(continuitySourcesTable)
    .where(eq(continuitySourcesTable.id, first.sourceId))
    .get()!;
  expect(afterAdopt).toMatchObject({ state: "active", incarnation: "inc_real_aaa", head: 12, covered: 5 });

  // Stored-state metadata from the port now carries the authoritative values and stays quiet.
  const storedMeta = managedMeta({
    incarnation: afterAdopt.incarnation,
    head: afterAdopt.head,
    prefixHash: afterAdopt.prefixHash,
  });
  const quiet = upsertSourceMetadata(tx, storedMeta, { scopeResolver, now: 5_000, startupAt: 500 });
  expect(quiet.rotatedIncarnation).toBe(false);
  expect(quiet.generationBumped).toBe(false);
});

test("established incarnation mismatch rotates once, flags evidence/jobs, re-points aliases, and never resurrects revoked/superseded rows", () => {
  const { tx } = openTestTx();
  const created = upsertSourceMetadata(tx, managedMeta({ incarnation: "inc_real_old", prefixHash: "b".repeat(64) }), {
    scopeResolver,
    now: 1_000,
    startupAt: 0,
  });
  expect(created.created).toBe(true);

  tx.update(continuitySourcesTable)
    .set({ head: 6, covered: 3 })
    .where(eq(continuitySourcesTable.id, created.sourceId))
    .run();
  tx.insert(continuityEvidenceTable)
    .values({
      id: "ev-old",
      scope: "s-scope",
      sourceId: created.sourceId,
      refKind: "record",
      recordId: "rec-1",
      actor: "assistant",
      occurred: 900,
      startByte: 0,
      endByte: 5,
      digest: "d".repeat(64),
      rootId: "root-1",
      status: "available",
    })
    .run();

  const rotated = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: "inc_real_new",
    head: 4,
    prefixHash: "c".repeat(64),
    now: 2_000,
  });
  expect(rotated.outcome).toBe("rotated");
  expect(rotated.rotatedSourceId).toBeDefined();
  expect(rotated.sourceId).not.toBe(created.sourceId);
  expect(rotated.incarnation).toBe("inc_real_new");
  expect(rotated.head).toBe(4);

  const oldRow = tx.select().from(continuitySourcesTable).where(eq(continuitySourcesTable.id, created.sourceId)).get()!;
  const newRow = tx.select().from(continuitySourcesTable).where(eq(continuitySourcesTable.id, rotated.sourceId)).get()!;
  expect(oldRow.state).toBe("superseded");
  expect(newRow).toMatchObject({ state: "active", incarnation: "inc_real_new", head: 4, covered: 0 });

  const oldEvidence = tx.select().from(continuityEvidenceTable).where(eq(continuityEvidenceTable.id, "ev-old")).get()!;
  expect(oldEvidence.status).toBe("changed");

  const aliases = tx
    .select()
    .from(continuitySourceAliasesTable)
    .where(
      and(
        eq(continuitySourceAliasesTable.scope, "s-scope"),
        eq(continuitySourceAliasesTable.alias, "s-iso-1"),
      ),
    )
    .all();
  expect(aliases[0]!.sourceId).toBe(rotated.sourceId);

  // Re-ingesting the superseded incarnation is ignored (no resurrection, no generation bump).
  const stale = upsertSourceMetadata(tx, managedMeta({ incarnation: "inc_real_old" }), {
    scopeResolver,
    now: 3_000,
    startupAt: 0,
  });
  expect(stale.skipped).toBe(true);
  expect(stale.skipReason).toBe("stale_incarnation");
  expect(stale.rotatedIncarnation).toBe(false);
  expect(
    tx
      .select()
      .from(continuitySourcesTable)
      .where(and(eq(continuitySourcesTable.id, created.sourceId), eq(continuitySourcesTable.state, "active")))
      .get(),
  ).toBeUndefined();

  // Revocation fails closed: re-ingest cannot create a fresh active row for the same native identity.
  tx.update(continuitySourcesTable)
    .set({ state: "revoked", accessRev: "revoked:1" })
    .where(eq(continuitySourcesTable.id, rotated.sourceId))
    .run();
  const afterRevoke = upsertSourceMetadata(tx, managedMeta({ incarnation: "inc_real_third", head: 1 }), {
    scopeResolver,
    now: 4_000,
    startupAt: 0,
  });
  expect(afterRevoke.skipped).toBe(true);
  expect(afterRevoke.skipReason).toBe("access_revoked");
  expect(
    tx
      .select()
      .from(continuitySourcesTable)
      .where(eq(continuitySourcesTable.state, "active"))
      .all(),
  ).toHaveLength(0);
});

test("classifier treats isSubagent/parentRef as subagent lineage while preserving managed AI trust", () => {
  const sub = classifySource({ origin: "managed", parentRef: "main parent-1", actorAuditTrusted: true });
  expect(sub).toMatchObject({ kind: "subagent", protected: false, parentId: "main parent-1" });
  const flagged = classifySource({ origin: "managed", isSubagent: true, actorAuditTrusted: true });
  expect(flagged).toMatchObject({ kind: "subagent", protected: false });
  expect(flagged.reasons).toContain("lineage:is_subagent");

  const managedAgent = classifySource({ origin: "managed", isolatedContext: true, actorAuditTrusted: true });
  expect(managedAgent).toMatchObject({ kind: "agent", protected: false });
});

test("verified git root resolves worktree cwd to canonical repo scope, never wt-* basename", () => {
  const base = mkdtempSync(join(tmpdir(), "niwa-cont-root-"));
  tempDirs.push(base);
  const repo = join(base, "repo-demo");
  const wt = join(base, "wt-abc123");
  mkdirSync(join(repo, ".git", "worktrees", "wt-abc123"), { recursive: true });
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt-abc123")}\n`);
  writeFileSync(join(repo, ".git", "worktrees", "wt-abc123", "commondir"), "../..\n");

  const root = resolveCanonicalGitRoot(wt);
  expect(root).not.toBeNull();
  expect(root!.rootLabel).toBe("repo-demo");
  expect(root!.rootId).toMatch(/^root-[0-9a-f]{32}$/);

  const resolve = defaultScopeResolver("default");
  const baseMeta = {
    installation: "main",
    nativeId: "s-1",
    harness: "main",
    lastMeaningfulAt: 1000,
    classification: { origin: "external" as const },
  };
  expect(resolve({ ...baseMeta, cwd: wt })).toMatchObject({ allowed: true, scope: "repo-demo" });
  expect(normalizeScopeFromCwd("/somewhere/worktrees/wt-abc123")).toBe("default");
  // Explicit verified root metadata also overrides a raw worktree label.
  expect(resolve({ ...baseMeta, rootId: "root-0123456789abcdef0123456789abcdef", rootLabel: "wt-abc123" })).toMatchObject({
    allowed: true,
    scope: "root-0123456789abcdef0123456789abcdef",
  });
});

test("host source port propagates parent/isSubagent, managed trust/clock, uses history.readRange real incarnation/head, and injected clock", async () => {
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const fakeApi = {
    actionMeta(name: string) {
      if (name === "history.readRange") return { name };
      return undefined;
    },
    async call(ref: { name: string }, input: Record<string, unknown>) {
      calls.push({ name: ref.name, input });
      if (ref.name === "session.list") {
        return {
          total: 1,
          sessions: [
            {
              id: "s-ai-1",
              ref: "ncode nat-ai",
              title: "AI worker",
              cwd: null,
              context: "isolated",
              state: "running",
              lastActivityAt: 5000,
              parent: "main parent-1",
              isSubagent: true,
            },
          ],
          belongings: [],
        };
      }
      if (ref.name === "history.list") {
        return {
          sessions: [
            { session: { harness: "ncode", native: "nat-ai" }, title: "AI worker", cwd: null, updatedAt: 4900, parent: "main parent-1", isSubagent: true },
            { session: { harness: "main", native: "ext-1" }, title: "External main", cwd: null, updatedAt: 4500, parent: "main parent-1", isSubagent: true },
          ],
        };
      }
      if (ref.name === "history.readRange") {
        if (input.after === 0) {
          return {
            incarnation: "inc_real_99",
            after: 0,
            through: 3,
            totalEntries: 4,
            afterDigest: "0".repeat(64),
            prefixDigest: "1".repeat(64),
            quality: "verified",
            entries: [
              { stableId: "rec_a", ord: 0, role: "user", kind: "user", locator: "l0", groupIndex: 0, at: null, text: "<USER_REQUEST>Fix the parser</USER_REQUEST>", byteLength: 32, digest: "a".repeat(64), complete: true },
              { stableId: "rec_b", ord: 1, role: "tool", kind: "tool-call", locator: "l1", groupIndex: 0, at: 1001, text: 'read_file: {"path":"/Users/alice/project/src/a.ts"}', byteLength: 40, digest: "b".repeat(64), complete: true },
              { stableId: "rec_c", ord: 2, role: "assistant", kind: "assistant", locator: "l2", groupIndex: 0, at: 1002, text: "Done.", byteLength: 5, digest: "c".repeat(64), complete: true },
            ],
          };
        }
        return {
          incarnation: "inc_real_99",
          after: input.after,
          through: 4,
          totalEntries: 4,
          afterDigest: "0".repeat(64),
          prefixDigest: "1".repeat(64),
          quality: "verified",
          entries: [
            { stableId: "rec_d", ord: 3, role: "assistant", kind: "assistant", locator: "l3", groupIndex: 0, at: 1003, text: "Final.", byteLength: 6, digest: "d".repeat(64), complete: true },
          ],
        };
      }
      throw new Error(`unexpected ${ref.name}`);
    },
  } as unknown as PluginApi;

  const port = createHostSourcePort(fakeApi, { now: () => 42_424 });
  const listed = await port.listMetadata({});
  const sessionListCall = calls.find((c) => c.name === "session.list");
  expect(sessionListCall?.input.managedOnly).toBe(false);

  const byNative = new Map(listed.items.map((item) => [item.nativeId, item]));
  const managed = byNative.get("nat-ai")!;
  expect(managed.incarnation).toBeUndefined();
  expect(managed.head).toBeUndefined();
  expect(managed.lastMeaningfulAt).toBe(5000);
  expect(managed.clockQuality).toBe("observed");
  expect(managed.lastRequestAt).toBe(5000);
  expect(managed.parentRef).toBe("main parent-1");
  expect(managed.isSubagent).toBe(true);
  expect(managed.classification).toMatchObject({
    origin: "managed",
    parentRef: "main parent-1",
    isSubagent: true,
    isolatedContext: true,
    actorAuditTrusted: true,
  });
  expect(classifySource(managed.classification!)).toMatchObject({ kind: "subagent", protected: false });

  const external = byNative.get("ext-1")!;
  expect(external.incarnation).toBeUndefined();
  expect(external.head).toBeUndefined();
  expect(external.clockQuality).toBe("estimated");
  expect(external.parentRef).toBe("main parent-1");
  expect(external.isSubagent).toBe(true);
  expect(external.classification?.actorAuditTrusted).toBe(false);
  expect(classifySource(external.classification!)).toMatchObject({ kind: "subagent", protected: true });

  // Probe read (through <= after+1) omits through/incarnation so the real head and open prefix are discovered.
  const probe = await port.readRange({
    installation: "ncode",
    nativeId: "nat-ai",
    incarnation: "inc-1",
    after: 0,
    through: 1,
  });
  const probeCall = calls.filter((c) => c.name === "history.readRange").at(-1)!;
  expect(probeCall.input.incarnation).toBeUndefined();
  expect(probeCall.input.through).toBeUndefined();
  expect(probe.incarnation).toBe("inc_real_99");
  expect(probe.head).toBe(4);
  expect(probe.prefixHash).toBe("1".repeat(64));
  expect(probe.afterDigest).toBe("0".repeat(64));
  expect(probe.through).toBe(3);
  expect(probe.entries.map((e) => ({ ord: e.ord, role: e.role, text: e.text }))).toEqual([
    { ord: 0, role: "owner", text: "Fix the parser" },
    { ord: 1, role: "tool", text: "tool: read_file a.ts" },
    { ord: 2, role: "assistant", text: "Done." },
  ]);
  expect(probe.entries[0]!.at).toBe(42_424);

  // Incremental read with a real range passes the established incarnation and through bound, no prefix hash.
  const incremental = await port.readRange({
    installation: "ncode",
    nativeId: "nat-ai",
    incarnation: "inc_real_99",
    after: 3,
    through: 4,
  });
  const incCall = calls.filter((c) => c.name === "history.readRange").at(-1)!;
  expect(incCall.input.incarnation).toBe("inc_real_99");
  expect(incCall.input.through).toBe(4);
  expect(incremental.prefixHash).toBe("1".repeat(64));
  expect(incremental.afterDigest).toBe("0".repeat(64));
  expect(incremental.through).toBe(4);
  expect(incremental.entries.map((e) => e.text)).toEqual(["Final."]);
  expect(incremental.head).toBe(4);
});

function makePointDraft(text: string, overrides: Partial<ExtractedPointDraft> = {}): ExtractedPointDraft {
  return {
    kind: "decision",
    text,
    actor: "owner",
    at: 1_000,
    status: "current",
    fact: null,
    citations: [],
    ...overrides,
  };
}

function seedCapsulePoint(
  tx: ContinuityTx,
  params: { readonly sourceId: string; readonly scope: string; readonly capsuleId: string; readonly pointId: string; readonly text: string; readonly path: string },
): void {
  tx.insert(continuityCapsulesTable)
    .values({
      id: params.capsuleId,
      sourceId: params.sourceId,
      lo: 0,
      hi: 1,
      digest: sha256Hex(params.capsuleId),
      extractor: "test",
      path: params.path,
      quality: "verified",
      previousId: null,
      replacesId: null,
      handoffJson: JSON.stringify({ headline: params.text, handoff: {} }),
      classificationJson: "{}",
      createdAt: 1_000,
      seq: 1,
    })
    .run();
  tx.insert(continuityPointsTable)
    .values({
      id: params.pointId,
      capsuleId: params.capsuleId,
      scope: params.scope,
      kind: "decision",
      body: params.text,
      actor: "owner",
      atMs: 1_000,
      factJson: null,
      status: "current",
      seq: 1,
    })
    .run();
}

test("workstreams stitch child/subagent capsules into the parent stream (both orders) with zero standalone micro-workstreams", () => {
  const { tx } = openTestTx();
  const scope = "repo-demo";

  const insertSource = (
    id: string,
    params: { installation: string; nativeId: string; kind: string; parentId?: string | null; parentRefAlias?: string },
  ) => {
    tx.insert(continuitySourcesTable)
      .values({
        id,
        scope,
        installation: params.installation,
        nativeId: params.nativeId,
        incarnation: "inc-1",
        origin: "external",
        kind: params.kind,
        protected: params.kind === "human" ? 1 : 0,
        humanTouched: params.kind === "human" ? 1 : 0,
        classRev: 1,
        messageRev: 1,
        reasonsJson: "[]",
        harness: params.installation,
        provider: null,
        parentId: params.parentId ?? null,
        runId: null,
        agentId: null,
        lastMeaningful: 1_000,
        lastRequest: null,
        cacheAnchor: null,
        clockQuality: "estimated",
        generation: 1,
        head: 1,
        covered: 0,
        prefixHash: null,
        accessRev: "v1",
        state: "active",
      })
      .run();
    tx.insert(continuitySourceDetailsTable)
      .values({
        sourceId: id,
        label: params.nativeId,
        cwd: null,
        openSession: null,
        messageTarget: null,
        canMessage: 0,
        lifetime: null,
        terminal: 0,
        running: 0,
        lastHandoffAt: null,
        handoffHead: null,
        updatedAt: 1_000,
      })
      .run();
    tx.insert(continuitySourceAliasesTable)
      .values([
        { scope, alias: `${params.installation}:${params.nativeId}`, sourceId: id },
        { scope, alias: `${params.installation} ${params.nativeId}`, sourceId: id },
      ])
      .run();
  };

  insertSource("src-parent", { installation: "main", nativeId: "parent-1", kind: "human" });
  insertSource("src-child", { installation: "main", nativeId: "child-1", kind: "subagent", parentId: "main parent-1" });

  // Child capsule first (before any parent stream exists): must never create a standalone stream.
  seedCapsulePoint(tx, { sourceId: "src-child", scope, capsuleId: "cap-child", pointId: "pt-child", text: "Child fixed the parser", path: "observer" });
  const childFirst = projectCapsuleIntoWorkstreams(tx, {
    scope,
    capsuleId: "cap-child",
    sourceId: "src-child",
    pointIds: ["pt-child"],
    pointDrafts: [makePointDraft("Child fixed the parser", { goalHint: "Child standalone task", actor: "assistant" })],
    now: 2_000,
  });
  expect(childFirst.touchedStreamIds).toHaveLength(0);
  expect(tx.select().from(continuityWorkstreamsTable).all()).toHaveLength(0);

  // Parent capsule creates the stream and stitches the child point/session already distilled.
  seedCapsulePoint(tx, { sourceId: "src-parent", scope, capsuleId: "cap-parent", pointId: "pt-parent", text: "Ship the release pipeline", path: "observer" });
  const parentProject = projectCapsuleIntoWorkstreams(tx, {
    scope,
    capsuleId: "cap-parent",
    sourceId: "src-parent",
    pointIds: ["pt-parent"],
    pointDrafts: [makePointDraft("Ship the release pipeline")],
    now: 3_000,
    streamTitle: "Release pipeline",
    streamGoal: "Ship the release pipeline",
  });
  expect(parentProject.touchedStreamIds).toHaveLength(1);
  const streams = tx.select().from(continuityWorkstreamsTable).all();
  expect(streams).toHaveLength(1);
  const streamId = streams[0]!.id;

  const childPointLinks = tx
    .select()
    .from(continuityWorkstreamLinksTable)
    .where(
      and(
        eq(continuityWorkstreamLinksTable.kind, "point"),
        eq(continuityWorkstreamLinksTable.ref, "pt-child"),
        eq(continuityWorkstreamLinksTable.streamId, streamId),
      ),
    )
    .all();
  expect(childPointLinks).toHaveLength(1);
  expect(childPointLinks[0]!.disposition).toBe("auto");
  expect(childPointLinks[0]!.basisJson).toContain("parent_stitch");

  const childSessionLinks = tx
    .select()
    .from(continuityWorkstreamLinksTable)
    .where(
      and(
        eq(continuityWorkstreamLinksTable.kind, "session"),
        eq(continuityWorkstreamLinksTable.ref, "src-child"),
        eq(continuityWorkstreamLinksTable.streamId, streamId),
      ),
    )
    .all();
  expect(childSessionLinks).toHaveLength(1);

  // A subsequent child capsule attaches directly to the parent stream without adding a stream.
  seedCapsulePoint(tx, { sourceId: "src-child", scope, capsuleId: "cap-child-2", pointId: "pt-child-2", text: "Child fixed another issue", path: "observer" });
  const childSecond = projectCapsuleIntoWorkstreams(tx, {
    scope,
    capsuleId: "cap-child-2",
    sourceId: "src-child",
    pointIds: ["pt-child-2"],
    pointDrafts: [makePointDraft("Child fixed another issue", { goalHint: "Completely different goal", actor: "assistant" })],
    now: 4_000,
  });
  expect(childSecond.touchedStreamIds).toEqual([streamId]);
  expect(tx.select().from(continuityWorkstreamsTable).all()).toHaveLength(1);

  // Non-human-touched AI workflow/agent capsules also never create standalone streams (even on observer path).
  insertSource("src-ai", { installation: "ncode", nativeId: "ai-1", kind: "workflow" });
  seedCapsulePoint(tx, { sourceId: "src-ai", scope, capsuleId: "cap-ai", pointId: "pt-ai", text: "AI internal step", path: "observer" });
  const aiProject = projectCapsuleIntoWorkstreams(tx, {
    scope,
    capsuleId: "cap-ai",
    sourceId: "src-ai",
    pointIds: ["pt-ai"],
    pointDrafts: [makePointDraft("AI internal step", { goalHint: "AI standalone step", actor: "assistant" })],
    now: 5_000,
  });
  expect(aiProject.touchedStreamIds).toHaveLength(0);
  expect(tx.select().from(continuityWorkstreamsTable).all()).toHaveLength(1);
});

test("host source port prefers registered git.root.match root name for scope and falls back to canonical/normalized cwd", async () => {
  const fakeApi = {
    actionMeta(name: string) {
      if (name === "session.list" || name === "git.root.match") return { name };
      return undefined;
    },
    async call(ref: { name?: string } | string, input: Record<string, unknown>) {
      const name = typeof ref === "string" ? ref : ref.name;
      if (name === "session.list") {
        return {
          total: 2,
          sessions: [
            { ref: "main wt-main", title: "Worktree main", cwd: "/home/user/niwa/worktrees/wt-abc123", state: "running", lastActivityAt: 1000 },
            { ref: "main unmatched", title: "Unmatched", cwd: "/elsewhere/project-beta", state: "running", lastActivityAt: 1000 },
          ],
          belongings: [],
        };
      }
      if (name === "git.root.match") {
        if (input.cwd === "/home/user/niwa/worktrees/wt-abc123") {
          return { root: { id: "root_registered_1", rev: 1, name: "atlas-core" }, worktree: "/home/user/niwa/worktrees/wt-abc123" };
        }
        return { root: null, worktree: null };
      }
      throw new Error(`unexpected action ${String(name)}`);
    },
  } as unknown as PluginApi;

  const port = createHostSourcePort(fakeApi, { now: () => 1_000 });
  const listed = await port.listMetadata({});
  const byNative = new Map(listed.items.map((item) => [item.nativeId, item]));
  const registered = byNative.get("wt-main")!;
  expect(registered.rootId).toBe("root_registered_1");
  expect(registered.rootLabel).toBe("atlas-core");
  expect(defaultScopeResolver("default")(registered)).toMatchObject({ allowed: true, scope: "atlas-core" });

  const unmatched = byNative.get("unmatched")!;
  expect(unmatched.rootId).toBeUndefined();
  expect(unmatched.rootLabel).toBeUndefined();
  expect(defaultScopeResolver("default")(unmatched)).toMatchObject({ allowed: true, scope: "project-beta" });
});

test("history.readRange digests: appended prefixDigest never triggers change when afterDigest matches covered boundary, honors nextCursor, incomplete entries, and never adopts unavailable incarnation", async () => {
  const rawEntries = [
    { stableId: "rec_0", ord: 0, role: "user", kind: "user", locator: "l0", groupIndex: 0, at: 1000, text: "First ask", digest: sha256Hex("First ask"), complete: true },
    { stableId: "rec_1", ord: 1, role: "assistant", kind: "assistant", locator: "l1", groupIndex: 0, at: 1001, text: "First reply", digest: sha256Hex("First reply"), complete: true },
    { stableId: "rec_2", ord: 2, role: "user", kind: "user", locator: "l2", groupIndex: 0, at: 1002, text: "Second ask", digest: sha256Hex("Second ask"), complete: true },
  ];
  const digestAt = (count: number): string =>
    sha256Hex(
      rawEntries
        .slice(0, count)
        .map((e) => `${JSON.stringify([e.ord, e.stableId, e.kind, e.complete, e.digest])}\n`)
        .join(""),
    );
  const EMPTY = sha256Hex("");

  let mode: "paged" | "unavailable" = "paged";
  const calls: Array<Record<string, unknown>> = [];
  const fakeApi = {
    actionMeta(name: string) {
      if (name === "history.readRange") return { name };
      return undefined;
    },
    async call(ref: { name: string }, input: Record<string, unknown>) {
      if (ref.name !== "history.readRange") throw new Error(`unexpected ${ref.name}`);
      calls.push(input);
      if (mode === "unavailable") {
        return {
          incarnation: "unavailable",
          after: input.after,
          through: input.through ?? 0,
          totalEntries: 0,
          afterDigest: EMPTY,
          prefixDigest: EMPTY,
          quality: "limited",
          reason: "transcript unavailable",
          entries: [],
        };
      }
      const after = Number(input.after ?? 0);
      const total = rawEntries.length;
      let completeThrough = 0;
      while (completeThrough < total && rawEntries[completeThrough]!.complete) completeThrough += 1;
      const snapshotThrough = input.through === undefined ? completeThrough : Math.min(Number(input.through), total);
      if (input.after !== undefined && input.through !== undefined && input.after === input.through) {
        return {
          incarnation: "inc_real_77",
          after,
          through: snapshotThrough,
          totalEntries: total,
          afterDigest: digestAt(after),
          prefixDigest: digestAt(snapshotThrough),
          quality: "verified",
          entries: [],
        };
      }
      const cursorStart = typeof input.cursor === "string" ? Number(input.cursor.slice(2)) : after;
      const start = Number.isFinite(cursorStart) ? cursorStart : after;
      const end = Math.min(start + 1, snapshotThrough);
      const pageEntries = rawEntries.slice(start, end).map((e) => ({ ...e, byteLength: e.text.length }));
      const more = end < snapshotThrough;
      return {
        incarnation: "inc_real_77",
        after,
        through: snapshotThrough,
        totalEntries: total,
        afterDigest: digestAt(after),
        prefixDigest: digestAt(snapshotThrough),
        quality: "verified",
        entries: pageEntries,
        ...(more ? { nextCursor: `n:${end}` } : {}),
      };
    },
  } as unknown as PluginApi;

  const port = createHostSourcePort(fakeApi, { now: () => 1_000 });

  // 1. Initial 3-entry read with nextCursor pagination: covered boundary 3 gets digest at 3.
  const first = await port.readRange({ installation: "main", nativeId: "appends", after: 0, through: 1 });
  expect(first.afterDigest).toBe(EMPTY);
  expect(first.prefixHash).toBe(digestAt(3));
  expect(first.through).toBe(3);
  expect(first.head).toBe(3);
  expect(first.entries.map((e) => e.ord)).toEqual([0, 1, 2]);
  expect(calls.filter((c) => c.after === 0 && c.cursor !== undefined)).toHaveLength(2);

  // 2. Append entry 3: prefixDigest at through changed, afterDigest at covered(3) matches stored digest.
  rawEntries.push({ stableId: "rec_3", ord: 3, role: "assistant", kind: "assistant", locator: "l3", groupIndex: 0, at: 1003, text: "Second reply", digest: sha256Hex("Second reply"), complete: true });
  const second = await port.readRange({ installation: "main", nativeId: "appends", incarnation: "inc_real_77", after: 3, through: 4 });
  expect(second.afterDigest).toBe(digestAt(3));
  expect(second.afterDigest).toBe(first.prefixHash);
  expect(second.prefixHash).toBe(digestAt(4));
  expect(second.prefixHash).not.toBe(first.prefixHash);
  expect(second.through).toBe(4);
  expect(second.entries.map((e) => e.ord)).toEqual([3]);

  // 3. Append entries 4,5 with cursor pagination: digest at covered boundary 4 matches, new digest at 6.
  rawEntries.push(
    { stableId: "rec_4", ord: 4, role: "user", kind: "user", locator: "l4", groupIndex: 0, at: 1004, text: "Third ask", digest: sha256Hex("Third ask"), complete: true },
    { stableId: "rec_5", ord: 5, role: "assistant", kind: "assistant", locator: "l5", groupIndex: 0, at: 1005, text: "Third reply", digest: sha256Hex("Third reply"), complete: true },
  );
  const third = await port.readRange({ installation: "main", nativeId: "appends", incarnation: "inc_real_77", after: 4, through: 6 });
  expect(third.afterDigest).toBe(digestAt(4));
  expect(third.afterDigest).toBe(second.prefixHash);
  expect(third.prefixHash).toBe(digestAt(6));
  expect(third.through).toBe(6);
  expect(third.entries.map((e) => e.ord)).toEqual([4, 5]);

  // 4. Incomplete entry at ord 6 inside explicit through 7: delivered boundary stops at 6, digest at 6.
  rawEntries.push({ stableId: "rec_6", ord: 6, role: "assistant", kind: "assistant", locator: "l6", groupIndex: 0, at: 1006, text: "Still streaming", digest: sha256Hex("Still streaming"), complete: false });
  const fourth = await port.readRange({ installation: "main", nativeId: "appends", incarnation: "inc_real_77", after: 5, through: 7 });
  expect(fourth.afterDigest).toBe(digestAt(5));
  expect(fourth.prefixHash).toBe(digestAt(6));
  expect(fourth.through).toBe(6);
  expect(fourth.entries.map((e) => e.ord)).toEqual([5]);

  // 5. Failed read (incarnation unavailable) is unreadable and never exposes unavailable as an adoptable incarnation.
  mode = "unavailable";
  const failed = await port.readRange({ installation: "main", nativeId: "appends", incarnation: "inc_real_77", after: 0, through: 1 });
  expect(failed.status).toBe("unreadable");
  expect(failed.incarnation).toBe("inc_real_77");
  expect(failed.incarnation).not.toBe("unavailable");
  expect(failed.head).toBeUndefined();
  expect(failed.prefixHash).toBeNull();
});

test("history.readRange recovers >32KiB complete entries via bounded UTF-8 entryOrd slices, then processes fresh owner turns, while truly incomplete entries stay pending", async () => {
  const longText = `Начало ${"ж".repeat(25_000)} конец`;
  const rawEntries: Array<{
    stableId: string;
    ord: number;
    role: string;
    kind: string;
    locator: string;
    groupIndex: number;
    at: number;
    text: string;
    complete: boolean;
  }> = [
    { stableId: "rec_0", ord: 0, role: "user", kind: "user", locator: "l0", groupIndex: 0, at: 1000, text: "Start task", complete: true },
    { stableId: "rec_1", ord: 1, role: "assistant", kind: "assistant", locator: "l1", groupIndex: 0, at: 1001, text: "Working on it", complete: true },
    { stableId: "rec_2", ord: 2, role: "user", kind: "user", locator: "l2", groupIndex: 0, at: 1002, text: longText, complete: true },
  ];
  const digestCache = new Map<number, string>();
  const digestAt = (count: number): string => {
    const key = count;
    const cached = digestCache.get(key);
    if (cached !== undefined) return cached;
    const value = sha256Hex(
      rawEntries
        .slice(0, count)
        .map((e) => `${JSON.stringify([e.ord, e.stableId, e.kind, e.complete, sha256Hex(e.text)])}\n`)
        .join(""),
    );
    digestCache.set(key, value);
    return value;
  };
  const clearDigestCache = () => digestCache.clear();
  const rangeEntry = (e: (typeof rawEntries)[number]) => ({
    stableId: e.stableId,
    ord: e.ord,
    role: e.role,
    kind: e.kind,
    locator: e.locator,
    groupIndex: e.groupIndex,
    at: e.at,
    text: e.text,
    byteLength: Buffer.byteLength(e.text, "utf8"),
    digest: sha256Hex(e.text),
    complete: e.complete,
  });
  const entryCalls: Array<Record<string, unknown>> = [];
  const fakeApi = {
    actionMeta(name: string) {
      if (name === "history.readRange") return { name };
      return undefined;
    },
    async call(ref: { name: string }, input: Record<string, unknown>) {
      if (ref.name !== "history.readRange") throw new Error(`unexpected ${ref.name}`);
      const total = rawEntries.length;
      let completeThrough = 0;
      while (completeThrough < total && rawEntries[completeThrough]!.complete) completeThrough += 1;
      const after = Number(input.after ?? 0);
      const snapshotThrough =
        input.through === undefined ? completeThrough : Math.min(Number(input.through), total);
      if (input.entryOrd !== undefined) {
        entryCalls.push(input);
        const e = rawEntries[Number(input.entryOrd)]!;
        const buf = Buffer.from(e.text, "utf8");
        const totalBytes = buf.byteLength;
        const startByte = Number(input.startByte ?? 0);
        let endByte = totalBytes;
        let truncated = false;
        if (totalBytes - startByte > 32_768) {
          truncated = true;
          endByte = startByte + 32_768;
          while (endByte < totalBytes && (buf[endByte]! & 0xc0) === 0x80) endByte -= 1;
        }
        const sliceText = buf.subarray(startByte, endByte).toString("utf8");
        return {
          incarnation: "inc_real_long",
          after,
          through: snapshotThrough,
          totalEntries: total,
          afterDigest: digestAt(after),
          prefixDigest: digestAt(snapshotThrough),
          quality: "verified",
          entries: [
            {
              ...rangeEntry(e),
              text: sliceText,
              ...(truncated ? { truncated: true, totalBytes } : {}),
              slice: { startByte, endByte, totalBytes, digest: sha256Hex(sliceText) },
            },
          ],
        };
      }
      if (input.after !== undefined && input.through !== undefined && input.after === input.through) {
        return {
          incarnation: "inc_real_long",
          after,
          through: snapshotThrough,
          totalEntries: total,
          afterDigest: digestAt(after),
          prefixDigest: digestAt(snapshotThrough),
          quality: "verified",
          entries: [],
        };
      }
      const start = typeof input.cursor === "string" ? Number(input.cursor.slice(2)) : after;
      const entries = [];
      let usedBytes = 0;
      let nextOrd = start;
      for (let ord = start; ord < snapshotThrough && entries.length < 200; ord++) {
        const item = rangeEntry(rawEntries[ord]!);
        if (entries.length === 0 && item.byteLength > 32_768) {
          const buf = Buffer.from(item.text, "utf8");
          let end = Math.min(32_768, buf.byteLength);
          while (end < buf.byteLength && (buf[end]! & 0xc0) === 0x80) end -= 1;
          entries.push({
            ...item,
            text: buf.subarray(0, end).toString("utf8"),
            truncated: true as const,
            totalBytes: item.byteLength,
            readHint: "long entry",
            byteLength: item.byteLength,
          });
          nextOrd = ord + 1;
          break;
        }
        if (entries.length > 0 && usedBytes + item.byteLength > 32_768) break;
        entries.push(item);
        usedBytes += item.byteLength;
        nextOrd = ord + 1;
      }
      const hasMore = nextOrd < snapshotThrough;
      return {
        incarnation: "inc_real_long",
        after,
        through: snapshotThrough,
        totalEntries: total,
        afterDigest: digestAt(after),
        prefixDigest: digestAt(snapshotThrough),
        quality: "verified",
        entries,
        ...(hasMore ? { nextCursor: `n:${nextOrd}` } : {}),
      };
    },
  } as unknown as PluginApi;

  const port = createHostSourcePort(fakeApi, { now: () => 1_000 });

  // 1. Initial read reaches the >32KiB complete entry: recovered in full via entryOrd UTF-8 byte slices.
  const initial = await port.readRange({ installation: "main", nativeId: "long-sess", after: 0, through: 1 });
  expect(initial.status).toBe("available");
  expect(initial.incarnation).toBe("inc_real_long");
  expect(initial.through).toBe(3);
  expect(initial.head).toBe(3);
  expect(initial.prefixHash).toBe(digestAt(3));
  expect(initial.entries.map((e) => e.ord)).toEqual([0, 1, 2]);
  expect(initial.entries[2]!.text).toBe(longText);
  expect(initial.entries[2]!.complete).toBe(true);
  expect(entryCalls.length).toBeGreaterThanOrEqual(2);
  expect(entryCalls[0]).toMatchObject({ entryOrd: 2, startByte: 0 });
  expect(Number(entryCalls[1]!.startByte)).toBeGreaterThan(0);

  const bytes = await port.readRecordBytes({ installation: "main", nativeId: "long-sess", incarnation: "inc_real_long", recordId: "rec_2" });
  expect(bytes.status).toBe("available");
  expect(Buffer.from(bytes.bytes!).toString("utf8")).toBe(longText);

  // 2. A fresh owner turn after the long entry is delivered normally (no freeze), with matching afterDigest.
  rawEntries.push({ stableId: "rec_3", ord: 3, role: "user", kind: "user", locator: "l3", groupIndex: 0, at: 1003, text: "Fresh owner turn after long entry", complete: true });
  clearDigestCache();
  const fresh = await port.readRange({ installation: "main", nativeId: "long-sess", incarnation: "inc_real_long", after: 3, through: 4 });
  expect(fresh.entries.map((e) => ({ ord: e.ord, text: e.text }))).toEqual([{ ord: 3, text: "Fresh owner turn after long entry" }]);
  expect(fresh.afterDigest).toBe(digestAt(3));
  expect(fresh.prefixHash).toBe(digestAt(4));
  expect(fresh.through).toBe(4);

  // 3. A truly incomplete entry stays pending (not covered) until it completes.
  rawEntries.push({ stableId: "rec_4", ord: 4, role: "assistant", kind: "assistant", locator: "l4", groupIndex: 0, at: 1004, text: "Streaming reply", complete: false });
  clearDigestCache();
  const pending = await port.readRange({ installation: "main", nativeId: "long-sess", incarnation: "inc_real_long", after: 4, through: 5 });
  expect(pending.entries).toEqual([]);
  expect(pending.through).toBe(4);
  expect(pending.prefixHash).toBe(digestAt(4));

  rawEntries[4]!.complete = true;
  clearDigestCache();
  const completed = await port.readRange({ installation: "main", nativeId: "long-sess", incarnation: "inc_real_long", after: 4, through: 5 });
  expect(completed.entries.map((e) => e.text)).toEqual(["Streaming reply"]);
  expect(completed.through).toBe(5);
  expect(completed.prefixHash).toBe(digestAt(5));
});

test("applyReadObservation compares afterDigest only at covered boundary, resets once on prefix rewrite/legacy digest, and never repeats rotation", () => {
  const { tx } = openTestTx();
  const created = upsertSourceMetadata(tx, managedMeta({ incarnation: "inc_real_1" }), {
    scopeResolver,
    now: 1_000,
    startupAt: 0,
  });
  const digestA = "a".repeat(64);
  const digestB = "b".repeat(64);
  const digestC = "c".repeat(64);

  // Observer persisted digestA at covered boundary 2 (head 3).
  tx.update(continuitySourcesTable)
    .set({ head: 3, covered: 2, prefixHash: digestA })
    .where(eq(continuitySourcesTable.id, created.sourceId))
    .run();
  tx.insert(continuityEvidenceTable)
    .values({
      id: "ev-digest",
      scope: "s-scope",
      sourceId: created.sourceId,
      refKind: "record",
      recordId: "rec-x",
      actor: "assistant",
      occurred: 900,
      startByte: 0,
      endByte: 5,
      digest: "d".repeat(64),
      rootId: "root-x",
      status: "available",
    })
    .run();

  // Normal append: afterDigest matches stored digestA even though new boundary digestB differs.
  const appended = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: "inc_real_1",
    head: 5,
    afterDigest: digestA,
    prefixHash: digestB,
    now: 2_000,
  });
  expect(appended.outcome).toBe("unchanged");
  expect(appended.sourceId).toBe(created.sourceId);
  expect(appended.head).toBe(5);
  const afterAppend = tx.select().from(continuitySourcesTable).where(eq(continuitySourcesTable.id, created.sourceId)).get()!;
  expect(afterAppend).toMatchObject({ state: "active", incarnation: "inc_real_1", covered: 2, prefixHash: digestA, head: 5 });
  expect(tx.select().from(continuitySourcesTable).all()).toHaveLength(1);

  // Same incarnation but prefix rewrite at same ordinal: reset coverage once in place (no suffixed incarnation).
  const reset = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: "inc_real_1",
    head: 4,
    afterDigest: digestC,
    prefixHash: digestC,
    now: 3_000,
  });
  expect(reset.outcome).toBe("rotated");
  expect(reset.sourceId).toBe(created.sourceId);
  expect(reset.incarnation).toBe("inc_real_1");
  expect(reset.prefixHash).toBeNull();
  const afterReset = tx.select().from(continuitySourcesTable).where(eq(continuitySourcesTable.id, created.sourceId)).get()!;
  expect(afterReset).toMatchObject({ state: "active", incarnation: "inc_real_1", covered: 0, prefixHash: null, generation: 2 });
  expect(tx.select().from(continuitySourcesTable).all()).toHaveLength(1);
  expect(tx.select().from(continuityEvidenceTable).where(eq(continuityEvidenceTable.id, "ev-digest")).get()!.status).toBe("changed");

  // Next read after reset from 0: prefixHash null skips comparison, then normal appends never reset again.
  const reread = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: "inc_real_1",
    head: 4,
    afterDigest: sha256Hex(""),
    prefixHash: digestB,
    now: 4_000,
  });
  expect(reread.outcome).toBe("unchanged");
  tx.update(continuitySourcesTable)
    .set({ covered: 4, prefixHash: digestB })
    .where(eq(continuitySourcesTable.id, created.sourceId))
    .run();
  const nextAppend = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: "inc_real_1",
    head: 5,
    afterDigest: digestB,
    prefixHash: digestC,
    now: 5_000,
  });
  expect(nextAppend.outcome).toBe("unchanged");
  expect(tx.select().from(continuitySourcesTable).all()).toHaveLength(1);

  // Legacy seed digest upgrade resets once, then settles without repeated rotation.
  tx.update(continuitySourcesTable)
    .set({ prefixHash: "9".repeat(64), covered: 4, head: 5 })
    .where(eq(continuitySourcesTable.id, created.sourceId))
    .run();
  const legacy = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: "inc_real_1",
    head: 5,
    afterDigest: digestB,
    prefixHash: digestC,
    now: 6_000,
  });
  expect(legacy.outcome).toBe("rotated");
  expect(legacy.sourceId).toBe(created.sourceId);
  expect(legacy.prefixHash).toBeNull();
  const afterLegacy = tx.select().from(continuitySourcesTable).where(eq(continuitySourcesTable.id, created.sourceId)).get()!;
  expect(afterLegacy).toMatchObject({ state: "active", incarnation: "inc_real_1", covered: 0, prefixHash: null });
  const settled = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: "inc_real_1",
    head: 5,
    afterDigest: sha256Hex(""),
    prefixHash: digestC,
    now: 7_000,
  });
  expect(settled.outcome).toBe("unchanged");
  expect(tx.select().from(continuitySourcesTable).all()).toHaveLength(1);
});

test("legacy session.read fallback returns equal-boundary afterDigest/prefixHash across 1->2->3 appends, and shrink-below-covered resets once", async () => {
  const records: Array<Record<string, unknown>> = [
    { kind: "user", text: "First legacy ask", locator: "leg-0", at: 1000 },
  ];
  const fakeApi = {
    actionMeta() {
      return undefined;
    },
    async call(ref: { name: string }) {
      if (ref.name !== "history.read") throw new Error(`unexpected ${ref.name}`);
      return { records: [...records], page: { hasEarlier: false } };
    },
  } as unknown as PluginApi;
  const port = createHostSourcePort(fakeApi, { now: () => 1_000 });
  const { tx } = openTestTx();
  const created = upsertSourceMetadata(tx, managedMeta({ incarnation: "inc-1", head: 1 }), {
    scopeResolver,
    now: 1_000,
    startupAt: 0,
  });

  const first = await port.readRange({ installation: "ncode", nativeId: "iso-1", incarnation: "inc-1", after: 0, through: 1 });
  expect(first.incarnation).toBe("inc-1");
  expect(first.afterDigest).toBe(sha256Hex(""));
  expect(first.prefixHash).not.toBeNull();
  expect(first.afterDigest).not.toBe(first.prefixHash);
  const obs1 = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: first.incarnation,
    head: first.head,
    afterDigest: first.afterDigest,
    prefixHash: first.prefixHash,
    now: 2_000,
  });
  expect(obs1.outcome).toBe("unchanged");
  tx.update(continuitySourcesTable)
    .set({ head: first.head ?? 1, covered: first.through, prefixHash: first.prefixHash })
    .where(eq(continuitySourcesTable.id, created.sourceId))
    .run();
  const h1 = first.prefixHash!;

  records.push({ kind: "assistant", text: "First legacy reply", locator: "leg-1", at: 1001 });
  const second = await port.readRange({ installation: "ncode", nativeId: "iso-1", incarnation: "inc-1", after: 1, through: 2 });
  expect(second.afterDigest).toBe(h1);
  expect(second.prefixHash).not.toBe(h1);
  expect(second.entries.map((e) => e.text)).toEqual(["First legacy reply"]);
  const obs2 = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: second.incarnation,
    head: second.head,
    afterDigest: second.afterDigest,
    prefixHash: second.prefixHash,
    now: 3_000,
  });
  expect(obs2.outcome).toBe("unchanged");
  tx.update(continuitySourcesTable)
    .set({ head: second.head ?? 2, covered: second.through, prefixHash: second.prefixHash })
    .where(eq(continuitySourcesTable.id, created.sourceId))
    .run();
  const h2 = second.prefixHash!;

  records.push({ kind: "user", text: "Second legacy ask", locator: "leg-2", at: 1002 });
  const third = await port.readRange({ installation: "ncode", nativeId: "iso-1", incarnation: "inc-1", after: 2, through: 3 });
  expect(third.afterDigest).toBe(h2);
  expect(third.prefixHash).not.toBe(h2);
  const obs3 = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: third.incarnation,
    head: third.head,
    afterDigest: third.afterDigest,
    prefixHash: third.prefixHash,
    now: 4_000,
  });
  expect(obs3.outcome).toBe("unchanged");
  expect(tx.select().from(continuitySourcesTable).all()).toHaveLength(1);
  expect(tx.select().from(continuitySourcesTable).where(eq(continuitySourcesTable.id, created.sourceId)).get()).toMatchObject({
    state: "active",
    incarnation: "inc-1",
  });

  // Shrink below covered on legacy port: read reports head 3 while source covered is 7.
  tx.update(continuitySourcesTable)
    .set({ head: 10, covered: 7, prefixHash: third.prefixHash })
    .where(eq(continuitySourcesTable.id, created.sourceId))
    .run();
  const shrunk = await port.readRange({ installation: "ncode", nativeId: "iso-1", incarnation: "inc-1", after: 7, through: 10 });
  expect(shrunk.head).toBe(3);
  expect(shrunk.entries).toEqual([]);
  const shrunkObs = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: shrunk.incarnation,
    head: shrunk.head,
    afterDigest: shrunk.afterDigest,
    prefixHash: shrunk.prefixHash,
    now: 5_000,
  });
  expect(shrunkObs.outcome).toBe("rotated");
  expect(shrunkObs.sourceId).toBe(created.sourceId);
  expect(shrunkObs.head).toBe(3);
  expect(tx.select().from(continuitySourcesTable).where(eq(continuitySourcesTable.id, created.sourceId)).get()).toMatchObject({
    state: "active",
    incarnation: "inc-1",
    covered: 0,
    head: 3,
    prefixHash: null,
  });
});

test("applyReadObservation resets once when authoritative head shrinks below covered even with null digest", () => {
  const { tx } = openTestTx();
  const created = upsertSourceMetadata(tx, managedMeta({ incarnation: "inc_real_s" }), {
    scopeResolver,
    now: 1_000,
    startupAt: 0,
  });
  tx.update(continuitySourcesTable)
    .set({ head: 10, covered: 7, prefixHash: null })
    .where(eq(continuitySourcesTable.id, created.sourceId))
    .run();
  const shrunk = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: "inc_real_s",
    head: 3,
    now: 2_000,
  });
  expect(shrunk.outcome).toBe("rotated");
  expect(shrunk.sourceId).toBe(created.sourceId);
  expect(shrunk.head).toBe(3);
  expect(tx.select().from(continuitySourcesTable).where(eq(continuitySourcesTable.id, created.sourceId)).get()).toMatchObject({
    state: "active",
    incarnation: "inc_real_s",
    covered: 0,
    head: 3,
    prefixHash: null,
  });
  const settled = applyReadObservation(tx, {
    sourceId: created.sourceId,
    readIncarnation: "inc_real_s",
    head: 3,
    now: 3_000,
  });
  expect(settled.outcome).toBe("unchanged");
  expect(tx.select().from(continuitySourcesTable).all()).toHaveLength(1);
});

test("long entries over 512KiB keep explicit truncated progress limited to received bytes; incarnation change during byte assembly is rejected", async () => {
  const hugeText = `Начало ${"я".repeat(300_000)}`;
  const rawEntries = [
    { stableId: "rec_huge", ord: 0, role: "user", kind: "user", locator: "lh", groupIndex: 0, at: 1000, text: hugeText, complete: true },
  ];
  let sliceCalls = 0;
  let mutateOnCall: number | null = null;
  const fakeApi = {
    actionMeta(name: string) {
      if (name === "history.readRange") return { name };
      return undefined;
    },
    async call(ref: { name: string }, input: Record<string, unknown>) {
      if (ref.name !== "history.readRange") throw new Error(`unexpected ${ref.name}`);
      const totalBytes = Buffer.byteLength(hugeText, "utf8");
      if (input.entryOrd !== undefined) {
        sliceCalls += 1;
        const e = rawEntries[0]!;
        const buf = Buffer.from(e.text, "utf8");
        const startByte = Number(input.startByte ?? 0);
        let endByte = Math.min(totalBytes, startByte + 32_768);
        while (endByte < totalBytes && (buf[endByte]! & 0xc0) === 0x80) endByte -= 1;
        if (endByte <= startByte) endByte = Math.min(totalBytes, startByte + 1);
        const sliceText = buf.subarray(startByte, endByte).toString("utf8");
        const sliceIncarnation = mutateOnCall !== null && sliceCalls >= mutateOnCall ? "inc_other" : "inc_real_x";
        return {
          incarnation: sliceIncarnation,
          after: 0,
          through: 1,
          totalEntries: 1,
          afterDigest: sha256Hex(""),
          prefixDigest: "1".repeat(64),
          quality: "verified",
          entries: [
            {
              stableId: e.stableId,
              ord: e.ord,
              role: e.role,
              kind: e.kind,
              locator: e.locator,
              groupIndex: 0,
              at: e.at,
              text: sliceText,
              byteLength: e.text.length,
              digest: sha256Hex(e.text),
              complete: true,
              ...(endByte < totalBytes ? { truncated: true as const, totalBytes } : {}),
              slice: { startByte, endByte, totalBytes, digest: sha256Hex(sliceText) },
            },
          ],
        };
      }
      const buf = Buffer.from(hugeText, "utf8");
      let end = Math.min(32_768, buf.byteLength);
      while (end < buf.byteLength && (buf[end]! & 0xc0) === 0x80) end -= 1;
      return {
        incarnation: "inc_real_x",
        after: 0,
        through: 1,
        totalEntries: 1,
        afterDigest: sha256Hex(""),
        prefixDigest: "1".repeat(64),
        quality: "verified",
        entries: [
          {
            stableId: rawEntries[0]!.stableId,
            ord: 0,
            role: "user",
            kind: "user",
            locator: "lh",
            groupIndex: 0,
            at: 1000,
            text: buf.subarray(0, end).toString("utf8"),
            byteLength: buf.byteLength,
            digest: sha256Hex(hugeText),
            complete: true,
            truncated: true as const,
            totalBytes: buf.byteLength,
            readHint: "long entry",
          },
        ],
      };
    },
  } as unknown as PluginApi;

  const port = createHostSourcePort(fakeApi, { now: () => 1_000 });
  const partial = await port.readRange({ installation: "main", nativeId: "huge-sess", after: 0, through: 1 });
  expect(partial.status).toBe("available");
  expect(partial.entries).toHaveLength(1);
  const entry = partial.entries[0]!;
  expect(partial.through).toBe(1);
  expect(entry.complete).toBe(true);
  expect(entry.truncated).toBe(true);
  expect(entry.totalBytes).toBe(Buffer.byteLength(hugeText, "utf8"));
  expect(entry.receivedBytes).toBe(Buffer.byteLength(entry.text, "utf8"));
  expect(entry.receivedBytes!).toBeLessThanOrEqual(512 * 1024);
  expect(entry.receivedBytes!).toBeLessThan(entry.totalBytes!);
  const bytes = await port.readRecordBytes({ installation: "main", nativeId: "huge-sess", incarnation: "inc_real_x", recordId: "rec_huge" });
  expect(bytes.status).toBe("available");
  expect(bytes.bytes!.byteLength).toBe(entry.receivedBytes!);

  // Incarnation changes mid-byte-slice assembly -> reject the read, never adopt the mismatched incarnation.
  sliceCalls = 0;
  mutateOnCall = 2;
  const changed = await port.readRange({ installation: "main", nativeId: "huge-sess", incarnation: "inc_real_x", after: 0, through: 1 });
  expect(changed.status).toBe("unreadable");
  expect(changed.reason).toBe("incarnation_changed_during_recovery");
  expect(changed.incarnation).toBe("inc_real_x");
  expect(changed.incarnation).not.toBe("inc_other");
  expect(changed.entries).toEqual([]);
});

test("skipped warm-handoff prompt+reply ordinals remain traversable across split reads and never enter capsule entries", async () => {
  const rawEntries = [
    { stableId: "rec_0", ord: 0, role: "user", kind: "user", locator: "l0", groupIndex: 0, at: 1000, text: "Carry over context", complete: true },
    { stableId: "rec_1", ord: 1, role: "user", kind: "user", locator: "l1", groupIndex: 0, at: 1001, text: "[CONTINUITY_HANDOFF] internal handoff prompt", complete: true },
    { stableId: "rec_2", ord: 2, role: "assistant", kind: "assistant", locator: "l2", groupIndex: 0, at: 1002, text: '{"title":"Internal handoff capsule"}', complete: true },
    { stableId: "rec_3", ord: 3, role: "user", kind: "user", locator: "l3", groupIndex: 0, at: 1003, text: "Fresh owner turn after handoff", complete: true },
  ];
  const digestAt = (count: number): string =>
    sha256Hex(
      rawEntries
        .slice(0, count)
        .map((e) => `${JSON.stringify([e.ord, e.stableId, e.kind, e.complete, sha256Hex(e.text)])}\n`)
        .join(""),
    );
  const fakeApi = {
    actionMeta(name: string) {
      if (name === "history.readRange") return { name };
      return undefined;
    },
    async call(ref: { name: string }, input: Record<string, unknown>) {
      if (ref.name !== "history.readRange") throw new Error(`unexpected ${ref.name}`);
      const after = Number(input.after ?? 0);
      const snapshotThrough = input.through === undefined ? rawEntries.length : Math.min(Number(input.through), rawEntries.length);
      return {
        incarnation: "inc_handoff",
        after,
        through: snapshotThrough,
        totalEntries: rawEntries.length,
        afterDigest: digestAt(after),
        prefixDigest: digestAt(snapshotThrough),
        quality: "verified",
        entries: rawEntries.slice(after, snapshotThrough).map((e) => ({
          ...e,
          byteLength: Buffer.byteLength(e.text, "utf8"),
          digest: sha256Hex(e.text),
        })),
      };
    },
  } as unknown as PluginApi;
  const port = createHostSourcePort(fakeApi, { now: () => 1_000 });

  const first = await port.readRange({ installation: "main", nativeId: "handoff", incarnation: "inc_handoff", after: 0, through: 1 });
  expect(first.through).toBe(1);
  expect(first.entries.map((e) => e.ord)).toEqual([0]);

  // Prompt arrives alone with an upper bound before its reply: it is skipped but its ordinal stays traversable.
  const promptOnly = await port.readRange({ installation: "main", nativeId: "handoff", incarnation: "inc_handoff", after: 1, through: 2 });
  expect(promptOnly.entries).toEqual([]);
  expect(promptOnly.through).toBe(2);
  expect(promptOnly.entries.some((e) => e.text.includes("CONTINUITY_HANDOFF"))).toBe(false);

  // Next read starts at the skipped reply; pending skip discards it and includes the fresh owner turn past both ords.
  const fresh = await port.readRange({ installation: "main", nativeId: "handoff", incarnation: "inc_handoff", after: 2, through: 4 });
  expect(fresh.entries.map((e) => ({ ord: e.ord, text: e.text }))).toEqual([{ ord: 3, text: "Fresh owner turn after handoff" }]);
  expect(fresh.through).toBe(4);
  expect(fresh.head).toBe(4);
  expect(fresh.prefixHash).toBe(digestAt(4));
  expect(fresh.entries.some((e) => e.text.includes("Internal handoff capsule"))).toBe(false);
});

test("long-entry byte-slice recovery validates stableId/digest per slice, retries transient mutation, and rejects persistent mutation", async () => {
  const longText = "Y".repeat(40_000);
  let mode: "transient" | "persistent" = "transient";
  let sliceCalls = 0;
  const fakeApi = {
    actionMeta(name: string) {
      if (name === "history.readRange") return { name };
      return undefined;
    },
    async call(ref: { name: string }, input: Record<string, unknown>) {
      if (ref.name !== "history.readRange") throw new Error(`unexpected ${ref.name}`);
      const buf = Buffer.from(longText, "utf8");
      const totalBytes = buf.byteLength;
      if (input.entryOrd !== undefined) {
        sliceCalls += 1;
        const startByte = Number(input.startByte ?? 0);
        let endByte = Math.min(totalBytes, startByte + 32_768);
        while (endByte < totalBytes && (buf[endByte]! & 0xc0) === 0x80) endByte -= 1;
        const sliceText = buf.subarray(startByte, endByte).toString("utf8");
        const mutated =
          mode === "persistent" ? startByte > 0 : sliceCalls === 2;
        return {
          incarnation: "inc_mut",
          after: 0,
          through: 1,
          totalEntries: 1,
          afterDigest: sha256Hex(""),
          prefixDigest: "2".repeat(64),
          quality: "verified",
          entries: [
            {
              stableId: mutated ? "rec_other" : "rec_mut",
              ord: 0,
              role: "user",
              kind: "user",
              locator: "lm",
              groupIndex: 0,
              at: 1000,
              text: sliceText,
              byteLength: totalBytes,
              digest: mutated ? "f".repeat(64) : sha256Hex(longText),
              complete: true,
              slice: { startByte, endByte, totalBytes, digest: sha256Hex(sliceText) },
            },
          ],
        };
      }
      const firstEnd = 32_768;
      return {
        incarnation: "inc_mut",
        after: 0,
        through: 1,
        totalEntries: 1,
        afterDigest: sha256Hex(""),
        prefixDigest: "2".repeat(64),
        quality: "verified",
        entries: [
          {
            stableId: "rec_mut",
            ord: 0,
            role: "user",
            kind: "user",
            locator: "lm",
            groupIndex: 0,
            at: 1000,
            text: buf.subarray(0, firstEnd).toString("utf8"),
            byteLength: totalBytes,
            digest: sha256Hex(longText),
            complete: true,
            truncated: true as const,
            totalBytes,
            readHint: "long entry",
          },
        ],
      };
    },
  } as unknown as PluginApi;

  const port = createHostSourcePort(fakeApi, { now: () => 1_000 });
  const retried = await port.readRange({ installation: "main", nativeId: "mut-sess", after: 0, through: 1 });
  expect(retried.status).toBe("available");
  expect(retried.entries[0]!.text).toBe(longText);
  expect(sliceCalls).toBe(4); // two slices per attempt, one retry after the transient mismatch

  sliceCalls = 0;
  mode = "persistent";
  const rejected = await port.readRange({ installation: "main", nativeId: "mut-sess", after: 0, through: 1 });
  expect(rejected.status).toBe("unreadable");
  expect(rejected.reason).toBe("entry_changed_during_recovery");
  expect(rejected.entries).toEqual([]);
  expect(rejected.incarnation).toBe("inc-1");
});

test("durable self-session identities survive restart hydration and keep ended observer sessions skipped", async () => {
  const { tx, client } = openTestTx();
  const db = {
    open: true,
    client,
    transaction: (fn: (inner: unknown) => unknown) => fn(tx),
  } as unknown as PluginDb;

  expect(selfSessionIdentities({ session: "s-obs-1", ref: "observer observer-session-1" }).sort()).toEqual([
    "observer observer-session-1",
    "observer:observer-session-1",
    "s-obs-1",
  ]);
  expect(persistSelfSession(db, { session: "s-obs-1", ref: "observer observer-session-1" }, 1_500)).toHaveLength(3);
  const memory = new Set<string>();
  rememberSelfSession(memory, db, { session: "s-obs-2", ref: "observer observer-session-2" }, 1_600);
  expect(memory.has("s-obs-2")).toBe(true);

  // Simulated hard restart: fresh in-memory set hydrated only from the host database.
  const targetSet = new Set<string>(["preexisting-key"]);
  const restarted = loadSelfSessions(db, targetSet);
  expect(restarted).toBe(targetSet);
  expect(restarted.has("preexisting-key")).toBe(true);
  // Fake/minimal DB objects without an explicit `open` flag still hydrate
  const minimalDb = { client, transaction: (fn: (inner: unknown) => unknown) => fn(tx) } as unknown as PluginDb;
  expect(loadSelfSessions(minimalDb).has("s-obs-1")).toBe(true);
  persistSelfSession(minimalDb, { session: "s-obs-min", ref: null }, 1_700);
  expect(restarted.has("s-obs-1")).toBe(true);
  expect(restarted.has("observer observer-session-1")).toBe(true);
  expect(restarted.has("observer:observer-session-1")).toBe(true);
  expect(restarted.has("s-obs-2")).toBe(true);
  expect(loadSelfSessions(undefined).size).toBe(0);

  // Post-restart reconcile listing still sees the ended observer session, but exact self identity marks it internal.
  const fakeApi = {
    actionMeta(name: string) {
      if (name === "session.list") return { name };
      return undefined;
    },
    async call(ref: { name: string }) {
      if (ref.name !== "session.list") throw new Error(`unexpected ${ref.name}`);
      return {
        total: 1,
        sessions: [
          {
            id: "s-obs-1",
            ref: "observer observer-session-1",
            title: "Continuity observer",
            context: "isolated",
            state: "ended",
            lastActivityAt: 1_400,
          },
        ],
        belongings: [],
      };
    },
  } as unknown as PluginApi;
  const port = createHostSourcePort(fakeApi, { selfSessions: restarted, now: () => 2_000 });
  const listed = await port.listMetadata({});
  expect(listed.items).toHaveLength(1);
  const item = listed.items[0]!;
  expect(item.classification?.isContinuityInternal).toBe(true);
  expect(classifySource(item.classification!)).toMatchObject({ kind: "ephemeral", skip: true });
});
