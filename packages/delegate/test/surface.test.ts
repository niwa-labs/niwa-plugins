import { describe, expect, test } from "bun:test";
import { recordId, seq, streamId, timestamp } from "@niwa-labs/niwa/core";
import type { Caller, ClientId, Principal, PrincipalId, StoredRecord } from "@niwa-labs/niwa/core";
import type { ReadContext, ReadSnapshot } from "@niwa-labs/niwa/surface/contract";
import { baseStack, connectAsOwner, createNiwa, tempHome } from "@niwa-labs/niwa/testing";

import { DecisionMade, DecisionRevoked, delegate, delegateDecisionsTable } from "../src/index.ts";
import { createDelegateSurfaces } from "../src/surface.ts";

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

describe("delegate surface source, slice, and UI module", () => {
  test("surfaces standing decisions with keyed invalidation and publicLine redaction", async () => {
    const home = await tempHome();
    const niwa = createNiwa({ home: home.path });
    try {
      niwa.use(...baseStack().plugins, delegate({ agent: "rin" }));
      await niwa.serve();
      const client = await connectAsOwner(home.path);
      try {
        niwa.db.client
          .insert(delegateDecisionsTable)
          .values({
            id: "dec-123456",
            seed: "seed-1",
            description: "Allow release tags on main",
            question: "release.tag",
            area: "release",
            kind: "agent",
            answerJson: JSON.stringify({ ids: ["yes"] }),
            request: "req-123456",
            groundsJson: JSON.stringify([]),
            byJson: JSON.stringify({ kind: "agent", id: "rin" }),
            madeSeq: 5,
            revoked: 0,
            revokedSeq: null,
            revokedByJson: null,
            revokedReason: null,
          })
          .run();

        const surfaces = createDelegateSurfaces({ db: niwa.db });
        expect(surfaces.uiModule.id).toBe("delegate");
        expect(surfaces.uiModule.screens.map((s) => s.id)).toEqual(["delegate.decisions"]);
        expect(surfaces.slice.id).toBe("delegate.decisions");

        const snap: ReadSnapshot = { seq: 5, at: Date.now() };
        const batch = await surfaces.source.snapshot("default", snap);
        const row = batch.rows.find((r) => r.id === "dec-123456")!;
        expect(row).toBeDefined();

        const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
        const publicAuth = makeAuth({ isOwner: true, audience: "publicLine" });
        const guestAuth = makeAuth({ isOwner: false, canCall: () => false });

        expect(surfaces.source.visible(guestAuth, row)).toBeNull();
        expect(surfaces.source.visible(publicAuth, row)!.description).not.toContain("Allow release tags");

        const item = surfaces.slice.project(surfaces.source.visible(ownerAuth, row)!, {
          auth: ownerAuth,
          scope: { kind: "global" },
          audience: "owner",
          now: snap.at,
        });
        expect(item?.severity).toBe("notice");
        expect(item?.related).toContainEqual({ kind: "request", id: "req-123456" });

        // Keyed invalidation on DecisionMade and DecisionRevoked
        const madeRec: StoredRecord = {
          id: recordId("rec-6"),
          seq: seq(6),
          stream: streamId("default"),
          type: DecisionMade.name,
          schema: 1,
          root: recordId("rec-6"),
          cause: null,
          at: timestamp(snap.at),
          actor: { kind: "host" },
          data: { id: "dec-123456" },
        };
        const revokedRec: StoredRecord = {
          ...madeRec,
          id: recordId("rec-7"),
          seq: seq(7),
          type: DecisionRevoked.name,
          data: { decision: "dec-123456" },
        };
        expect(surfaces.source.affected({ seq: 6, records: [madeRec] })).toEqual([
          { kind: "keys", keys: ["dec-123456"] },
        ]);
        expect(surfaces.source.affected({ seq: 7, records: [revokedRec] })).toEqual([
          { kind: "keys", keys: ["dec-123456"] },
        ]);
      } finally {
        await client.close();
      }
    } finally {
      await niwa.close();
      await home.cleanup();
    }
  });
});
