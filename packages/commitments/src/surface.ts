/**
 * Surface source, glance slice (`commitments.due`), and UI module manifest for `@niwa-labs/niwa-commitments`.
 *
 * Pure server module (zero React or browser UI imports).
 */

import { fileURLToPath } from "node:url";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Change,
  type Commit,
  type Item,
  type Measure,
  type ReadContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import {
  commitmentPendingRequestsTable,
  commitmentsTable,
} from "./index.ts";
import {
  CommitmentCancelled,
  CommitmentDeclined,
  CommitmentDelivered,
  CommitmentKept,
  CommitmentMade,
  CommitmentMissed,
  CommitmentProposed,
  type CommitmentParty,
  type CommitmentStatus,
} from "./records.ts";

export interface CommitmentSurfaceRow {
  readonly id: string;
  readonly description: string;
  readonly text: string;
  readonly to: string;
  readonly party: CommitmentParty;
  readonly due: number | null;
  readonly status: CommitmentStatus;
  readonly pendingRequestId: string | null;
  readonly createdOrder: number;
}

export interface CommitmentsSurfaceDeps {
  readonly db: Pick<PluginDb, "open" | "client">;
  readonly graceMs: number;
}

export interface CommitmentsSurfaces {
  readonly source: Source<string, CommitmentSurfaceRow, CommitmentSurfaceRow>;
  readonly slice: SliceSpec<CommitmentSurfaceRow>;
  readonly uiModule: UiModule;
}

const COMMITMENT_RECORD_TYPES = new Set<string>([
  CommitmentProposed.name,
  CommitmentMade.name,
  CommitmentDeclined.name,
  CommitmentDelivered.name,
  CommitmentKept.name,
  CommitmentMissed.name,
  CommitmentCancelled.name,
]);

const SOON_WINDOW_MS = 24 * 60 * 60 * 1000;

function readCommitments(db: Pick<PluginDb, "open" | "client">, ids?: readonly string[]): CommitmentSurfaceRow[] {
  if (!db.open) return [];
  const rows =
    ids === undefined
      ? db.client.select().from(commitmentsTable).all()
      : ids.length === 0
        ? []
        : db.client.select().from(commitmentsTable).where(inArray(commitmentsTable.id, [...ids])).all();
  if (rows.length === 0) return [];
  const rowIds = rows.map((r) => r.id);
  const pending = db.client
    .select()
    .from(commitmentPendingRequestsTable)
    .where(inArray(commitmentPendingRequestsTable.commitmentId, rowIds))
    .all();
  const reqByCommitment = new Map<string, string>();
  for (const p of pending) reqByCommitment.set(p.commitmentId, p.requestId);
  return rows.map((r) => ({
    id: r.id,
    description: r.description,
    text: r.text,
    to: r.to,
    party: r.party as CommitmentParty,
    due: r.due,
    status: r.status as CommitmentStatus,
    pendingRequestId: reqByCommitment.get(r.id) ?? null,
    createdOrder: r.createdOrder,
  }));
}

export function createCommitmentsSurfaces(deps: CommitmentsSurfaceDeps): CommitmentsSurfaces {
  const source = defineSource<string, CommitmentSurfaceRow, CommitmentSurfaceRow>({
    id: "commitments.due",
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      let reset = false;
      for (const rec of commit.records) {
        if (COMMITMENT_RECORD_TYPES.has(rec.type)) {
          const id = (rec.data as { id?: unknown } | null)?.id;
          if (typeof id === "string" && id.length > 0) {
            keys.add(id);
          } else {
            reset = true;
            break;
          }
        } else if (
          rec.type === "request.created" ||
          rec.type === "request.answered" ||
          rec.type === "request.cancelled" ||
          rec.type === "request.expired"
        ) {
          reset = true;
          break;
        }
      }
      if (reset) return [{ kind: "reset" }];
      if (keys.size > 0) return [{ kind: "keys", keys: [...keys] }];
      return [];
    },
    snapshot(_partition, at) {
      return { rows: readCommitments(deps.db), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      return { rows: readCommitments(deps.db, keys), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row) {
      if (!auth.isOwner && !auth.canCall("commitment.list")) return null;
      if (auth.audience === "publicLine" || auth.audience === "model") {
        return {
          ...row,
          description: `Commitment ${row.id}`,
          text: "",
          to: "redacted",
        };
      }
      return row;
    },
    nextChangeAt(row, now) {
      if (row.due === null) return undefined;
      if (row.status === "open" || row.status === "proposed") {
        if (row.due - SOON_WINDOW_MS > now) return row.due - SOON_WINDOW_MS;
        if (row.due > now) return row.due;
        return row.due + deps.graceMs;
      }
      if (row.status === "due" && row.due + deps.graceMs > now) {
        return row.due + deps.graceMs;
      }
      return undefined;
    },
  });

  const slice = defineSlice<CommitmentSurfaceRow>({
    id: "commitments.due",
    source,
    title: "Commitments",
    more: target.screen("commitments.due"),
    select: (row) =>
      row.status === "proposed" || row.status === "open" || row.status === "due" || row.status === "missed",
    project(row, ctx): Item {
      const overdue = row.status === "missed" || (row.due !== null && row.due <= ctx.now);
      const soon = row.due !== null && row.due - ctx.now <= SOON_WINDOW_MS;
      const severity =
        row.status === "missed" || overdue
          ? "urgent"
          : row.status === "proposed" || row.status === "due"
            ? "act"
            : soon
              ? "notice"
              : "info";
      const measures: Measure[] = [];
      if (row.due !== null) {
        measures.push({ kind: "time", at: row.due, meaning: "due" });
      }
      const hasReq = row.status === "proposed" && row.pendingRequestId !== null;
      return {
        id: `commitment/${row.id}`,
        subject: hasReq ? { kind: "request", id: row.pendingRequestId! } : { kind: "commitment", id: row.id },
        ...(hasReq ? { decisionKey: `request:${row.pendingRequestId!}` } : {}),
        severity,
        short:
          row.status === "proposed"
            ? `Confirm: ${row.description}`
            : row.status === "missed"
              ? `Missed: ${row.description}`
              : row.description,
        title: row.description,
        subtitle: `to ${row.to} · ${row.status}`,
        origin: row.party === "owner" ? "agent" : "system",
        measures,
        open: target.screen("commitments.due", { id: row.id }),
        commands: row.status === "proposed" ? ["commitment.cancel"] : ["commitment.done", "commitment.cancel"],
        ...(hasReq ? { related: [{ kind: "commitment", id: row.id }] } : {}),
        ...(row.due !== null ? { sortAt: row.due } : {}),
      };
    },
  });

  const uiModule = defineUiModule({
    id: "commitments",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "commitments.due",
        title: "Commitments",
        params: z.object({ id: z.string().optional() }),
        layouts: ["full", "pane"],
        commands: ["commitment.make", "commitment.done", "commitment.cancel"],
        description: "Promises with deadlines, confirmation status, completion, and history.",
      },
    ],
  });

  return { source, slice, uiModule };
}
