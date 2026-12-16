// Surface source, keyed subject invalidation, evidence.gates slice, PR related section, and auth/redaction.

import { existsSync } from "node:fs";
import { expect, test } from "bun:test";

import { grant, principalOf, type ClientId } from "@niwa-labs/niwa/core";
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
import { connect, createNiwa, tempHome } from "@niwa-labs/niwa/testing";

import { evidence, evidenceAttest } from "../src/index.ts";
import { parsePrSubject, type EvidenceSubjectRow } from "../src/surface.ts";
import evidenceUiModule from "../src/ui/index.tsx";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const PR_SUBJ = "gitlab.example.com/acme/billing/pr/7";
const CUSTOM_SUBJ = "plan/rev-3/node-2";
const GLOBAL_SCOPE: ResolvedScope = { kind: "global" };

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

function makeSliceCtx(auth: ReadContext, now = Date.now()): SliceContext {
  return { auth, scope: auth.scope, audience: auth.audience, now };
}

test("parsePrSubject parses PR subjects and rejects non-PR subjects", () => {
  expect(parsePrSubject(PR_SUBJ)).toEqual({ repo: "gitlab.example.com/acme/billing", number: 7 });
  expect(parsePrSubject("gitlab.example.com/org/sub/service/pr/42")).toEqual({
    repo: "gitlab.example.com/org/sub/service",
    number: 42,
  });
  expect(parsePrSubject(CUSTOM_SUBJ)).toBeNull();
});

