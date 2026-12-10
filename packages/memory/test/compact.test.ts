// Compact contracts for memory: bounded lists, opaque cursors, chunked reads, search filters,
// pinned page snapshots, consolidation receipt pagination, plugin summary, and internal hiding.

import { afterEach, expect, test } from "bun:test";

import { bob, closeAll, memoryHost, owner, rin } from "./fixtures/host.ts";

afterEach(closeAll);

test("memory plugin exposes summary and hides memory._record as internal", async () => {
  const host = await memoryHost();
  const raw = await host.host.describe();
  const memoryPlugin = raw.plugins?.find((p) => p.name === "memory");
  expect(memoryPlugin?.summary).toBe("Agent long-term notes, pages, search, and context");
  expect(memoryPlugin?.skill).toBe("niwa-memory");
  expect(raw.actions.find((a) => a.name === "memory._record")?.internal).toBe(true);
  const catalog = (await host.as<{ actions: Array<{ name: string }> }>(owner, "niwa.describe", {
    prefix: "memory.",
    limit: 100,
  })) as { actions: Array<{ name: string }> };
  expect(catalog.actions.map((a) => a.name)).not.toContain("memory._record");
});

test("memory.list paginates newest-changed-first, previews long text, supports filters, and rejects invalid limits", async () => {
  const host = await memoryHost();
  const longText = "A".repeat(320);
  const ids: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    const res = await host.as<{ note: string }>(rin, "memory.note", {
      text: i === 11 ? longText : `Note number ${String(i)}`,
      detail: i === 11 ? "Private backing detail." : undefined,
      about: i % 2 === 0 ? "owner" : "work",
    });
    ids.push(res.note);
  }
  await host.as(owner, "memory.confirm", { memory: "rin", note: ids[0]! });
  await host.as(rin, "memory.lift", { note: ids[1]! });

  // Default limit is 10, newest-changed first (ids[1] lifted last, ids[0] confirmed before it, then ids[11]..ids[4]).
  const page1 = await host.as<{
    memory: string;
    notes: Array<{
      note: string;
      text: string;
      truncated?: true;
      totalChars?: number;
      detail?: string;
      hasDetail?: true;
      top?: true;
      confirmed?: true;
      status?: string;
      memory?: string;
    }>;
    total?: number;
    nextCursor?: string;
    hasMore?: true;
  }>(rin, "memory.list", {});
  expect(page1.memory).toBe("rin");
  expect(page1.notes).toHaveLength(10);
  expect(page1.total).toBe(12);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).toBeDefined();
  expect(page1.notes[0]?.note).toBe(ids[1]);
  expect(page1.notes[0]?.top).toBe(true);
  expect(page1.notes[1]?.note).toBe(ids[0]);
  expect(page1.notes[1]?.confirmed).toBe(true);
  // Long note is previewed to 240 chars with truncated flag and hasDetail, without repeating memory or status.
  const longRow = page1.notes.find((n) => n.note === ids[11])!;
  expect(longRow.truncated).toBe(true);
  expect(longRow.totalChars).toBe(320);
  expect(longRow.text.length).toBeLessThanOrEqual(240);
  expect(longRow.hasDetail).toBe(true);
  expect(longRow.detail).toBeUndefined();
  expect("status" in longRow).toBe(false);
  expect("memory" in longRow).toBe(false);

  const page2 = await host.as<typeof page1>(rin, "memory.list", { cursor: page1.nextCursor });
  expect(page2.notes).toHaveLength(2);
  expect(page2.hasMore).toBeUndefined();
  expect(page2.nextCursor).toBeUndefined();
  expect(new Set([...page1.notes, ...page2.notes].map((n) => n.note)).size).toBe(12);

  // includeDetail returns full text and detail for authorized home reader.
  const withDetail = await host.as<typeof page1>(rin, "memory.list", { includeDetail: true, limit: 10 });
  const fullLong = withDetail.notes.find((n) => n.note === ids[11])!;
  expect(fullLong.text).toBe(longText);
  expect(fullLong.truncated).toBeUndefined();
  expect(fullLong.detail).toBe("Private backing detail.");

  // topOnly and confirmed filters work.
  expect((await host.as<typeof page1>(rin, "memory.list", { topOnly: true })).notes.map((n) => n.note)).toEqual([ids[1]!]);
  expect((await host.as<typeof page1>(rin, "memory.list", { confirmed: true })).notes.map((n) => n.note)).toEqual([ids[0]!]);

  // Strict limit validation & mismatched filter cursor rejection.
  await expect(host.as(rin, "memory.list", { limit: 0 })).rejects.toThrow();
  await expect(host.as(rin, "memory.list", { limit: 101 })).rejects.toThrow();
  await expect(host.as(rin, "memory.list", { about: "owner", cursor: page1.nextCursor })).rejects.toThrow();
});

