import { afterEach, describe, expect, test } from "bun:test";
import { recordId, recordTypeName, seq, streamId, timestamp } from "@niwa-labs/niwa/core";
import type { Caller, ClientId, Principal, PrincipalId, StoredRecord } from "@niwa-labs/niwa/core";
import type { ReadContext, ReadSnapshot } from "@niwa-labs/niwa/surface/contract";

import type { Job, Run, Trigger, Ws } from "../src/contracts.ts";
import {
  ContinuityDistillChanged,
  ContinuityDreamChanged,
  ContinuitySignalChanged,
  ContinuityTriggerChanged,
  ContinuityWorkstreamChanged,
} from "../src/records.ts";
import { continuitySignalRefsTable } from "../src/schema.ts";
import { createContinuitySurfaces } from "../src/surface.ts";
import { closeAllContinuityHosts, createContinuityHost } from "./fixtures/harness.ts";

afterEach(closeAllContinuityHosts);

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

function fakeRecord(type: string, entityId: string, seqNum = 1): StoredRecord {
  return {
    id: recordId(`rec-${String(seqNum)}`),
    seq: seq(seqNum),
    stream: streamId("default"),
    type: recordTypeName(type),
    schema: 1,
    root: recordId(`rec-${String(seqNum)}`),
    cause: null,
    at: timestamp(1_700_000_000_000),
    actor: { kind: "host" },
    data: {
      v: 1,
      eventId: `ev-${String(seqNum)}`,
      scopeId: "work",
      entityId,
      rev: 1,
      at: 1_700_000_000_000,
      correlationId: "corr-1",
      causationId: null,
      origin: "continuity",
      data: {},
    },
  };
}

