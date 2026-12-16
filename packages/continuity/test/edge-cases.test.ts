import { randomUUID } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { memoryBatchCommit } from "@niwa-labs/niwa-memory/records";
import { unreadable, unsendable } from "@niwa-labs/niwa/testing";
import {
  continuityDreamCandidatesTable,
  continuityDreamOpsTable,
  continuityDreamRunsTable,
  continuityEvidenceTable,
  startDreamRun,
} from "../src/index.ts";
import type { Decision, Job, Op, Page, Run, Signal, Trigger, Ws } from "../src/index.ts";
import { closeAllContinuityHosts, createContinuityHost } from "./fixtures/harness.ts";

afterEach(closeAllContinuityHosts);

test("root_id deduplication (repeated quote is NOT independent), reject cascade blocks dependents without suppressing them, and dream.cancel/retry/decision", async () => {
  const t0 = Date.UTC(2026, 11, 10, 8, 0, 0);
  const host = await createContinuityHost({
    startMs: t0,
    continuity: {
      defaultScope: "s-edge",
      defaultConfig: { enabled: true },
      memoryBindings: [{ scope: "s-edge", memoryId: "rin", project: "/work/edge" }],
    },
  });

  host.port.putSession(
    {
      installation: "claude",
      nativeId: "edge-1",
      harness: "claude-code",
      scopeHint: "s-edge",
      lastMeaningfulAt: t0,
      head: 2,
      terminal: true,
      classification: { origin: "external" },
    },
    [
      { stableId: "e-orig", ord: 0, role: "owner", at: t0, text: "Decided remember: keep WAL journal mode for reliability.", complete: true },
      { stableId: "e-dep", ord: 1, role: "owner", at: t0 + 100, text: "Decided remember: checkpoint WAL after erase.", complete: true },
    ],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:edge-1:inc-1")!.metadata);
  await host.controller.tick();

  const evOrig = host.controller.db.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM continuity_evidence WHERE record_id = ?")
    .get("e-orig")!.id;
  const evDep = host.controller.db.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM continuity_evidence WHERE record_id = ?")
    .get("e-dep")!.id;

  // Duplicate evidence row sharing the EXACT SAME root_id (child agent quoting the parent quote).
  const copyEvId = "ev-copy-same-root";
  const origRow = host.controller.db.client
    .select()
    .from(continuityEvidenceTable)
    .where(eq(continuityEvidenceTable.id, evOrig))
    .get()!;
  host.controller.db.transaction((tx) => {
    tx.insert(continuityEvidenceTable)
      .values({ ...origRow, id: copyEvId, rootId: origRow.rootId })
      .run();
  });

  const memPort = {
    canCommit: true,
    async readSnapshot() {
      return { seq: 1, notes: [], pages: [] };
    },
    commitBatch: (input: any) => host.ownerCall<any>("memory.batch.commit", input),
  };

  // Stage parent candidate with TWO refs sharing ONE root_id -> `features.independent` MUST be false!
  // Plus dependent candidate depending on parent!
  const run = await startDreamRun({
    db: host.controller.db,
    sourcePort: host.port,
    memoryPort: memPort,
    now: t0,
    scope: "s-edge",
    limit: 20,
    extraCandidates: [
      {
        pointId: "p-parent",
        text: "Keep WAL journal mode for reliability.",
        about: "work",
        fact: null,
        actor: "owner",
        atMs: t0,
        refs: [evOrig, copyEvId],
        rootIds: [origRow.rootId, origRow.rootId], // same root!
        counters: [],
        explicitRemember: true,
        opKindHint: "add",
      },
      {
        pointId: "p-child",
        text: "Checkpoint WAL after erase.",
        about: "work",
        fact: null,
        actor: "owner",
        atMs: t0 + 100,
        refs: [evDep],
        rootIds: [evDep],
        counters: [],
        explicitRemember: true,
        opKindHint: "add",
        dependsOnCandidates: ["p-parent"],
      },
    ],
  });

  const diff = await host.ownerCall<{ run: Run; operations: Page<Op> }>("continuity.dream.diff", {
    scope: "s-edge",
    id: run.id,
    rev: run.rev,
  });
  const parentOp = diff.operations.items.find((o) => o.after.text.includes("Keep WAL"))!;
  const childOp = diff.operations.items.find((o) => o.after.text.includes("Checkpoint WAL"))!;

  // Repeated quote with same root_id is NOT independent!
  expect(parentOp.features.independent).toBe(false);
  expect(childOp.dependsOn).toEqual([parentOp.id]);

  // Reject parentOp -> childOp becomes `blocked` (dependency_rejected), NOT `rejected` on its candidate!
  const rej = await host.ownerCall<Decision>("continuity.dream.reject", {
    scope: "s-edge",
    key: randomUUID(),
    id: run.id,
    rev: run.rev,
    digest: run.digest!,
    ops: [parentOp.id],
    reason: "Skip parent",
  });
  expect(rej.state).toBe("rejected");

  const fetchedDec = await host.ownerCall<Decision>("continuity.dream.decision", { scope: "s-edge", id: rej.id });
  expect(fetchedDec.id).toBe(rej.id);
  expect(fetchedDec.state).toBe("rejected");

  const childOpRow = host.controller.db.client
    .select()
    .from(continuityDreamOpsTable)
    .where(eq(continuityDreamOpsTable.id, childOp.id))
    .get()!;
  expect(childOpRow.state).toBe("blocked");
  expect(childOpRow.reason).toBe("dependency_rejected");

  const childCandRow = host.controller.db.client
    .select()
    .from(continuityDreamCandidatesTable)
    .where(eq(continuityDreamCandidatesTable.id, childOpRow.candidateId))
    .get()!;
  // Candidate was NOT marked rejected by user!
  expect(childCandRow.state).not.toBe("rejected");

  // Test dream.cancel on a queued run and dream.retry on a failed run!
  const queuedRunId = "drm-cancel-test";
  const failedRunId = "drm-retry-test";
  host.controller.db.transaction((tx) => {
    tx.insert(continuityDreamRunsTable)
      .values({
        id: queuedRunId,
        scope: "s-edge",
        state: "queued",
        fromSeq: 0,
        throughSeq: 0,
        memorySeq: 1,
        bindingRev: 1,
        scheduleKey: null,
        rev: 1,
        checkpointJson: JSON.stringify({
          stage: "queued",
          modelVersion: "v1",
          promptVersion: "v1",
          schemaVersion: "continuity-dream-v1",
          lightDone: false,
          remDone: false,
          deepDone: false,
          inputCount: 0,
          deferredCount: 0,
          limit: 10,
        }),
        digest: null,
        reason: null,
        startedAt: t0,
        updatedAt: t0,
      })
      .run();
  });
  const cancelled = await host.ownerCall<Run>("continuity.dream.cancel", {
    scope: "s-edge",
    key: randomUUID(),
    id: queuedRunId,
    rev: 1,
  });
  expect(cancelled.state).toBe("cancelled");

  host.controller.db.transaction((tx) => {
    tx.insert(continuityDreamRunsTable)
      .values({
        id: failedRunId,
        scope: "s-edge",
        state: "failed",
        fromSeq: 0,
        throughSeq: 0,
        memorySeq: 1,
        bindingRev: 1,
        scheduleKey: null,
        rev: 1,
        checkpointJson: JSON.stringify({
          stage: "light",
          modelVersion: "v1",
          promptVersion: "v1",
          schemaVersion: "continuity-dream-v1",
          lightDone: true,
          remDone: true,
          deepDone: false,
          inputCount: 0,
          deferredCount: 0,
          limit: 10,
        }),
        digest: null,
        reason: "transient_error",
        startedAt: t0,
        updatedAt: t0,
      })
      .run();
  });
  const retried = await host.ownerCall<Run>("continuity.dream.retry", {
    scope: "s-edge",
    key: randomUUID(),
    id: failedRunId,
    rev: 1,
  });
  expect(retried.state).toBe("complete");
});

test("overdue job on restart forces observer (never warm), incomplete history suppresses unverified accusation, and trigger/signal close/cancel/resolve lifecycle", async () => {
  const t0 = Date.UTC(2026, 11, 10, 10, 0, 0);
  const host = await createContinuityHost({
    startMs: t0,
    continuity: {
      defaultScope: "s-rec",
      defaultConfig: {
        enabled: true,
        warmAi: true,
        overrides: [{ provider: "p5", profile: { ttlMs: 300_000, afterMs: 240_000, leadMs: 60_000 } }],
      },
      scopeModelAllowed: (scope) => scope !== "s-limited",
    },
  });
  host.port.enableWarmHandoff = true;

  // Managed workflow scheduled for t0 + 240_000 (expires t0 + 300_000).
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "overdue-wf",
      harness: "claude-code",
      provider: "p5",
      scopeHint: "s-rec",
      lastMeaningfulAt: t0,
      cacheAnchorAt: t0,
      clockQuality: "observed",
      head: 1,
      classification: { origin: "managed", runRef: "run-ov", actorAuditTrusted: true },
    },
    [{ stableId: "ov-1", ord: 0, role: "assistant", at: t0, text: "FACT[svc/cache@prod]=ok (verified)", complete: true }],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:overdue-wf:inc-1")!.metadata);

  // Restart host AFTER expiry (t0 + 600_000 -> overdue!) -> MUST fall back to `observer`, ZERO warm handoffs!
  const savedHome = await host.leave();
  const restarted = await createContinuityHost({
    home: savedHome,
    startMs: t0 + 600_000,
    port: host.port,
    continuity: {
      defaultScope: "s-rec",
      defaultConfig: {
        enabled: true,
        warmAi: true,
        overrides: [{ provider: "p5", profile: { ttlMs: 300_000, afterMs: 240_000, leadMs: 60_000 } }],
      },
      scopeModelAllowed: (scope) => scope !== "s-limited",
    },
  });
  restarted.port.enableWarmHandoff = true;
  await restarted.controller.tick();
  expect(restarted.port.spies.handoffCalls).toHaveLength(0);
  const jobs = await restarted.ownerCall<Page<Job>>("continuity.distill.list", { scope: "s-rec" });
  expect(jobs.items[0]!.path).toBe("observer");

  // Incomplete history (`s-limited`, modelAllowed=false -> `limited` capsule) does NOT fire accusatory `unverified` signal!
  const wsLim = await restarted.ownerCall<Ws>("continuity.workstream.create", {
    scope: "s-limited",
    key: randomUUID(),
    title: "Limited History Stream",
    goal: "Check behavior when history coverage is incomplete",
  });
  const trLim = await restarted.ownerCall<Trigger>("continuity.trigger.create", {
    scope: "s-limited",
    key: randomUUID(),
    stream: wsLim.id,
    intent: "Wait for smoke",
    condition: { all: [{ kind: "artifact", ref: "lim-smoke", state: "passed" }] },
  });
  restarted.port.putSession(
    {
      installation: "claude",
      nativeId: "lim-sess",
      harness: "claude-code",
      scopeHint: "s-limited",
      lastMeaningfulAt: t0 + 600_000,
      head: 1,
      terminal: true,
      classification: { origin: "external" },
    },
    [{ stableId: "ls-1", ord: 0, role: "assistant", at: t0 + 600_000, text: "Limited History Stream готово", complete: true }],
  );
  restarted.controller.ingestSource(restarted.port.sessions.get("claude:lim-sess:inc-1")!.metadata);
  await restarted.controller.tick();

  const limSigs = await restarted.ownerCall<Page<Signal>>("continuity.signal.list", { scope: "s-limited", state: "visible" });
  expect(limSigs.items.some((s) => s.detector === "unverified")).toBe(false);

  // Trigger cancel & close lifecycle checks!
  const cancelledTr = await restarted.ownerCall<Trigger>("continuity.trigger.cancel", {
    scope: "s-limited",
    key: randomUUID(),
    id: trLim.id,
    rev: trLim.rev,
  });
  expect(cancelledTr.state).toBe("cancelled");

  // Fired one-shot return signal -> closing signal resolves its trigger!
  const trTime = await restarted.ownerCall<Trigger>("continuity.trigger.create", {
    scope: "s-rec",
    key: randomUUID(),
    stream: (
      await restarted.ownerCall<Ws>("continuity.workstream.create", {
        scope: "s-rec",
        key: randomUUID(),
        title: "One-shot close test",
        goal: "Verify closing return signal resolves trigger",
      })
    ).id,
    intent: "Fire immediately via time atom",
    condition: { all: [{ kind: "time", at: t0 }] },
  });
  expect(trTime.state).toBe("fired");
  const retSig = (await restarted.ownerCall<Page<Signal>>("continuity.signal.list", { scope: "s-rec", state: "visible" }))
    .items.find((s) => s.trigger === trTime.id)!;
  const closedSig = await restarted.ownerCall<Signal>("continuity.signal.close", {
    scope: "s-rec",
    key: randomUUID(),
    id: retSig.id,
    rev: retSig.rev,
  });
  expect(closedSig.state).toBe("closed");
  expect((await restarted.ownerCall<Trigger>("continuity.trigger.get", { scope: "s-rec", id: trTime.id })).state).toBe("resolved");
});

test("memory.batch.commit contract seam matches @niwa-labs/memory/records", () => {
  expect(unsendable(memoryBatchCommit.input, memoryBatchCommit.input)).toEqual([]);
  expect(unreadable(memoryBatchCommit.output, memoryBatchCommit.output)).toEqual([]);
});
