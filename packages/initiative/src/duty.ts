import { Changed, Linked, type Scope, type Duty, type Delivery, type Check } from "./records.ts";
import { id, read, save, type Tx } from "./store.ts";
import { attention } from "./attention.ts";

export type Episode = {
  scope: Scope;
  item: Delivery;
  updatedAt?: number;
  uncertain: boolean;
  remote?: boolean;
  sources?: { source: string; topic: string }[];
};
export function get(tx: Tx, s: Scope, key: string) {
  const row = read<Episode>(tx, id(s, "duty", key));
  if (!row) throw new Error("Unknown delivery");
  return row;
}
export function submit(tx: Tx, s: Scope, d: Duty, remote = false, sources?: Episode["sources"]) {
  const row = read<Episode>(tx, id(s, "duty", d.key));
  const old = row?.item;
  if (old) {
    if (!!row?.remote !== remote || old.subject !== d.subject || old.expected !== d.expected || old.dueAt !== d.dueAt)
      throw new Error("Delivery key already bound");
    return old;
  }
  const item: Delivery = { ...d, status: "pending" };
  const change = tx.emit(remote ? Linked : Changed, { ...s, ...item });
  save(tx, s, "duty", d.key, { scope: s, item, updatedAt: change.at, sources, uncertain: false, remote }, change.seq);
  return item;
}
export function check(tx: Tx, s: Scope, c: Check, notify: boolean, remote = false) {
  const row = get(tx, s, c.key),
    old = row.item;
  if (!!row.remote !== remote) throw new Error("Wrong responsible party");
  if (old.status === "done" || old.status === "cancelled") return old;
  if (c.status === "done" && !c.receipt?.trim()) throw new Error("Verified receipt required");
  if (c.status === "pending") return old;
  const uncertain = c.status === "unknown" || (row.uncertain && c.status === "attention");
  // A transport acknowledgement cannot undo a lost result or an overdue alert.
  if ((row.uncertain || old.status === "attention") && c.status === "waiting") return old;
  const item: Delivery = { ...old, status: c.status === "unknown" ? "attention" : c.status };
  if (c.status === "done") item.receipt = c.receipt;
  if (item.status === old.status && row.uncertain === uncertain) return old;
  const change = tx.emit(remote ? Linked : Changed, { ...s, ...item });
  save(tx, s, "duty", c.key, { scope: s, item, updatedAt: change.at, sources: row.sources, uncertain, remote }, change.seq);
  if (notify)
    attention(
      tx,
      s,
      c.key,
      item.subject,
      uncertain ? "Исход неизвестен. Сверьте результат перед повтором." : item.expected,
      old.status === "attention",
      item.status === "attention",
    );
  return item;
}
