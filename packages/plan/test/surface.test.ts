import { describe, expect, test } from "bun:test";
import { recordId, seq, streamId, timestamp } from "@niwa-labs/niwa/core";
import type { Caller, ClientId, Principal, PrincipalId, StoredRecord } from "@niwa-labs/niwa/core";
import { ItemSchema, type ReadContext, type ReadSnapshot } from "@niwa-labs/niwa/surface/contract";
import { connectAsOwner, createNiwa, tempHome } from "@niwa-labs/niwa/testing";

import { PlanRevised, plan, planGet, planSet } from "../src/index.ts";
import { createPlanSurfaces } from "../src/surface.ts";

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

describe("plan surface source, slice, and UI module", () => {
  test("surfaces active plans with keyed invalidation, progress counts, and publicLine redaction", async () => {
    const home = await tempHome();
    const niwa = createNiwa({ home: home.path });
    try {
      niwa.use(plan());
      await niwa.serve();
      const client = await connectAsOwner(home.path);
      try {
        await client.call(planSet, {
          of: "release-v2",
          goal: "Ship surface architecture cleanly",
          items: [
            { id: "1", text: "Define contracts", state: "done", expectedCalls: 4 },
            { id: "2", text: "Choose migration strategy", state: "open", expectedCalls: 8 },
            { id: "3", text: "Verify acceptance matrix", state: "planned", expectedCalls: 6 },
            { id: "4", text: "Legacy cleanup", state: "dropped", expectedCalls: 10 },
          ],
        });

        const view = await client.call(planGet, { of: "release-v2" });
        expect(view.items.find((i) => i.id === "2")?.expectedCalls).toBe(8);

        const surfaces = createPlanSurfaces({ db: niwa.db });
        expect(surfaces.uiModule.id).toBe("plan");
        expect(surfaces.uiModule.screens.map((s) => s.id)).toEqual(["plan.active"]);
        expect(surfaces.slice.id).toBe("plan.active");

        const snap: ReadSnapshot = { seq: 4, at: Date.now() };
        const batch = await surfaces.source.snapshot("default", snap);
        const row = batch.rows.find((r) => r.of === "release-v2")!;
        expect(row).toBeDefined();
        expect(row.doneCount).toBe(1);
        expect(row.openCount).toBe(1);
        expect(row.activeCount).toBe(3);

        const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
        const publicAuth = makeAuth({ isOwner: true, audience: "publicLine" });
        const guestAuth = makeAuth({ isOwner: false, canCall: () => false });

        expect(surfaces.source.visible(guestAuth, row)).toBeNull();
        expect(surfaces.source.visible(publicAuth, row)!.goal).toBeNull();

        const item = surfaces.slice.project(surfaces.source.visible(ownerAuth, row)!, {
          auth: ownerAuth,
          scope: { kind: "global" },
          audience: "owner",
          now: snap.at,
        });
        expect(item?.severity).toBe("act");
        expect(item?.measures).toContainEqual({ kind: "count", value: 1, total: 3, label: "done" });
        expect(() => ItemSchema.parse(item)).not.toThrow();

        // Kimi ProgressSummary (`unit: "items"`) + item tree + open-decision bottleneck
        expect(item?.progress).toBeDefined();
        expect(item?.progress?.unit).toBe("items");
        expect(item?.progress?.criticalSteps).toBe(3);
        expect(item?.progress?.totalWork).toBe(3);
        expect(item?.progress?.parallelism).toBe(1);
        expect(item?.progress?.done).toBe(1);
        expect(item?.progress?.total).toBe(3);
        expect(item?.progress?.estimatedCalls).toBe(18);
        expect(item?.progress?.estimateSource).toBe("plan");
        expect(item?.progress?.bottleneck).toEqual({
          id: "2",
          title: "Choose migration strategy",
        });
        expect(item?.progress?.tree).toEqual([
          { id: "1", title: "Define contracts", state: "done", critical: true, estimatedCalls: 4, estimateSource: "plan" },
          { id: "2", title: "Choose migration strategy", state: "blocked", critical: true, estimatedCalls: 8, estimateSource: "plan" },
          { id: "3", title: "Verify acceptance matrix", state: "waiting", critical: true, estimatedCalls: 6, estimateSource: "plan" },
          { id: "4", title: "Legacy cleanup", state: "skipped", estimatedCalls: 10, estimateSource: "plan" },
        ]);

        // publicLine redacts plan item text while keeping bounded counts & top-level aggregate estimate
        const publicItem = surfaces.slice.project(surfaces.source.visible(publicAuth, row)!, {
          auth: publicAuth,
          scope: { kind: "global" },
          audience: "publicLine",
          now: snap.at,
        });
        expect(publicItem?.progress?.tree).toEqual([]);
        expect(publicItem?.progress?.done).toBe(1);
        expect(publicItem?.progress?.total).toBe(3);
        expect(publicItem?.progress?.estimatedCalls).toBe(18);
        expect(publicItem?.progress?.estimateSource).toBe("plan");
        expect(publicItem?.progress?.bottleneck).toBeUndefined();

        // Keyed invalidation on PlanRevised
        const rec: StoredRecord = {
          id: recordId("rec-5"),
          seq: seq(5),
          stream: streamId("default"),
          type: PlanRevised.name,
          schema: 1,
          root: recordId("rec-5"),
          cause: null,
          at: timestamp(snap.at),
          actor: { kind: "host" },
          data: { of: "release-v2", basedOn: 0 },
        };
        expect(surfaces.source.affected({ seq: 5, records: [rec] })).toEqual([
          { kind: "keys", keys: ["release-v2"] },
        ]);
        const looked = await surfaces.source.lookup(["release-v2"], snap);
        expect(looked.rows.map((r) => r.of)).toEqual(["release-v2"]);
      } finally {
        await client.close();
      }
    } finally {
      await niwa.close();
      await home.cleanup();
    }
  });
});
