/** What a commitment card shows of where a commitment stands. */

import type { Viewer } from "@niwa-labs/cockpit-sdk";
import type { WorkState } from "@niwa-labs/ui-kit";

import { commitmentCancel } from "../actions.ts";
import type { CommitmentItem, CommitmentStatus } from "../actions.ts";

export const RING: Record<CommitmentStatus, WorkState> = {
  proposed: "waiting",
  open: "pending",
  due: "running",
  kept: "done",
  "kept-late": "done",
  missed: "failed",
  cancelled: "stopped",
  declined: "skipped",
};

export const STATUS_LABEL: Record<CommitmentStatus, string> = {
  proposed: "Ждёт подтверждения",
  open: "Открыто",
  due: "Срок наступил",
  kept: "Выполнено",
  "kept-late": "Выполнено с опозданием",
  missed: "Просрочено",
  cancelled: "Отменено",
  declined: "Отклонено",
};

export function commitmentsByStatus<T extends Pick<CommitmentItem, "status" | "due">>(items: readonly T[]) {
  const open = items.filter((item) => cancellable(item.status));
  open.sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));
  return { open, history: items.filter((item) => !cancellable(item.status)) };
}

/** Whether a commitment may still be cancelled: it has not ended. */
export function cancellable(status: CommitmentStatus): boolean {
  return status === "proposed" || status === "open" || status === "due";
}

/** Show the cancel control when both the caller's grant and the promise allow it. */
export function canCancel(commitment: Pick<CommitmentItem, "canCancel">, viewer: Pick<Viewer, "can">): boolean {
  return commitment.canCancel === true && viewer.can(commitmentCancel);
}
