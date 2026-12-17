import { realpathSync } from "node:fs";
import { fileTarget } from "@niwa-labs/niwa/proc/records";
import { schemas } from "./schemas.ts";
import { createHash } from "node:crypto";
import { stableJson, type Caller } from "@niwa-labs/niwa/core";
import { actionRef, record, type ActionRef } from "@niwa-labs/niwa/core";
import { offerKey } from "@niwa-labs/niwa/plugin";
import { z } from "zod";

const text = z.string().trim().min(1);
const notes = z.array(text.max(1200)).max(32);
const key = text.max(160);
export const { Delivery, DevBrief, DevExecutor, DevResult } = schemas(z);
export type Delivery = z.infer<typeof Delivery>;
export type DevBrief = z.infer<typeof DevBrief>;
export type DevExecutor = z.infer<typeof DevExecutor>;
export type DevResult = z.infer<typeof DevResult>;

export const DevStarted = z.strictObject({
  run: text,
  executor: DevExecutor,
  reason: text,
  delivery: Delivery,
  policy: text,
  link: text,
});
export type DevStarted = z.infer<typeof DevStarted>;

export const devStart = actionRef("dev.start", {
  description: "Start development after agreeing a brief. Describe the work, not the engine. Returns a durable run for workflow.inspect or CLI `niwa wait`. No publication by default.",
  input: DevBrief,
  output: DevStarted,
  target: (input) => fileTarget(realpathSync(input.cwd)),
});

const release = z.enum(["merge", "release", "deploy"]);
export const DeliveryStart = z.strictObject({
  key, cwd: text, revision: text, target: text, delivery: release, pr: text.optional(), refs: notes.optional(),
});
export const DeliveryRef = z.strictObject({ reference: text });
export const DeliveryVerify = DeliveryStart.pick({ cwd: true, revision: true, target: true, delivery: true }).extend(DeliveryRef.shape);
export const DeliveryEvidence = z.strictObject({
  status: z.enum(["pending", "verified", "failed"]), summary: text, receipt: text.optional(), revision: text.optional(),
});
export type DeliveryStart = z.infer<typeof DeliveryStart>;
export type DeliveryRef = z.infer<typeof DeliveryRef>;
export type DeliveryVerify = z.infer<typeof DeliveryVerify>;
export type DeliveryEvidence = z.infer<typeof DeliveryEvidence>;
export interface DeliveryPort {
  readonly start: ActionRef<DeliveryStart, DeliveryRef>;
  readonly verify: ActionRef<DeliveryVerify, DeliveryEvidence>;
}
export const DELIVERY = offerKey<DeliveryPort>("dev.delivery", "dev", { optional: true });

export const DevRouted = record("dev.routed", z.strictObject({
  ref: text, run: text, executor: DevExecutor, reason: text, policy: text, delivery: Delivery,
}), { providerOnly: "dev" });

export const digest = (data: unknown) => createHash("sha256").update(stableJson(data)).digest("hex");
export function identity(caller: Caller) {
  if (caller.kind === "host") return "host";
  if (caller.kind !== "client" || !caller.principal) throw new Error("Missing DevStart principal");
  return stableJson([caller.principal.kind, caller.principal.id]);
}
export function devRequestRef(caller: Caller, key: string) {
  return digest([identity(caller), key]);
}
