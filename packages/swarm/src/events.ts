import type { RecordType, StoredRecord } from "@niwa-labs/core";
import type { SwarmTx } from "./artifacts.ts";
import { SwarmChanged } from "./records.ts";

export type SwarmWaitEventKind = "post" | "state" | "grant" | "channel";

export interface SwarmWaitEvent {
  readonly mission: string;
  readonly kind: SwarmWaitEventKind;
  readonly channel?: string;
  readonly seq?: number;
}

type Listener = (event: SwarmWaitEvent) => void;

/**
 * In-process mission-scoped wakeup bus driven exclusively by committed records (`api.onCommit`).
 * Guarantees zero cross-mission wakes and zero wasted polling for external `swarm.wait` callers.
 */
export class SwarmWaitBus {
  private readonly listeners = new Map<string, Set<Listener>>();

  subscribe(mission: string, listener: Listener): () => void {
    let set = this.listeners.get(mission);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(mission, set);
    }
    set.add(listener);
    return () => {
      const cur = this.listeners.get(mission);
      if (cur === undefined) return;
      cur.delete(listener);
      if (cur.size === 0) this.listeners.delete(mission);
    };
  }

  publish(event: SwarmWaitEvent): void {
    const set = this.listeners.get(event.mission);
    if (set === undefined || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // Isolate waiter callback errors
      }
    }
  }

  handleCommittedRecords(records: readonly StoredRecord[]): void {
    for (const rec of records) {
      if (rec.type === "swarm.posted") {
        const data = rec.data as { mission?: string; channel?: string; seq?: number };
        if (typeof data.mission === "string") {
          this.publish({
            mission: data.mission,
            kind: "post",
            channel: data.channel,
            seq: data.seq,
          });
        }
      } else if (rec.type === "swarm.state-changed" || rec.type === "swarm.closed") {
        const data = rec.data as { mission?: string };
        if (typeof data.mission === "string") {
          this.publish({ mission: data.mission, kind: "state" });
        }
      } else if (rec.type === "swarm.channel-changed") {
        const data = rec.data as { mission?: string; channel?: string };
        if (typeof data.mission === "string") {
          this.publish({ mission: data.mission, kind: "channel", channel: data.channel });
        }
      }
    }
  }
}

/**
 * Emit a domain record plus the paired `SwarmChanged` signal inside the active SQLite transaction
 * so database state and journal notifications commit atomically (Section 3.1 & 3.8).
 */
export function emitSwarmRecord<T>(
  tx: SwarmTx,
  type: RecordType<T>,
  data: T,
  change?: {
    mission: string;
    rev: number;
    at: number;
    actorId: string;
    epoch: number;
    commandId?: string;
    sections: string[];
    entityIds: string[];
    actionable: boolean;
  },
): StoredRecord {
  const rec = tx.emit(type, data);
  if (change !== undefined) {
    tx.emit(SwarmChanged, {
      v: 1,
      mission: change.mission,
      rev: change.rev,
      at: change.at,
      actorId: change.actorId,
      ...(change.commandId === undefined ? {} : { commandId: change.commandId }),
      epoch: change.epoch,
      sections: change.sections,
      entityIds: change.entityIds,
      actionable: change.actionable,
    });
  }
  return rec;
}
