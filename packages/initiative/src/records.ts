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
