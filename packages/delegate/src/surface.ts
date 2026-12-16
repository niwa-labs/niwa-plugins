/**
 * Surface source, glance slice (`delegate.decisions`), and UI module manifest for `@niwa-labs/niwa-delegate`.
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
  type ReadContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import { delegateDecisionsTable } from "./index.ts";
import { DecisionMade, DecisionRevoked, type DecisionKind } from "./records.ts";

export interface DelegateDecisionRow {
  readonly id: string;
  readonly description: string;
  readonly area: string;
  readonly kind: DecisionKind;
  readonly request: string;
  readonly madeSeq: number;
  readonly revoked: boolean;
  readonly revokedReason: string | null;
}

export interface DelegateSurfaceDeps {
  readonly db: Pick<PluginDb, "open" | "client">;
}

export interface DelegateSurfaces {
  readonly source: Source<string, DelegateDecisionRow, DelegateDecisionRow>;
  readonly slice: SliceSpec<DelegateDecisionRow>;
  readonly uiModule: UiModule;
}

function readDecisionRows(db: Pick<PluginDb, "open" | "client">, ids?: readonly string[]): DelegateDecisionRow[] {
  if (!db.open) return [];
  const rows =
    ids === undefined
      ? db.client.select().from(delegateDecisionsTable).all()
      : ids.length === 0
        ? []
        : db.client.select().from(delegateDecisionsTable).where(inArray(delegateDecisionsTable.id, [...ids])).all();
  return rows.map((row) => ({
    id: row.id,
    description: row.description,
    area: row.area,
    kind: row.kind as DecisionKind,
    request: row.request,
    madeSeq: row.madeSeq,
    revoked: row.revoked !== 0,
    revokedReason: row.revokedReason,
  }));
}

export function createDelegateSurfaces(deps: DelegateSurfaceDeps): DelegateSurfaces {
  const source = defineSource<string, DelegateDecisionRow, DelegateDecisionRow>({
    id: "delegate.decisions",
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      let reset = false;
      for (const rec of commit.records) {
        if (rec.type === DecisionMade.name) {
          const id = (rec.data as { id?: unknown } | null)?.id;
          if (typeof id === "string" && id.length > 0) keys.add(id);
          else reset = true;
        } else if (rec.type === DecisionRevoked.name) {
          const id = (rec.data as { decision?: unknown } | null)?.decision;
          if (typeof id === "string" && id.length > 0) keys.add(id);
          else reset = true;
        }
      }
      if (reset) return [{ kind: "reset" }];
      if (keys.size > 0) return [{ kind: "keys", keys: [...keys] }];
      return [];
    },
    snapshot(_partition, at) {
      return { rows: readDecisionRows(deps.db), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      return { rows: readDecisionRows(deps.db, keys), rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row) {
      if (!auth.isOwner && !auth.canCall("delegate.decision.list")) return null;
      if (auth.audience === "publicLine" || auth.audience === "model") {
        return {
          ...row,
          description: `Policy decision (${row.area})`,
          revokedReason: null,
        };
      }
      return row;
    },
  });

  const slice = defineSlice<DelegateDecisionRow>({
    id: "delegate.decisions",
    source,
    title: "Delegated Decisions",
    more: target.screen("delegate.decisions"),
    select: (row) => !row.revoked,
    project(row): Item {
      return {
        id: `delegate.decision/${row.id}`,
        subject: { kind: "decision", id: row.id },
        severity: row.kind === "owner" ? "info" : "notice",
        short: `${row.area}: ${row.description}`,
        title: row.description,
        subtitle: `area ${row.area} · by ${row.kind}`,
        origin: row.kind === "agent" ? "agent" : "system",
        measures: [{ kind: "phase", name: row.kind }],
        open: target.screen("delegate.decisions", { id: row.id }),
        commands: ["delegate.revoke"],
        related: [{ kind: "request", id: row.request }],
        sortAt: row.madeSeq,
      };
    },
  });

  const uiModule = defineUiModule({
    id: "delegate",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "delegate.decisions",
        title: "Delegated Decisions",
        params: z.object({
          id: z.string().optional(),
          area: z.string().optional(),
          includeRevoked: z.union([z.boolean(), z.string()]).optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["delegate.revoke", "delegate.decide"],
        description: "Standing policy decisions made by owner, agents, or area judges, with revocation.",
      },
    ],
  });

  return { source, slice, uiModule };
}
