import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, test } from "bun:test";

import { stableJson } from "@niwa-labs/niwa/core";
import { BatchCommitted, MemoryRefusal } from "../src/index.ts";
import type { BatchCommitInput, BatchCommitReceipt, NoteView, PageView } from "../src/records.ts";
import { bob, closeAll, dataOf, memoryHost, owner, rin } from "./fixtures/host.ts";

afterEach(closeAll);

function hashPayload(payload: Omit<BatchCommitInput, "payloadHash">): string {
  return createHash("sha256").update(stableJson(payload)).digest("hex");
}

function makeBatch(partial: Omit<BatchCommitInput, "payloadHash" | "operation"> & { operation?: string }): BatchCommitInput {
  const operation = partial.operation ?? randomUUID();
  const body = { ...partial, operation };
  return { ...body, payloadHash: hashPayload(body) };
}

test("commits all 6 mutation kinds atomically with temp-note placement and reads back via page.get, search, and context", async () => {
  const project = "/work/ncode";
  const ncodeAgent = { kind: "agent" as const, id: "ncode-agent" };
  const otherAgent = { kind: "agent" as const, id: "other-agent" };
  const host = await memoryHost(
    {},
    {
      agents: [
        { name: "rin", harness: "h", prompt: "p" },
        { name: "ncode-agent", harness: "h", prompt: "p", project: { cwd: project } },
        { name: "other-agent", harness: "h", prompt: "p", project: { cwd: "/work/other" } },
      ],
    },
  );

  // Seed one note with private detail to verify note.correct preserves detail, and another to retract.
  const existing = await host.as<{ note: string }>(rin, "memory.note", {
    text: "Ncode uses legacy transport v1.",
    detail: "Private benchmark log from local machine.",
    about: "work",
    project,
  });
  const obsolete = await host.as<{ note: string }>(rin, "memory.note", {
    text: "Temporary debug flag stays enabled.",
    about: "work",
    project,
  });
  await host.as(rin, "memory.page.write", { page: "ncode/overview", title: "Ncode Overview", project });
  await host.as(rin, "memory.page.item.put", {
    page: "ncode/overview",
    item: "obsolete-slot",
    note: obsolete.note,
    position: 0,
    revision: 1,
  });

  const batch = makeBatch({
    memory: "rin",
    project,
    expected: [
      { kind: "note", id: existing.note, rev: 1 },
      { kind: "note", id: obsolete.note, rev: 1 },
      { kind: "page", id: "ncode/overview", rev: 2 },
      { kind: "page", id: "ncode/acp", rev: null },
    ],
    mutations: [
      {
        kind: "note.create",
        temp: "tmp-acp",
        text: "Ncode ACP smoke passed on local stable build.",
        about: "work",
        sourceRecord: "dec-001",
      },
      {
        kind: "note.correct",
        note: existing.note,
        text: "Ncode migrated from legacy transport v1 to ACP v2.",
        sourceRecord: "dec-001",
      },
      {
        kind: "item.remove",
        page: "ncode/overview",
        item: "obsolete-slot",
      },
      {
        kind: "note.retract",
        note: obsolete.note,
        reason: "Superseded after debug cleanup",
      },
      {
        kind: "page.create",
        page: "ncode/acp",
        title: "Ncode ACP Status",
      },
      {
        kind: "item.put",
        page: "ncode/acp",
        item: "smoke",
        noteOrTemp: "tmp-acp",
        position: 0,
        context: "Verified by owner review",
      },
      {
        kind: "item.put",
        page: "ncode/overview",
        item: "transport",
        noteOrTemp: existing.note,
        position: 1,
      },
    ],
  });

  const receipt = await host.as<BatchCommitReceipt>(owner, "memory.batch.commit", batch);
  expect(receipt.operation).toBe(batch.operation);
  expect(receipt.payloadHash).toBe(batch.payloadHash);
  expect(receipt.receiptId).toMatch(/^rcpt-[0-9a-f]{16}$/);
  expect(receipt.seq).toBeGreaterThan(0);
  expect(receipt.created).toHaveLength(1);
  const createdNoteId = receipt.created[0]!.note;
  expect(receipt.created[0]!.temp).toBe("tmp-acp");

  // Verify final versions returned in receipt.
  expect(receipt.versions).toEqual(
    expect.arrayContaining([
      { kind: "note", id: createdNoteId, rev: 1 },
      { kind: "note", id: existing.note, rev: 2 },
      { kind: "note", id: obsolete.note, rev: 1 },
      { kind: "page", id: "ncode/acp", rev: 2 },
      { kind: "page", id: "ncode/overview", rev: 4 },
    ]),
  );

  // Verify created note is live, uses record provenance, and is NOT upgraded to verbatim owner word.
  const createdNote = await host.as<NoteView>(owner, "memory.get", { memory: "rin", note: createdNoteId });
  expect(createdNote).toMatchObject({
    text: "Ncode ACP smoke passed on local stable build.",
    about: "work",
    project,
    status: "live",
    confirmed: false,
    revision: 1,
    source: { kind: "record", record: "dec-001" },
  });

  // Verify corrected note bumped revision and preserved private detail.
  const correctedNote = await host.as<NoteView>(owner, "memory.get", { memory: "rin", note: existing.note });
  expect(correctedNote).toMatchObject({
    text: "Ncode migrated from legacy transport v1 to ACP v2.",
    detail: "Private benchmark log from local machine.",
    status: "live",
    confirmed: false,
    revision: 2,
    source: { kind: "record", record: "dec-001" },
  });

  // Verify retracted note is retracted.
  const retractedNote = await host.as<NoteView>(owner, "memory.get", { memory: "rin", note: obsolete.note });
  expect(retractedNote.status).toBe("retracted");

  // Verify readable through existing memory.page.get, memory.search, and memory.context.
  const acpPage = await host.as<PageView>(rin, "memory.page.get", { page: "ncode/acp" });
  expect(acpPage.title).toBe("Ncode ACP Status");
  expect(acpPage.revision).toBe(2);
  expect(acpPage.items).toHaveLength(1);
  expect(acpPage.items[0]).toMatchObject({
    item: "smoke",
    note: createdNoteId,
    text: "Ncode ACP smoke passed on local stable build.",
    context: "Verified by owner review",
  });

  const overviewPage = await host.as<PageView>(rin, "memory.page.get", { page: "ncode/overview" });
  expect(overviewPage.items.map((i) => i.item)).toEqual(["transport"]);

  const searchRes = await host.as<{ hits: Array<{ kind: string; id: string }> }>(rin, "memory.search", {
    query: "ACP smoke",
    project,
  });
  expect(searchRes.hits.some((h) => h.kind === "note" && h.id === createdNoteId)).toBe(true);
  expect(searchRes.hits.some((h) => h.kind === "page" && h.id === "ncode/acp")).toBe(true);

  // Authorized context read for the project returns the committed work note; another project does not.
  const ctxSame = await host.as<{ items: Array<{ note: string }> }>(ncodeAgent, "memory.context", {
    memory: "rin",
    query: "ACP smoke",
    purpose: "Check integration readiness",
    project,
    at: receipt.seq,
  });
  expect(ctxSame.items.map((i) => i.note)).toContain(createdNoteId);

  const ctxOther = await host.as<{ items: Array<{ note: string }> }>(otherAgent, "memory.context", {
    memory: "rin",
    query: "ACP smoke",
    purpose: "Check integration readiness",
    project: "/work/other",
    at: receipt.seq,
  });
  expect(ctxOther.items).toEqual([]);

  // Commit marker journal record was emitted.
  const records = await host.records();
  const markers = dataOf(records, BatchCommitted.name);
  expect(markers).toHaveLength(1);
  expect(markers[0]).toMatchObject({
    memory: "rin",
    operation: batch.operation,
    payloadHash: batch.payloadHash,
    receiptId: receipt.receiptId,
    createdCount: 1,
    mutationCount: 7,
  });

  // Restart host and verify receipt and data persist cleanly.
  const reopened = await memoryHost({}, { home: await host.leave() });
  const replay = await reopened.as<BatchCommitReceipt>(owner, "memory.batch.commit", batch);
  expect(replay).toEqual(receipt);
  const pageAfterRestart = await reopened.as<PageView>(rin, "memory.page.get", { page: "ncode/acp" });
  expect(pageAfterRestart.items[0]?.note).toBe(createdNoteId);
});