test("memory.get chunks large detail and text fields on UTF-8 boundaries and enforces ACL", async () => {
  const host = await memoryHost();
  const detail = "Ж".repeat(1200); // 2400 UTF-8 bytes
  const { note } = await host.as<{ note: string }>(rin, "memory.note", { text: "Summary line.", detail });

  await expect(host.as(bob, "memory.get", { memory: "rin", note, field: "detail" })).rejects.toThrow(/only its own memory/);
  await expect(host.as(rin, "memory.get", { note, offsetBytes: 0 })).rejects.toThrow(/require field/);

  let offset: number | undefined = 0;
  let assembled = "";
  while (offset !== undefined) {
    const res: { detail?: string; chunk?: { field: string; text: string; nextOffsetBytes?: number; totalBytes: number } } =
      await host.as(rin, "memory.get", {
        note,
        field: "detail",
        offsetBytes: offset,
        maxBytes: 1024,
      });
    expect(res.detail).toBeUndefined();
    expect(res.chunk?.field).toBe("detail");
    expect(res.chunk?.totalBytes).toBe(Buffer.byteLength(detail, "utf8"));
    assembled += res.chunk!.text;
    offset = res.chunk!.nextOffsetBytes;
  }
  expect(assembled).toBe(detail);
});

test("memory.search filters by kind and about before ranking and previews long hits to 280 chars", async () => {
  const host = await memoryHost();
  const longNote = `Deploy procedure: ${"step ".repeat(80)}end.`;
  const ownerNote = await host.as<{ note: string }>(rin, "memory.note", { text: "Deploy alerts only on weekdays.", about: "owner" });
  const workNote = await host.as<{ note: string }>(rin, "memory.note", { text: longNote, about: "work" });
  await host.as(rin, "memory.page.write", { page: "deploy-guide", title: "Deploy Guide" });
  await host.as(rin, "memory.page.item.put", { page: "deploy-guide", item: "w", note: workNote.note, position: 0 });

  const notesOnly = await host.as<{ hits: Array<{ kind: string; id: string; text: string; truncated?: true }> }>(rin, "memory.search", {
    query: "deploy",
    kind: "note",
  });
  expect(notesOnly.hits.every((h) => h.kind === "note")).toBe(true);
  const longHit = notesOnly.hits.find((h) => h.id === workNote.note)!;
  expect(longHit.truncated).toBe(true);
  expect(longHit.text.length).toBeLessThanOrEqual(280);

  const ownerOnly = await host.as<typeof notesOnly>(rin, "memory.search", { query: "deploy", about: "owner" });
  expect(ownerOnly.hits.map((h) => h.id)).toEqual([ownerNote.note]);

  const pagesOnly = await host.as<typeof notesOnly>(rin, "memory.search", { query: "deploy", kind: "page" });
  expect(pagesOnly.hits.map((h) => h.id)).toEqual(["deploy-guide"]);
});

test("memory.page.list and memory.page.get paginate cleanly with pinned snapshot", async () => {
  const host = await memoryHost();
  for (const slug of ["alpha", "beta", "gamma"]) {
    await host.as(rin, "memory.page.write", { page: slug, title: `Title ${slug}` });
  }
  const p1 = await host.as<{ memory: string; pages: Array<{ page: string; title: string; revision: number }>; nextCursor?: string; hasMore?: true }>(
    rin,
    "memory.page.list",
    { limit: 2 },
  );
  expect(p1.pages.map((p) => p.page)).toEqual(["alpha", "beta"]);
  expect(p1.hasMore).toBe(true);
  expect("memory" in p1.pages[0]!).toBe(false);
  const p2 = await host.as<typeof p1>(rin, "memory.page.list", { limit: 2, cursor: p1.nextCursor });
  expect(p2.pages.map((p) => p.page)).toEqual(["gamma"]);
  expect(p2.hasMore).toBeUndefined();

  // Page items pagination with mid-pagination mutation pinned to snapshot.
  const { note } = await host.as<{ note: string }>(rin, "memory.note", { text: "Shared item note." });
  for (let i = 0; i < 4; i += 1) {
    await host.as(rin, "memory.page.item.put", { page: "alpha", item: `item-${String(i)}`, note, position: i });
  }
  const pg1 = await host.as<{ revision: number; totalItems: number; items: Array<{ item: string }>; nextCursor?: string; hasMore?: true }>(
    rin,
    "memory.page.get",
    { page: "alpha", limit: 2 },
  );
  expect(pg1.totalItems).toBe(4);
  expect(pg1.items.map((i) => i.item)).toEqual(["item-0", "item-1"]);
  expect(pg1.hasMore).toBe(true);

  // Add a 5th item after page 1; page 2 via cursor stays on pinned snapshot!
  await host.as(rin, "memory.page.item.put", { page: "alpha", item: "item-4", note, position: 4 });
  const pg2 = await host.as<typeof pg1>(rin, "memory.page.get", { page: "alpha", limit: 2, cursor: pg1.nextCursor });
  expect(pg2.revision).toBe(pg1.revision);
  expect(pg2.totalItems).toBe(4);
  expect(pg2.items.map((i) => i.item)).toEqual(["item-2", "item-3"]);
  expect(pg2.hasMore).toBeUndefined();

  // Exact item lookup.
  const one = await host.as<typeof pg1>(rin, "memory.page.get", { page: "alpha", item: "item-4" });
  expect(one.items.map((i) => i.item)).toEqual(["item-4"]);
});

