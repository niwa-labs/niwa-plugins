import { actionRef, record } from "@niwa-labs/niwa/core";
import { z } from "zod";

export const Key = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const words = (max: number) => z.string().max(max).regex(/\S/);
export const Scope = z.object({ namespace: words(128), user: words(128) });
export type Scope = z.infer<typeof Scope>;
export const Duty = z.strictObject({
  key: Key,
  subject: words(500),
  expected: words(2000),
  dueAt: z.int().nonnegative().optional(),
});
export type Duty = z.infer<typeof Duty>;
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const GeneratedId = z.string().regex(/^generated-[a-f0-9]{40}$/);
export const GenerationTarget = z.strictObject({
  kind: z.enum(["app", "report", "workflow"]),
  update: z.strictObject({ id: GeneratedId, expectedHead: Digest }).optional(),
});
export const GenerationRequest = Duty.extend(GenerationTarget.shape);
export type GenerationRequest = z.infer<typeof GenerationRequest>;
export const Generation = GenerationRequest.extend({
  id: GeneratedId,
  phase: z.enum(["queued", "building", "draft", "publishing", "approval", "active", "blocked", "declined", "restored"]),
  digest: Digest.optional(),
  version: Digest.optional(),
  previousVersion: Digest.optional(),
  current: z.boolean().optional(),
  reason: words(1000).optional(),
  receipt: words(2000).optional(),
  updatedAt: z.int().nonnegative(),
});
export type Generation = z.infer<typeof Generation>;
export const GenerationChanged = record(
  "initiative.generation-changed",
  z.strictObject({ token: z.string().regex(/^initiative:[a-f0-9]{64}$/), phase: Generation.shape.phase }),
  { providerOnly: "initiative" },
);

export const GenerationPreview = z.strictObject({
  generation: Generation,
  files: z.record(z.string(), z.string()),
  checks: z.array(z.string()),
  permissions: z.array(z.string()),
  audience: z.array(z.string()),
  source: Key,
  rows: z.int().nonnegative(),
});
export type GenerationPreview = z.infer<typeof GenerationPreview>;
export const DatasetRow = z.record(Key, z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]));
export type DatasetRow = z.infer<typeof DatasetRow>;
export const initiativeGenerate = actionRef("initiative.generate", {
  description: "Request a private app, report or workflow draft. Does not authorize publication.",
  input: GenerationRequest,
  output: Generation,
});
export const initiativeGeneration = actionRef("initiative.generation", {
  description: "Read a generation request and its verified release, if any.",
  input: z.strictObject({ key: Key }),
  output: Generation,
});
export const initiativePreview = actionRef("initiative.preview", {
  description: "Inspect the exact private source files, audience, required permissions and validation results before review.",
  input: z.strictObject({ key: Key }),
  output: GenerationPreview,
});
export const initiativeReview = actionRef("initiative.review", {
  description: "Release or decline one reviewed draft by its immutable digest. Extra app permissions need separate approval.",
  input: z.strictObject({ key: Key, digest: Digest, allow: z.boolean() }),
  output: Generation,
});
export const initiativeApprove = actionRef("initiative.approve", {
  description: "Apply an explicit owner decision to this exact pending Apps version and expected predecessor.",
  input: z.strictObject({ key: Key, version: Digest, allow: z.boolean() }),
  output: Generation,
});
export const initiativeRestore = actionRef("initiative.restore", {
  description: "Restore the approved predecessor of this generated release only while its reviewed version is active.",
  input: z.strictObject({ key: Key, version: Digest }),
  output: Generation,
});
// Bound the whole authorized source separately from the transport page.
export const MAX_SOURCE_ROWS = 20_000;
const pageInput = {
  offset: z.int().nonnegative().max(MAX_SOURCE_ROWS).optional(),
  snapshot: Digest.optional(),
};
export const initiativeDataset = actionRef("initiative.dataset", {
  description: "Read the authorized live projection for an approved generated app as the current viewer. Continue with offset=nextOffset and snapshot.",
  input: z.strictObject({ id: GeneratedId, digest: Digest, ...pageInput }),
  output: z.strictObject({
    rows: z.array(DatasetRow).max(500), truncated: z.boolean(),
    total: z.int().nonnegative().optional(), nextOffset: z.int().positive().optional(), snapshot: Digest.optional(),
  }),
});
export type ProjectionPage = z.infer<typeof initiativeDataset.output>;
export const initiativeReport = actionRef("initiative.report", {
  description: "Read a personal draft report from its live source without publishing an app or changing permissions. Continue with offset=nextOffset and snapshot.",
  input: z.strictObject({ key: Key, digest: Digest, ...pageInput }),
  output: initiativeDataset.output,
});
const Status = z.enum(["pending", "waiting", "attention", "done", "cancelled"]);
export const Delivery = Duty.extend({ status: Status, receipt: words(2000).optional() });
export type Delivery = z.infer<typeof Delivery>;
export const Check = z.strictObject({ key: Key, status: Status.or(z.literal("unknown")), receipt: words(2000).optional() });
export type Check = z.infer<typeof Check>;
export const Changed = record("initiative.changed", Scope.extend(Delivery.shape), { providerOnly: "initiative" });
export const Attention = record(
  "initiative.attention",
  Scope.extend({
    key: Key,
    subject: words(500),
    reason: words(2000),
    open: z.boolean(),
  }),
  { providerOnly: "initiative" },
);
export const Proposal = z.object({
  generation: GenerationTarget.optional(),
  expected: words(2000).optional(),
  refs: z.array(Key).optional(),
  rule: Key,
  title: words(500),
  state: z.enum(["proposed", "active", "declined"]),
});
export const Reflected = record("initiative.reflected", Scope.extend(Proposal.shape), { providerOnly: "initiative" });
export const Fact = z.strictObject({
  request: z.boolean().optional(),
  topic: Key,
  evidence: words(500),
  impact: words(500).optional(),
  resolved: z.boolean().optional(),
});
export type Fact = z.infer<typeof Fact>;
export const Finding = z.object({
  conclusion: z.string().optional(),
  refs: z.array(Key).optional(),
  topic: Key,
  evidence: z.array(words(500)),
  totalChars: z.int().nonnegative(),
  readHint: z.string(),
  impact: words(500).optional(),
  closed: z.boolean(),
});
export const Observed = record("initiative.observed", Scope.extend(Finding.shape), { providerOnly: "initiative" });

