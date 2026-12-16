import { afterEach, describe, expect, test } from "bun:test";
import { recordId, seq, streamId, timestamp } from "@niwa-labs/niwa/core";
import type { Caller, ClientId, Principal, PrincipalId, StoredRecord } from "@niwa-labs/niwa/core";
import type { ReadContext, ReadSnapshot } from "@niwa-labs/niwa/surface/contract";

import { NoteWritten } from "../src/records.ts";
import { createMemorySurfaces } from "../src/surface.ts";
import { shareQuestions } from "../src/ui/notes.ts";
import { bob, closeAll, memoryHost, owner, rin, until } from "./fixtures/host.ts";

afterEach(closeAll);

function makeAuth(overrides: Partial<ReadContext> = {}): ReadContext {
  const isOwner = overrides.isOwner ?? true;
  const principal: Principal = isOwner
    ? { kind: "owner", id: "owner" as PrincipalId }
    : { kind: "session", id: "s-guest" as PrincipalId };
  const caller: Caller =
    overrides.caller ?? { kind: "client", id: (isOwner ? "c-owner" : "c-guest") as ClientId, principal };
  return {
    caller,
    principal: caller.kind === "client" && caller.principal ? caller.principal : principal,
    grant: isOwner ? "unlimited" : { rules: [] },
    policy: "p1",
    audience: overrides.audience ?? "owner",
    scope: overrides.scope ?? { kind: "global" },
    isOwner,
    canCall: overrides.canCall ?? (() => isOwner),
    canEmit: overrides.canEmit ?? (() => isOwner),
  };
}

describe("memory surface source, slice, and UI module", () => {
  test("surfaces pending share requests with canonical request decisionKey and unconfirmed notes with redaction", async () => {
    const host = await memoryHost({}, { agents: [{ name: "rin", harness: "h", prompt: "p" }, { name: "bob", harness: "h", prompt: "p" }] });
    const note = await host.as<{ note: string }>(rin, "memory.note", {
      text: "He is on leave in May.",
      about: "owner",
      source: { kind: "session", session: "claude s-1", upto: "l-3" },
    });
    await host.as(bob, "memory.context", { memory: "rin", query: "leave May", purpose: "to plan the week" });
    await until(host, "request.created");

    const { requests } = await host.as<{ requests: Parameters<typeof shareQuestions>[0] }>(owner, "request.open", { includeInput: true });
    const found = shareQuestions(requests, "rin");
    expect(found).toHaveLength(1);
    expect(found[0]?.reference).toEqual({ memory: "rin", note: note.note, revision: 1 });
    expect(found[0]?.purpose).toBe("to plan the week");
    const reqId = found[0]!.id;

    // Inspect surfaces directly over host DB
    const surfaces = createMemorySurfaces({
      db: host.host.db,
      bind: (caller) =>
        caller.kind === "client" && caller.principal?.kind === "owner" ? { kind: "owner" } : undefined,
      clock: () => Date.now(),
    });

    expect(surfaces.uiModule.id).toBe("memory");
    expect(surfaces.uiModule.screens.map((s) => s.id)).toEqual(["memory.review"]);
    expect(surfaces.slice.id).toBe("memory.review");

    const snap: ReadSnapshot = { seq: 5, at: Date.now() };
    const batch = await surfaces.source.snapshot("default", snap);
    const shareRow = batch.rows.find((r) => r.kind === "share");
    const noteRow = batch.rows.find((r) => r.kind === "note" && r.note === note.note);
    expect(shareRow).toBeDefined();
    expect(noteRow).toBeDefined();

    const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
    const publicAuth = makeAuth({ isOwner: true, audience: "publicLine" });
    const guestAuth = makeAuth({ isOwner: false, canCall: () => false });

    // Unauthorized guest sees neither share request nor private note.
    expect(surfaces.source.visible(guestAuth, shareRow!)).toBeNull();
    expect(surfaces.source.visible(guestAuth, noteRow!)).toBeNull();

    // Public line redacts owner note text.
    const pubNote = surfaces.source.visible(publicAuth, noteRow!)!;
    expect(pubNote.kind === "note" && pubNote.text).not.toContain("He is on leave in May.");

    // Share request emits canonical request:<id> decisionKey matching requests.open.
    const shareItem = surfaces.slice.project(surfaces.source.visible(ownerAuth, shareRow!)!, {
      auth: ownerAuth,
      scope: { kind: "global" },
      audience: "owner",
      now: snap.at,
    });
    expect(shareItem?.decisionKey).toBe(`request:${reqId}`);
    expect(shareItem?.severity).toBe("act");

    // Keyed invalidation on NoteWritten only invalidates that exact note key.
    const fakeRec: StoredRecord = {
      id: recordId("rec-9"),
      seq: seq(9),
      stream: streamId("default"),
      type: NoteWritten.name,
      schema: 1,
      root: recordId("rec-9"),
      cause: null,
      at: timestamp(snap.at),
      actor: { kind: "host" },
      data: { memory: "rin", note: note.note },
    };
    expect(surfaces.source.affected({ seq: 9, records: [fakeRec] })).toEqual([
      { kind: "keys", keys: [`note:rin:${note.note}`] },
    ]);
    const looked = await surfaces.source.lookup([`note:rin:${note.note}`], snap);
    expect(looked.rows).toHaveLength(1);
  });
});
