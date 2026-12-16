/** Pure view helpers for plans: progress, ordering, revision diffing, and revision parsing. */

import type { WorkState } from "@niwa-labs/niwa/ui-kit";

import type { ItemState, PlanItem, PlanSummary } from "../records.ts";

export const ITEM_RING: Readonly<Record<ItemState, WorkState>> = {
  open: "waiting",
  planned: "pending",
  done: "done",
  dropped: "skipped",
};

export const ITEM_LABEL: Readonly<Record<ItemState, string>> = {
  open: "Ждёт решения",
  planned: "Запланирован",
  done: "Выполнен",
  dropped: "Снят",
};

export function progressOf(items: readonly PlanItem[]): { counts: Record<ItemState, number>; done: number; total: number } {
  const counts: Record<ItemState, number> = { open: 0, planned: 0, done: 0, dropped: 0 };
  for (const item of items) counts[item.state] += 1;
  return { counts, done: counts.done, total: items.length - counts.dropped };
}

export function plansInOrder(plans: readonly PlanSummary[]): PlanSummary[] {
  return [...plans].sort((a, b) => Number(b.open > 0) - Number(a.open > 0) || a.of.localeCompare(b.of));
}

export type ItemChange =
  | { kind: "added"; item: PlanItem }
  | { kind: "removed"; item: PlanItem }
  | { kind: "changed"; item: PlanItem; before: PlanItem }
  | { kind: "same"; item: PlanItem };

export function changesBetween(before: readonly PlanItem[], after: readonly PlanItem[]): ItemChange[] {
  const earlier = new Map(before.map((item) => [item.id, item]));
  const kept = new Set<string>();
  const changes: ItemChange[] = after.map((item): ItemChange => {
    const was = earlier.get(item.id);
    if (was === undefined) return { kind: "added", item };
    kept.add(item.id);
    return was.text === item.text && was.state === item.state && was.note === item.note
      ? { kind: "same", item }
      : { kind: "changed", item, before: was };
  });
  for (const item of before) if (!kept.has(item.id)) changes.push({ kind: "removed", item });
  return changes;
}

export function changeText(change: Extract<ItemChange, { kind: "changed" }>): string {
  const parts: string[] = [];
  if (change.before.state !== change.item.state) {
    parts.push(`${ITEM_LABEL[change.before.state]} → ${ITEM_LABEL[change.item.state]}`);
  }
  if (change.before.text !== change.item.text) parts.push("Текст обновлён");
  if (change.before.note !== change.item.note) {
    parts.push(change.item.note === undefined ? "Заметка удалена" : "Заметка обновлена");
  }
  return parts.join(", ");
}

export function revisionOf(asked: string | number | undefined, revisions: number): number | undefined {
  if (asked === undefined) return undefined;
  const raw = typeof asked === "number" ? String(asked) : asked;
  if (!/^[1-9][0-9]*$/.test(raw)) return undefined;
  const rev = Number(raw);
  return rev <= revisions ? rev : undefined;
}