describe("continuity surface sources, slices, and UI module", () => {
  test("exposes all 5 slices, keyed invalidation, auth/redaction, and valid UI_MODULE", async () => {
    const h = await createContinuityHost({
      continuity: {
        defaultScope: "work",
        memoryBindings: [{ scope: "work", memoryId: "rin", grantRef: "grant-test" }],
      },
    });
    const now = h.clock.now();

    const ws = await h.ownerCall<Ws>("continuity.workstream.create", {
      scope: "work",
      key: crypto.randomUUID(),
      title: "Refactor auth pipeline",
      goal: "Remove legacy token parser",
    });

    const trig = await h.ownerCall<Trigger>("continuity.trigger.create", {
      scope: "work",
      key: crypto.randomUUID(),
      stream: ws.id,
      intent: "Resume when audit completes",
      condition: { all: [{ kind: "time", at: now + 60_000 }] },
      refs: [],
      expiresAt: now + 120_000,
    });

    h.controller.db.client
      .insert(continuitySignalRefsTable)
      .values({
        id: "sig-1",
        scope: "work",
        streamId: ws.id,
        detector: "contradiction",
        subject: "auth-policy",
        dedupKey: "work:contradiction:auth-policy",
        state: "visible",
        snoozeUntil: null,
        viewJson: JSON.stringify({
          id: "sig-1",
          rev: 1,
          stream: ws.id,
          detector: "contradiction",
          title: "Conflicting secret requirement",
          why: "Two notes disagree on token expiry",
          refs: ["ev-1"],
          trigger: null,
          state: "visible",
          until: null,
          changedAt: now,
        }),
        rev: 1,
        seq: 1,
        changedAt: now,
      })
      .run();

    const src = h.controller.ingestSource({
      installation: "local",
      nativeId: "sess-1",
      incarnation: "inc-1",
      managedId: "s-1",
      harness: "codex",
      label: "Auth session",
      lastMeaningfulAt: now,
      head: 5,
    });
    const job = await h.ownerCall<Job>("continuity.distill.run", {
      scope: "work",
      key: crypto.randomUUID(),
      source: src.sourceId,
    });
    const dream = await h.ownerCall<Run>("continuity.dream.run", {
      scope: "work",
      key: crypto.randomUUID(),
    });

    const surfaces = createContinuitySurfaces({
      db: h.controller.db,
      scopesForCaller: (caller) => (caller.kind === "client" && caller.principal?.kind === "owner" ? ["work"] : []),
      canCommitMemory: () => true,
      clock: () => h.clock.now(),
    });

    expect(surfaces.slices.map((s) => s.id)).toEqual([
      "continuity.streams",
      "continuity.signals",
      "continuity.triggers",
      "continuity.dream",
      "continuity.jobs",
    ]);

    expect(surfaces.uiModule.id).toBe("continuity");
    expect(surfaces.uiModule.screens.map((s) => s.id)).toEqual([
      "continuity.overview",
      "continuity.workstream",
      "continuity.triggers",
      "continuity.dream",
    ]);

    const snap: ReadSnapshot = { seq: 10, at: now };
    const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
    const publicAuth = makeAuth({ isOwner: true, audience: "publicLine" });
    const guestAuth = makeAuth({ isOwner: false, canCall: () => false });

    // 1. Streams
    const streamBatch = await surfaces.sources.streams.snapshot("default", snap);
    const streamRow = streamBatch.rows.find((r) => r.id === ws.id)!;
    expect(streamRow).toBeDefined();
    expect(surfaces.sources.streams.visible(guestAuth, streamRow)).toBeNull();
    const pubStream = surfaces.sources.streams.visible(publicAuth, streamRow)!;
    expect(pubStream.title).not.toContain("Refactor auth pipeline");
    expect(
      surfaces.sources.streams.affected({
        seq: 11,
        records: [fakeRecord(ContinuityWorkstreamChanged.name, ws.id, 11)],
      }),
    ).toEqual([{ kind: "keys", keys: [ws.id] }]);
    const lookedStream = await surfaces.sources.streams.lookup([ws.id], snap);
    expect(lookedStream.rows.map((r) => r.id)).toEqual([ws.id]);

    // 2. Signals
    const sigBatch = await surfaces.sources.signals.snapshot("default", snap);
    const sigRow = sigBatch.rows.find((r) => r.id === "sig-1")!;
    expect(surfaces.sources.signals.visible(guestAuth, sigRow)).toBeNull();
    expect(surfaces.sources.signals.visible(publicAuth, sigRow)!.title).not.toContain("Conflicting secret");
    const sigSlice = surfaces.slices.find((s) => s.id === "continuity.signals")!;
    const sigItem = sigSlice.project(surfaces.sources.signals.visible(ownerAuth, sigRow)!, {
      auth: ownerAuth,
      scope: { kind: "global" },
      audience: "owner",
      now,
    });
    expect(sigItem?.severity).toBe("act");
    expect(
      surfaces.sources.signals.affected({
        seq: 12,
        records: [fakeRecord(ContinuitySignalChanged.name, "sig-1", 12)],
      }),
    ).toEqual([{ kind: "keys", keys: ["sig-1"] }]);

    // 3. Triggers
    const trigLookup = await surfaces.sources.triggers.lookup([trig.id], snap);
    expect(trigLookup.rows).toHaveLength(1);
    expect(surfaces.sources.triggers.nextChangeAt?.(trigLookup.rows[0]!, now)).toBe(trig.expiresAt!);
    expect(
      surfaces.sources.triggers.affected({
        seq: 13,
        records: [fakeRecord(ContinuityTriggerChanged.name, trig.id, 13)],
      }),
    ).toEqual([{ kind: "keys", keys: [trig.id] }]);

    // 4. Dream
    const dreamLookup = await surfaces.sources.dream.lookup([dream.id], snap);
    expect(dreamLookup.rows.map((r) => r.id)).toEqual([dream.id]);
    expect(
      surfaces.sources.dream.affected({
        seq: 14,
        records: [fakeRecord(ContinuityDreamChanged.name, dream.id, 14)],
      }),
    ).toEqual([{ kind: "keys", keys: [dream.id] }]);

    // 5. Jobs
    const jobLookup = await surfaces.sources.jobs.lookup([job.id], snap);
    expect(jobLookup.rows.map((r) => r.id)).toEqual([job.id]);
    expect(
      surfaces.sources.jobs.affected({
        seq: 15,
        records: [fakeRecord(ContinuityDistillChanged.name, job.id, 15)],
      }),
    ).toEqual([{ kind: "keys", keys: [job.id] }]);
  });
});