export const initiativeSubmit = actionRef("initiative.submit", {
  description: "Register one delivery under a stable key in the authenticated scope.",
  input: Duty,
  output: Delivery,
});
export const initiativeGet = actionRef("initiative.get", {
  description: "Inspect one delivery in your scope.",
  input: z.strictObject({ key: Key }),
  output: Delivery,
});
export const initiativeCheck = actionRef("initiative.check", {
  description: "Record a trusted reconciliation. Completion needs a verified receipt.",
  input: Check,
  output: Delivery,
});
export const initiativeView = actionRef("initiative.view", {
  description: "Current scoped deliveries, actionable findings and proposals.",
  input: z.strictObject({}),
  output: z.object({
    items: z.array(Delivery.extend({ updatedAt: z.int().optional() })),
    uncertain: z.array(Key),
    delegated: z.array(Key),
    findings: z.array(Finding),
    connections: z.array(z.object({ reference: z.string(), evidence: z.tuple([words(500), words(500)]) })),
    proposals: z.array(Proposal),
    generations: z.array(Generation).optional(),
  }),
});
export const initiativeDecide = actionRef("initiative.decide", {
  description: "Authorize or disable a configured duty for future events only.",
  input: z.strictObject({ rule: Key, allow: z.boolean() }),
  output: Proposal,
});

// Remote links never emit the local execution trigger.
export const Linked = record("initiative.linked", Scope.extend(Delivery.shape), { providerOnly: "initiative" });
export const initiativeDelegate = actionRef("initiative.delegate", {
  description: "Send exactly these terms once to the configured responsible party.",
  input: Duty,
  output: Delivery,
});
export const initiativeRefresh = actionRef("initiative.refresh", {
  description: "Reconcile a remote link by key without submitting again.",
  input: z.strictObject({ key: Key }),
  output: Delivery,
});

export const initiativeInbox = actionRef("initiative.inbox", {
  description: "List decisions for the authenticated viewer without exposing other addressees.",
  input: z.strictObject({ cursor: z.string().optional() }),
  output: z.object({
    requests: z.array(z.object({ id: z.string(), title: z.string(), deadline: z.number().optional() })),
    nextCursor: z.string().optional(),
  }),
});
