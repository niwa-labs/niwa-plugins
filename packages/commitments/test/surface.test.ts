import { describe, expect, test } from "bun:test";
import { recordId, seq, streamId, timestamp } from "@niwa-labs/niwa/core";
import type { Caller, ClientId, Principal, PrincipalId, StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { ReadContext, ReadSnapshot } from "@niwa-labs/niwa/surface/contract";
import { baseStack, connectAsOwner, createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";

import { CommitmentMade, commitmentMake, commitments } from "../src/index.ts";
import { createCommitmentsSurfaces } from "../src/surface.ts";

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

describe("commitments surface source, slice, and UI module", () => {
  test("projects due commitments with nextChangeAt, keyed invalidation, and publicLine redaction", async () => {
    const home = await tempHome();
    const clock = testClock(1_700_000_000_000);
    const niwa = createNiwa({ home: home.path, clock });
    try {
      niwa.use(...baseStack().plugins, plugin("agents", () => {}), commitments());
      await niwa.serve();
      const client = await connectAsOwner(home.path);
      try {
        const due = clock.now() + 60_000;
        const made = await client.call(commitmentMake, {
          text: "Send quarterly budget numbers to finance",
          to: "finance",
          due,
        });

        const surfaces = createCommitmentsSurfaces({ db: niwa.db, graceMs: 3_600_000 });
        expect(surfaces.uiModule.id).toBe("commitments");
        expect(surfaces.uiModule.screens.map((s) => s.id)).toEqual(["commitments.due"]);
        expect(surfaces.slice.id).toBe("commitments.due");

        const snap: ReadSnapshot = { seq: 5, at: clock.now() };
        const batch = await surfaces.source.snapshot("default", snap);
        const row = batch.rows.find((r) => r.id === made.id)!;
        expect(row).toBeDefined();

        const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
        const publicAuth = makeAuth({ isOwner: true, audience: "publicLine" });
        const guestAuth = makeAuth({ isOwner: false, canCall: () => false });

        expect(surfaces.source.visible(guestAuth, row)).toBeNull();
        expect(surfaces.source.visible(publicAuth, row)!.description).not.toContain("quarterly budget");
        expect(surfaces.source.nextChangeAt?.(row, clock.now())).toBe(due);

        const item = surfaces.slice.project(surfaces.source.visible(ownerAuth, row)!, {
          auth: ownerAuth,
          scope: { kind: "global" },
          audience: "owner",
          now: clock.now(),
        });
        expect(item?.severity).toBe("notice");
        expect(item?.measures).toContainEqual({ kind: "time", at: due, meaning: "due" });

        // Keyed invalidation on CommitmentMade
        const fakeRec: StoredRecord = {
          id: recordId("rec-10"),
          seq: seq(10),
          stream: streamId("default"),
          type: CommitmentMade.name,
          schema: 1,
          root: recordId("rec-10"),
          cause: null,
          at: timestamp(clock.now()),
          actor: { kind: "host" },
          data: { id: made.id },
        };
        expect(surfaces.source.affected({ seq: 10, records: [fakeRec] })).toEqual([
          { kind: "keys", keys: [made.id] },
        ]);
        const looked = await surfaces.source.lookup([made.id], snap);
        expect(looked.rows.map((r) => r.id)).toEqual([made.id]);
      } finally {
        await client.close();
      }
    } finally {
      await niwa.close();
      await home.cleanup();
    }
  });
});