test("memory.consolidate paginates stored receipt without re-running consolidation", async () => {
  const host = await memoryHost({ limits: { notes: 2, staleAfter: 1000 } });
  for (let i = 0; i < 5; i += 1) {
    await host.as(rin, "memory.note", { text: `Stale note ${String(i)} unique ${String(i * 17)}` });
  }
  const first = await host.as<{
    memory: string;
    counts: { merged: number; lifted: number; dropped: number; retired: number };
    retired: string[];
    nextCursor?: string;
    hasMore?: true;
  }>(rin, "memory.consolidate", { section: "retired", limit: 2 });
  expect(first.counts.retired).toBe(3);
  expect(first.retired).toHaveLength(2);
  expect(first.hasMore).toBe(true);
  expect(first.nextCursor).toBeDefined();

  const second = await host.as<typeof first>(rin, "memory.consolidate", { section: "retired", limit: 2, cursor: first.nextCursor });
  expect(second.counts.retired).toBe(3);
  expect(second.retired).toHaveLength(1);
  expect(second.hasMore).toBeUndefined();
  expect(new Set([...first.retired, ...second.retired]).size).toBe(3);
  // Only ONE consolidation record was written.
  const consolidatedRecords = (await host.records()).filter((r) => r.type === "memory.consolidated");
  expect(consolidatedRecords).toHaveLength(1);
});

test("memory.consolidate overview cursor advances across multiple overflowing sections and supports section jumps without re-running", async () => {
  const host = await memoryHost({ limits: { notes: 3, staleAfter: 1000 } });
  // Create 3 duplicate pairs (via correct) so merged.length === 3.
  for (let i = 0; i < 3; i += 1) {
    await host.as(rin, "memory.note", { text: `Duplicate target ${String(i)} alpha` });
    const dup = await host.as<{ note: string }>(rin, "memory.note", { text: `Temporary text ${String(i)} beta` });
    await host.as(rin, "memory.correct", { note: dup.note, text: `Duplicate target ${String(i)} alpha` });
  }
  // Create 3 surplus unique notes so retired.length === 3 (6 surviving notes, limit 3).
  for (let i = 0; i < 3; i += 1) {
    await host.as(rin, "memory.note", { text: `Surplus note ${String(i)} gamma ${String(i * 31)}` });
  }

  type ConsolidatePage = {
    memory: string;
    counts: { merged: number; lifted: number; dropped: number; retired: number };
    merged: Array<{ note: string; into: string }>;
    lifted: string[];
    dropped: string[];
    retired: string[];
    nextCursor?: string;
    hasMore?: true;
  };

  const page1 = await host.as<ConsolidatePage>(rin, "memory.consolidate", { limit: 2 });
  expect(page1.counts.merged).toBe(3);
  expect(page1.counts.retired).toBe(3);
  expect(page1.merged).toHaveLength(2);
  expect(page1.retired).toHaveLength(2);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).toBeDefined();

  const allMerged = [...page1.merged];
  const allRetired = [...page1.retired];
  let cursor = page1.nextCursor;
  let pages = 1;
  while (cursor !== undefined) {
    pages += 1;
    const next = await host.as<ConsolidatePage>(rin, "memory.consolidate", { limit: 2, cursor });
    allMerged.push(...next.merged);
    allRetired.push(...next.retired);
    cursor = next.nextCursor;
  }
  expect(pages).toBe(3);
  expect(allMerged).toHaveLength(3);
  expect(new Set(allMerged.map((m) => m.note)).size).toBe(3);
  expect(allRetired).toHaveLength(3);
  expect(new Set(allRetired).size).toBe(3);

  // Jumping directly to a different section on the saved receipt via { section, cursor } works without re-running.
  const jumped1 = await host.as<ConsolidatePage>(rin, "memory.consolidate", {
    section: "retired",
    limit: 2,
    cursor: page1.nextCursor,
  });
  expect(jumped1.merged).toEqual([]);
  expect(jumped1.retired).toHaveLength(2);
  expect(jumped1.hasMore).toBe(true);
  expect(jumped1.nextCursor).toBeDefined();
  const jumped2 = await host.as<ConsolidatePage>(rin, "memory.consolidate", {
    section: "retired",
    limit: 2,
    cursor: jumped1.nextCursor,
  });
  expect(jumped2.retired).toHaveLength(1);
  expect(jumped2.hasMore).toBeUndefined();
  expect(new Set([...jumped1.retired, ...jumped2.retired])).toEqual(new Set(allRetired));

  // Only ONE consolidation record was written across all overview pages and direct section jumps.
  const consolidatedRecords = (await host.records()).filter((r) => r.type === "memory.consolidated");
  expect(consolidatedRecords).toHaveLength(1);
});

