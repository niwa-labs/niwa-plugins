import { randomUUID } from "node:crypto";
import { afterEach, expect, test } from "bun:test";

import type { Board, Capsule, Cite, Job, Source } from "../src/index.ts";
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
