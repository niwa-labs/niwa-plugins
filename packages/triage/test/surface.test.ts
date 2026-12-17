// Surface source, keyed report-id invalidation, latest-per-subject diagnoses slice, auth/redaction, and UI_MODULE.

import { existsSync } from "node:fs";
import { expect, test } from "bun:test";
import { z } from "zod";

import { grant, principalOf, record, type ClientId } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import {
  GLANCE_SLICE,
  ItemSchema,
  SURFACE_SOURCE,
  UI_MODULE,
  formatTarget,
  type Audience,
  type ReadContext,
  type ResolvedScope,
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";
import { createNiwa, tempHome, testClock } from "@niwa-labs/niwa/testing";
import { WatchStuck, sessionSubject } from "@niwa-labs/niwa-watch/records";

import { triage, triageAnalyze, triageGet, triageList, type TriageId } from "../src/index.ts";
import type { TriageDiagnosisRow } from "../src/surface.ts";
import {
  isTriageReportId,
  resolveEntitySubject,
  resolveSelectedReportId,
} from "../src/ui/diagnoses-screen.tsx";
import triageUiModule from "../src/ui/index.tsx";

const START = 1_700_000_000_000;
const GLOBAL_SCOPE: ResolvedScope = { kind: "global" };
const SESSION_REF = "ncode-flash sess-t1";
const SESSION_SUBJ = sessionSubject("ncode-flash", "sess-t1");

const FixtureSessionStarted = record("session.started", z.object({ session: z.string(), id: z.string() }));
const FixtureTurnStarted = record("session.turn-started", z.object({ session: z.string(), turn: z.number() }));
const FixtureTurnEnded = record(
  "session.turn-ended",
  z.object({
    session: z.string(),
    turn: z.number(),
    how: z.string().optional(),
    diagnostic: z.string().optional(),
    failure: z.object({ kind: z.string(), detail: z.string().optional() }).optional(),
    hints: z.array(z.object({ kind: z.string(), path: z.string().optional() })).optional(),
  }),
);
const FixtureRunStarted = record("workflow.run.started", z.object({ run: z.string() }));
const FixtureRunPauseRequested = record("workflow.run.pause-requested", z.object({ run: z.string(), kind: z.string().optional() }));

function makeAuth(opts: {
  readonly isOwner?: boolean;
  readonly audience?: Audience;
  readonly allowedActions?: readonly string[];
} = {}): ReadContext {
  const isOwner = opts.isOwner ?? true;
  const allowed = new Set(opts.allowedActions ?? []);
  return {
    caller: { kind: "client", id: "test-caller" as ClientId },
    principal: principalOf(isOwner ? "owner" : "session", isOwner ? "owner" : "guest"),
    grant: isOwner ? "unlimited" : grant([...allowed]),
    policy: "p-1",
    audience: opts.audience ?? "owner",
    scope: GLOBAL_SCOPE,
    isOwner,
    canCall: (action) => isOwner || allowed.has(action),
    canEmit: () => isOwner,
  };
}

function makeSliceCtx(auth: ReadContext, now: number): SliceContext {
  return { auth, scope: auth.scope, audience: auth.audience, now };
}

test("triage offers keyed diagnoses source, latest-per-subject slice, publicLine redaction, and session/run related sections", async () => {
  const home = await tempHome();
  const clock = testClock(START);
  const sources = new Map<string, Source<any, any, any>>();
  const slices = new Map<string, SliceSpec<any>>();
  const uiModules: UiModule[] = [];

  const fixtures = plugin("fixtures", (api) => {
    api.declare(
      FixtureSessionStarted,
      FixtureTurnStarted,
      FixtureTurnEnded,
      FixtureRunStarted,
      FixtureRunPauseRequested,
      WatchStuck,
    );
  });
  const surfaceProbe = plugin("surface", (api) => {
    for (const offer of api.offers(SURFACE_SOURCE)) sources.set(offer.value.id, offer.value);
    for (const offer of api.offers(GLANCE_SLICE)) slices.set(offer.value.id, offer.value);
    for (const offer of api.offers(UI_MODULE)) uiModules.push(offer.value);
  });

  const niwa = createNiwa({ home: home.path, clock });
  try {
    niwa.use(fixtures, triage({ auto: false }), surfaceProbe);
    await niwa.serve();

    expect([...sources.keys()]).toEqual(["triage.diagnoses"]);
    expect([...slices.keys()]).toEqual(["triage.diagnoses"]);
    expect(uiModules).toHaveLength(1);
    const ui = uiModules[0]!;
    expect(ui.id).toBe("triage");
    expect(existsSync(ui.entry)).toBe(true);
    expect(ui.related).toEqual([
      { kind: "session", section: "triage", title: "Triage", screen: "triage.diagnoses" },
      { kind: "run", section: "triage", title: "Triage", screen: "triage.diagnoses" },
    ]);
    expect(triageUiModule.id).toBe("triage");
    expect(Object.keys(triageUiModule.screens)).toEqual(["triage.diagnoses"]);

    // Produce two reports for SESSION_SUBJ (older rate-limit, newer box-denied) and one for run-7.
    await niwa.emit(FixtureSessionStarted, { session: SESSION_REF, id: "s-t10000" });
    await niwa.emit(FixtureTurnEnded, {
      session: SESSION_REF,
      turn: 1,
      how: "failed",
      failure: { kind: "rate-limit", detail: "HTTP 429" },
    });
    const firstReport = await niwa.call(triageAnalyze, { subject: SESSION_SUBJ, mode: "deterministic" });

    await clock.advance(5_000);
    await niwa.emit(FixtureTurnEnded, {
      session: SESSION_REF,
      turn: 2,
      how: "failed",
      diagnostic: "EACCES /private/secret-vault/keys.pem",
      failure: { kind: "box-refused", detail: "sandbox denied /private/secret-vault/keys.pem" },
      hints: [{ kind: "path-denied", path: "/private/secret-vault/keys.pem" }],
    });
    const beforeSecondSeq = Number((await niwa.records.read()).at(-1)?.seq ?? 0);
    const secondReport = await niwa.call(triageAnalyze, { subject: SESSION_SUBJ, mode: "deterministic" });

    await clock.advance(5_000);
    await niwa.emit(FixtureRunStarted, { run: "run-7" });
    await niwa.emit(FixtureRunPauseRequested, { run: "run-7", kind: "deadline" });
    const runReport = await niwa.call(triageAnalyze, { subject: "run-7", mode: "deterministic" });

    const allRecords = await niwa.records.read();
    const secondDelta = allRecords.filter(
      (r) => Number(r.seq) > beforeSecondSeq && r.type === "triage.reported" && (r.data as any)?.id === secondReport.id,
    );

    const source = sources.get("triage.diagnoses") as Source<TriageId, TriageDiagnosisRow, TriageDiagnosisRow>;
    const slice = slices.get("triage.diagnoses")!;

    // affected(commit) MUST invalidate ONLY that single report's id!
    const changes = source.affected({
      records: secondDelta,
      seq: Number(secondDelta[0]!.seq),
    });
    expect(changes).toEqual([{ kind: "keys", keys: [secondReport.id] }]);

    // lookup([secondReport.id]) returns ONLY secondReport (marked isLatestForSubject: true).
    const snap = { seq: Number(allRecords.at(-1)!.seq), at: clock.now() };
    const lookedUp = await source.lookup([secondReport.id], snap);
    expect(lookedUp.rows).toHaveLength(1);
    expect(lookedUp.rows[0]?.report.id).toBe(secondReport.id);
    expect(lookedUp.rows[0]?.isLatestForSubject).toBe(true);

    // lookup([firstReport.id]) returns firstReport marked isLatestForSubject: false.
    const olderLookup = await source.lookup([firstReport.id], snap);
    expect(olderLookup.rows).toHaveLength(1);
    expect(olderLookup.rows[0]?.isLatestForSubject).toBe(false);

    // Full snapshot + slice.select surfaces ONLY the latest diagnosis per subject (secondReport & runReport, NOT firstReport).
    const full = await source.snapshot("default", snap);
    const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
    const ownerCtx = makeSliceCtx(ownerAuth, snap.at);
    const items = full.rows
      .map((r) => source.visible(ownerAuth, r))
      .filter((r): r is TriageDiagnosisRow => r !== null)
      .filter((r) => (slice.select ? slice.select(r, ownerCtx) : true))
      .map((r) => slice.project(r, ownerCtx))
      .filter((i): i is NonNullable<typeof i> => i !== null);

    expect(items).toHaveLength(2);
    expect(items.map((i) => i.id).sort()).toEqual([
      `triage.diagnosis:${runReport.id}`,
      `triage.diagnosis:${secondReport.id}`,
    ].sort());

    const sessionItem = items.find((i) => i.id === `triage.diagnosis:${secondReport.id}`)!;
    expect(ItemSchema.safeParse(sessionItem).success).toBe(true);
    expect(sessionItem.severity).toBe("urgent");
    expect(formatTarget(sessionItem.open)).toBe(`niwa://screen/triage.diagnoses?id=${secondReport.id}`);
    expect(sessionItem.measures.some((m) => m.kind === "phase" && m.name === "box-denied")).toBe(true);
    expect(sessionItem.measures.some((m) => m.kind === "phase" && m.name === "tier:deterministic")).toBe(true);

    // Authorization & publicLine summary redaction
    const deniedAuth = makeAuth({ isOwner: false, allowedActions: [] });
    expect(source.visible(deniedAuth, lookedUp.rows[0]!)).toBeNull();

    const publicAuth = makeAuth({ isOwner: false, audience: "publicLine", allowedActions: ["triage.list"] });
    const safeRow = source.visible(publicAuth, lookedUp.rows[0]!)!;
    expect(safeRow.report.verdict.summary).toBe("Diagnosis: box-denied");
    expect(safeRow.report.verdict.evidence).toEqual([]);
    expect(safeRow.report.verdict.suggestedFix).toBeUndefined();

    const publicItem = slice.project(safeRow, makeSliceCtx(publicAuth, snap.at))!;
    expect(publicItem.title).toBe("Diagnosis: box-denied");
    expect(publicItem.title).not.toContain("/private/secret-vault");
    expect(publicItem.subtitle).not.toContain("sess-t1");

    // Diagnoses screen target resolution: session/run entity tabs query triage.list({ subject })
    // and never pass non-triage-* IDs to triage.get({ id }).
    const sessionTarget = {
      type: "entity" as const,
      ref: { kind: "session", id: SESSION_REF },
      section: "triage",
    };
    const sessionParams = { kind: "session", id: SESSION_REF, section: "triage" };
    expect(resolveSelectedReportId(sessionParams, sessionTarget)).toBeNull();
    const resolvedSessionSubject = resolveEntitySubject(sessionParams, sessionTarget);
    expect(resolvedSessionSubject).toBe(SESSION_REF);
    const listedForSession = await niwa.call(triageList, { subject: resolvedSessionSubject });
    expect(listedForSession.reports.map((r) => r.id)).toContain(secondReport.id);

    const runTarget = {
      type: "entity" as const,
      ref: { kind: "run", id: "run-7" },
      section: "triage",
    };
    const runParams = { kind: "run", id: "run-7", section: "triage" };
    expect(resolveSelectedReportId(runParams, runTarget)).toBeNull();
    expect(resolveEntitySubject(runParams, runTarget)).toBe("run:run-7");
    const listedForRun = await niwa.call(triageList, { subject: resolveEntitySubject(runParams, runTarget) });
    expect(listedForRun.reports.map((r) => r.id)).toEqual([runReport.id]);

    // Bare non-triage id param also falls back to subject query instead of calling triage.get
    expect(isTriageReportId("claude 3c64a772-abcd")).toBe(false);
    expect(resolveSelectedReportId({ id: "claude 3c64a772-abcd" })).toBeNull();
    expect(resolveEntitySubject({ id: "claude 3c64a772-abcd" })).toBe("claude 3c64a772-abcd");
    expect(resolveEntitySubject({ kind: "run", id: "run-7" })).toBe("run:run-7");

    // Actual triage-<hex> report IDs select the report for triage.get without scoping the list
    expect(isTriageReportId(secondReport.id)).toBe(true);
    expect(resolveSelectedReportId({ id: secondReport.id })).toBe(secondReport.id);
    expect(resolveEntitySubject({ id: secondReport.id })).toBeUndefined();
    const fetchedReport = await niwa.call(triageGet, { id: secondReport.id });
    expect(fetchedReport.id).toBe(secondReport.id);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