test("evidence offers keyed source, gates slice, failed/stale status, PR links, and UI_MODULE related section", async () => {
  const home = await tempHome();
  const sources = new Map<string, Source<any, any, any>>();
  const slices = new Map<string, SliceSpec<any>>();
  const uiModules: UiModule[] = [];

  const surfaceProbe = plugin("surface", (api) => {
    for (const offer of api.offers(SURFACE_SOURCE)) sources.set(offer.value.id, offer.value);
    for (const offer of api.offers(GLANCE_SLICE)) slices.set(offer.value.id, offer.value);
    for (const offer of api.offers(UI_MODULE)) uiModules.push(offer.value);
  });

  const niwa = createNiwa({ home: home.path });
  let client: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    niwa.use(evidence(), surfaceProbe);
    await niwa.serve();
    const token = niwa.issueToken(principalOf("session", "attester"), { grant: grant(["evidence.*"]) });
    client = await connect({ home: home.path, id: "session:attester", token });

    expect([...sources.keys()]).toEqual(["evidence.gates"]);
    expect([...slices.keys()]).toEqual(["evidence.gates"]);
    expect(uiModules).toHaveLength(1);
    const ui = uiModules[0]!;
    expect(ui.id).toBe("evidence");
    expect(existsSync(ui.entry)).toBe(true);
    expect(ui.related).toEqual([
      { kind: "pr", section: "evidence", title: "Evidence", screen: "evidence.gates" },
    ]);
    expect(evidenceUiModule.id).toBe("evidence");
    expect(Object.keys(evidenceUiModule.screens)).toEqual(["evidence.gates"]);

    // Attest a failing verdict on PR_SUBJ and a passing merge-result on CUSTOM_SUBJ.
    await client.call(evidenceAttest, {
      subject: PR_SUBJ,
      claim: { kind: "verdict", name: "security-gates", outcome: "fail", sha: SHA_A },
    });
    const beforeCustomSeq = Number((await niwa.records.read()).at(-1)?.seq ?? 0);

    await client.call(evidenceAttest, {
      subject: CUSTOM_SUBJ,
      claim: {
        kind: "ci",
        at: "merge-result",
        sourceSha: SHA_A,
        targetSha: SHA_B,
        mergeSha: SHA_C,
        pipeline: 19,
        pipelineKind: "merge-result",
      },
    });
    const allRecords = await niwa.records.read();
    const customDelta = allRecords.filter((r) => Number(r.seq) > beforeCustomSeq);

    const gatesSource = sources.get("evidence.gates") as Source<string, EvidenceSubjectRow, EvidenceSubjectRow>;
    const gatesSlice = slices.get("evidence.gates")!;

    // affected(commit) MUST invalidate ONLY CUSTOM_SUBJ (not PR_SUBJ).
    const changes = gatesSource.affected({
      records: customDelta,
      seq: Number(allRecords.at(-1)!.seq),
    });
    expect(changes).toEqual([{ kind: "keys", keys: [CUSTOM_SUBJ] }]);

    // lookup([CUSTOM_SUBJ]) MUST return ONLY CUSTOM_SUBJ.
    const snap = { seq: Number(allRecords.at(-1)!.seq), at: 1_700_000_000_000 };
    const lookedUp = await gatesSource.lookup([CUSTOM_SUBJ], snap);
    expect(lookedUp.rows.map((r) => r.subject)).toEqual([CUSTOM_SUBJ]);
    expect(lookedUp.rows[0]?.status).toBe("covered");

    // Full snapshot includes both PR_SUBJ (failed) and CUSTOM_SUBJ (covered).
    const full = await gatesSource.snapshot("default", snap);
    expect(full.rows.map((r) => r.subject).sort()).toEqual([PR_SUBJ, CUSTOM_SUBJ].sort());

    const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
    const ownerCtx = makeSliceCtx(ownerAuth, snap.at);

    const prRow = full.rows.find((r) => r.subject === PR_SUBJ)!;
    expect(prRow.status).toBe("failed");
    const prItem = gatesSlice.project(gatesSource.visible(ownerAuth, prRow)!, ownerCtx)!;
    expect(ItemSchema.safeParse(prItem).success).toBe(true);
    expect(prItem.severity).toBe("act");
    expect(prItem.subject).toEqual({ kind: "pr", repo: "gitlab.example.com/acme/billing", number: 7 });
    expect(formatTarget(prItem.open)).toBe("niwa://entity/pr/gitlab.example.com%2Facme%2Fbilling/7?section=evidence");
    expect(prItem.title).toContain("security-gates");

    const customRow = full.rows.find((r) => r.subject === CUSTOM_SUBJ)!;
    const customItem = gatesSlice.project(gatesSource.visible(ownerAuth, customRow)!, ownerCtx)!;
    expect(ItemSchema.safeParse(customItem).success).toBe(true);
    expect(formatTarget(customItem.open)).toBe("niwa://screen/evidence.gates?subject=plan%2Frev-3%2Fnode-2");

    // Stale coverage detection when head moves past earlier verdict.
    await client.call(evidenceAttest, {
      subject: CUSTOM_SUBJ,
      claim: { kind: "verdict", name: "gates", outcome: "pass", sha: SHA_B },
    });
    const staleLookup = await gatesSource.lookup([CUSTOM_SUBJ], { seq: snap.seq + 1, at: snap.at + 1000 });
    expect(staleLookup.rows[0]?.status).toBe("stale");
    const staleItem = gatesSlice.project(gatesSource.visible(ownerAuth, staleLookup.rows[0]!)!, ownerCtx)!;
    expect(staleItem.severity).toBe("notice");

    // Authorization & publicLine redaction
    const deniedAuth = makeAuth({ isOwner: false, allowedActions: [] });
    expect(gatesSource.visible(deniedAuth, prRow)).toBeNull();

    const publicAuth = makeAuth({ isOwner: false, audience: "publicLine", allowedActions: ["evidence.list"] });
    const safePrRow = gatesSource.visible(publicAuth, prRow)!;
    const publicPrItem = gatesSlice.project(safePrRow, makeSliceCtx(publicAuth, snap.at))!;
    expect(publicPrItem.title).not.toContain("security-gates");
    const safeCustomRow = gatesSource.visible(publicAuth, customRow)!;
    const publicCustomItem = gatesSlice.project(safeCustomRow, makeSliceCtx(publicAuth, snap.at))!;
    expect(publicCustomItem.title).not.toContain("plan/rev-3");
  } finally {
    await client?.close();
    await niwa.close();
    await home.cleanup();
  }
});