test("CAS mismatch aborts with zero partial writes and reports stale IDs", async () => {
  const host = await memoryHost();
  const { note } = await host.as<{ note: string }>(rin, "memory.note", {
    text: "Original conclusion.",
    about: "work",
  });
  await host.as(rin, "memory.correct", { note, text: "Updated conclusion." }); // now rev 2
  await host.as(rin, "memory.page.write", { page: "existing-page", title: "Existing" });

  const beforeRecords = (await host.records()).length;

  const batch = makeBatch({
    memory: "rin",
    expected: [
      { kind: "note", id: note, rev: 1 }, // stale: actual is 2
      { kind: "page", id: "existing-page", rev: null }, // stale: already exists
    ],
    mutations: [
      {
        kind: "note.create",
        temp: "t1",
        text: "Should never be created.",
        about: "work",
        sourceRecord: "dec-stale",
      },
      {
        kind: "note.correct",
        note,
        text: "Should never overwrite.",
        sourceRecord: "dec-stale",
      },
    ],
  });

  let caught: unknown;
  try {
    await host.as(owner, "memory.batch.commit", batch);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(MemoryRefusal);
  const refusal = caught as MemoryRefusal;
  expect(refusal.code).toBe("stale-batch");
  expect(refusal.staleIds).toEqual(expect.arrayContaining([note, "existing-page"]));

  // Zero writes and zero new journal records.
  expect((await host.records()).length).toBe(beforeRecords);
  const still = await host.as<NoteView>(rin, "memory.get", { note });
  expect(still.text).toBe("Updated conclusion.");
  expect(still.revision).toBe(2);
  const list = await host.as<{ notes: Array<{ note: string }> }>(rin, "memory.list", {});
  expect(list.notes.map((n) => n.note)).toEqual([note]);
});

test("mid-batch failure rolls back earlier mutations in the same batch", async () => {
  const host = await memoryHost();
  await host.as(rin, "memory.page.write", { page: "p1", title: "Page 1" });
  const beforeRecords = (await host.records()).length;

  const batch = makeBatch({
    memory: "rin",
    expected: [{ kind: "page", id: "p1", rev: 1 }],
    mutations: [
      {
        kind: "note.create",
        temp: "t1",
        text: "Created before failure",
        about: "work",
        sourceRecord: "dec-rollback",
      },
      {
        kind: "item.put",
        page: "p1",
        item: "slot-1",
        noteOrTemp: "t1",
        position: 0,
      },
      {
        kind: "item.remove",
        page: "p1",
        item: "does-not-exist", // forces rollback mid-batch
      },
    ],
  });

  await expect(host.as(owner, "memory.batch.commit", batch)).rejects.toThrow(/has no item does-not-exist/);

  // Nothing persisted in SQLite or journal.
  expect((await host.records()).length).toBe(beforeRecords);
  const list = await host.as<{ notes: unknown[] }>(rin, "memory.list", {});
  expect(list.notes).toHaveLength(0);
  const p1 = await host.as<PageView>(rin, "memory.page.get", { page: "p1" });
  expect(p1.revision).toBe(1);
  expect(p1.items).toHaveLength(0);
});

test("idempotent retry returns identical receipt and different payloadHash with same operation rejects", async () => {
  const host = await memoryHost();
  const operation = randomUUID();
  const batch1 = makeBatch({
    operation,
    memory: "rin",
    expected: [],
    mutations: [
      {
        kind: "note.create",
        temp: "t1",
        text: "Idempotent note text.",
        about: "work",
        sourceRecord: "dec-idem",
      },
    ],
  });

  const first = await host.as<BatchCommitReceipt>(owner, "memory.batch.commit", batch1);
  const recordsAfterFirst = (await host.records()).length;

  // Exact retry returns identical receipt without writing again.
  const second = await host.as<BatchCommitReceipt>(owner, "memory.batch.commit", batch1);
  expect(second).toEqual(first);
  expect((await host.records()).length).toBe(recordsAfterFirst);

  // Same operation with different payloadHash fails with idempotency conflict.
  const batchDifferent = makeBatch({
    operation,
    memory: "rin",
    expected: [],
    mutations: [
      {
        kind: "note.create",
        temp: "t1",
        text: "Different note text under same operation UUID.",
        about: "work",
        sourceRecord: "dec-idem",
      },
    ],
  });
  let caught: unknown;
  try {
    await host.as(owner, "memory.batch.commit", batchDifferent);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(MemoryRefusal);
  expect((caught as MemoryRefusal).code).toBe("idempotency-conflict");
});

test("rejects non-owner callers and rejects silent dedup against an unreferenced live note", async () => {
  const host = await memoryHost();
  const existing = await host.as<{ note: string }>(rin, "memory.note", {
    text: "Use bun test for verification.",
    about: "work",
  });

  const batch = makeBatch({
    memory: "rin",
    expected: [],
    mutations: [
      {
        kind: "note.create",
        temp: "dup",
        text: "use bun test for verification",
        about: "work",
        sourceRecord: "dec-dup",
      },
    ],
  });

  // Agents and unbound callers are rejected.
  await expect(host.as(rin, "memory.batch.commit", batch)).rejects.toThrow(/only the owner/);
  await expect(host.as(bob, "memory.batch.commit", batch)).rejects.toThrow(/only the owner/);
  await expect(host.as(undefined, "memory.batch.commit", batch)).rejects.toThrow(/only the owner/);

  // Owner call hits dedup check -> returns stale with existing note id instead of silent merge.
  let caught: unknown;
  try {
    await host.as(owner, "memory.batch.commit", batch);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(MemoryRefusal);
  expect((caught as MemoryRefusal).code).toBe("stale-batch");
  expect((caught as MemoryRefusal).staleIds).toEqual([existing.note]);
});