test("memory.context reports full withheldCount and paginates remaining withheld notes without extra ShareWanted records", async () => {
  const host = await memoryHost({}, {
    agents: [
      { name: "rin", harness: "h", prompt: "p" },
      { name: "bob", harness: "h", prompt: "p" },
    ],
  });
  for (let i = 0; i < 5; i += 1) {
    await host.as(rin, "memory.note", { text: `Owner schedule detail ${String(i)}.`, about: "owner" });
  }
  type ContextPage = {
    at: number;
    items: unknown[];
    withheld: Array<{ note: string; reason: string; status?: string }>;
    withheldCount?: number;
    nextCursor?: string;
    hasMore?: true;
  };
  const page1 = await host.as<ContextPage>(bob, "memory.context", {
    memory: "rin",
    query: "schedule",
    purpose: "plan meeting",
    limit: 2,
  });
  expect(page1.items).toEqual([]);
  expect(page1.withheld).toHaveLength(2);
  expect(page1.withheld.every((w) => w.status === "asked")).toBe(true);
  expect(page1.withheldCount).toBe(5);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).toBeDefined();

  const shareWantedAfterPage1 = (await host.records()).filter((r) => r.type === "memory.share.wanted");
  expect(shareWantedAfterPage1).toHaveLength(2);

  // Add another matching owner note after page 1 to verify cursor stays pinned to page1.at.
  await host.as(rin, "memory.note", { text: "Owner schedule detail late.", about: "owner" });

  const page2 = await host.as<ContextPage>(bob, "memory.context", {
    memory: "rin",
    query: "schedule",
    purpose: "plan meeting",
    limit: 2,
    cursor: page1.nextCursor,
  });
  expect(page2.at).toBe(page1.at);
  expect(page2.items).toEqual([]);
  expect(page2.withheld).toHaveLength(2);
  expect(page2.withheld.every((w) => w.status === "not-asked")).toBe(true);
  expect(page2.withheldCount).toBe(5);
  expect(page2.hasMore).toBe(true);
  expect(page2.nextCursor).toBeDefined();

  const page3 = await host.as<ContextPage>(bob, "memory.context", {
    memory: "rin",
    query: "schedule",
    purpose: "plan meeting",
    limit: 2,
    cursor: page2.nextCursor,
  });
  expect(page3.at).toBe(page1.at);
  expect(page3.items).toEqual([]);
  expect(page3.withheld).toHaveLength(1);
  expect(page3.withheld.every((w) => w.status === "not-asked")).toBe(true);
  expect(page3.withheldCount).toBe(5);
  expect(page3.hasMore).toBeUndefined();
  expect(page3.nextCursor).toBeUndefined();

  const seenNotes = new Set([...page1.withheld, ...page2.withheld, ...page3.withheld].map((w) => w.note));
  expect(seenNotes.size).toBe(5);

  // Zero additional ShareWanted records emitted while paginating withheld notes.
  const shareWantedAfterAll = (await host.records()).filter((r) => r.type === "memory.share.wanted");
  expect(shareWantedAfterAll).toHaveLength(2);

  // Mismatched query or mismatched at rejects cursor.
  await expect(
    host.as(bob, "memory.context", {
      memory: "rin",
      query: "other",
      purpose: "plan meeting",
      cursor: page1.nextCursor,
    }),
  ).rejects.toThrow();
  await expect(
    host.as(bob, "memory.context", {
      memory: "rin",
      query: "schedule",
      purpose: "plan meeting",
      at: page1.at + 1,
      cursor: page1.nextCursor,
    }),
  ).rejects.toThrow();
});
