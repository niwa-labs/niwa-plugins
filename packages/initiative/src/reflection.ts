import type { StoredRecord } from "@niwa-labs/niwa/core";
import { Reflected, type Duty, type Scope, type Proposal } from "./records.ts";
import { id, read, save, type Tx } from "./store.ts";
import type { z } from "zod";

// A host-authored rule binds the permitted purpose, trigger and operation.
// New terms require a new versioned rule key.
export type Rule = {
  key: string;
  title: string;
  authorize: (s: Scope) => boolean;
};
export type Reflection = {
  state: "seen" | z.infer<typeof Proposal>["state"];
  rule: string;
  title: string;
  first: string;
  last: number;
};
export function reflect(tx: Tx, s: Scope, r: Rule, row: StoredRecord, duty: Duty) {
  if (!r.authorize(s)) return false;
  const old = read<Reflection>(tx, id(s, "rule", r.key));
  if (old && (row.seq <= old.last || old.title !== r.title || old.state === "declined")) return false;
  if (old?.state === "active") return true;
  if (old?.first === duty.key || old?.state === "proposed") return false;
  const state = old ? "proposed" : "seen";
  const entry = { rule: r.key, title: r.title, first: old?.first ?? duty.key, last: row.seq, state };
  if (state === "proposed") tx.emit(Reflected, { ...s, rule: r.key, title: r.title, state });
  save(tx, s, "rule", r.key, entry, row.seq);
  return false;
}
export function decide(tx: Tx, s: Scope, r: Rule, allow: boolean) {
  const old = read<Reflection>(tx, id(s, "rule", r.key));
  if (!old || !["proposed", "active"].includes(old.state) || r.title !== old.title || (allow && !r.authorize(s)))
    throw new Error("No matching authorized proposal");
  const proposal: z.infer<typeof Proposal> = { rule: r.key, title: r.title, state: allow ? "active" : "declined" };
  if (old.state !== proposal.state) {
    const { seq } = tx.emit(Reflected, { ...s, ...proposal });
    save(tx, s, "rule", r.key, { ...old, ...proposal, last: seq }, seq);
  }
  return proposal;
}
