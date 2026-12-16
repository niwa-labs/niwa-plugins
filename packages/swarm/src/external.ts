import { and, eq } from "drizzle-orm";
import { stableJson } from "@niwa-labs/niwa/core";
import type { PluginDb } from "@niwa-labs/niwa/plugin";
import { sha256Hex } from "./artifacts.ts";
import type { SwarmTx } from "./artifacts.ts";
import { swarmExternalGrantsTable } from "./db.ts";

export function canonicalDigest(value: unknown): string {
  return sha256Hex(stableJson(value));
}

export type ExternalGrantRole = "reader" | "participant" | "supervisor";

const ROLE_VERBS: Record<ExternalGrantRole, readonly string[]> = {
  reader: ["list", "status", "snapshot", "changes", "read", "wait", "plan.get", "thread", "activity", "reel", "evidence", "metrics", "models", "artifact.read"],
  participant: ["list", "status", "snapshot", "changes", "read", "wait", "post", "plan.get", "thread", "activity", "reel", "evidence", "metrics", "models", "artifact.read"],
  supervisor: ["list", "status", "snapshot", "changes", "read", "wait", "post", "command.get", "plan.get", "thread", "activity", "reel", "evidence", "metrics", "models", "artifact.read"],
};

export type SwarmReadableDb = Pick<PluginDb, "client">;
export type SwarmWritableDb = Pick<PluginDb, "client" | "open" | "transaction">;

/**
 * Grant mission-scoped external access to an unbound principal (Section 3.9).
 * Destructive or mutating control verbs (add/kill/model/pause/resume/cancel) must be listed explicitly in `extraVerbs`.
 */
export function grantExternalAccess(
  dbOrTx: SwarmWritableDb | SwarmTx,
  params: {
    principal: string;
    mission: string;
    role?: ExternalGrantRole;
    verbs?: readonly string[];
    channel?: string;
    expires?: number | null;
  },
): void {
  const verbs = new Set<string>(params.verbs ?? []);
  if (params.role !== undefined) {
    for (const v of ROLE_VERBS[params.role]) verbs.add(v);
  }
  const channel = params.channel ?? "*";
  const run = (tx: SwarmTx) => {
    for (const verb of verbs) {
      const existing = tx
        .select()
        .from(swarmExternalGrantsTable)
        .where(
          and(
            eq(swarmExternalGrantsTable.principal, params.principal),
            eq(swarmExternalGrantsTable.m, params.mission),
            eq(swarmExternalGrantsTable.verb, verb),
            eq(swarmExternalGrantsTable.channel, channel),
          ),
        )
        .get();
      if (existing === undefined) {
        tx.insert(swarmExternalGrantsTable)
          .values({
            principal: params.principal,
            m: params.mission,
            verb,
            channel,
            expires: params.expires ?? null,
            rev: 1,
          })
          .run();
      } else {
        tx.update(swarmExternalGrantsTable)
          .set({ expires: params.expires ?? null, rev: existing.rev + 1 })
          .where(
            and(
              eq(swarmExternalGrantsTable.principal, params.principal),
              eq(swarmExternalGrantsTable.m, params.mission),
              eq(swarmExternalGrantsTable.verb, verb),
              eq(swarmExternalGrantsTable.channel, channel),
            ),
          )
          .run();
      }
    }
  };
  if ("transaction" in dbOrTx && "open" in dbOrTx) {
    dbOrTx.transaction((tx) => run(tx));
  } else {
    run(dbOrTx as SwarmTx);
  }
}

export function revokeExternalAccess(
  db: SwarmWritableDb,
  params: { principal: string; mission: string; verb?: string },
): void {
  db.transaction((tx) => {
    if (params.verb !== undefined) {
      tx.delete(swarmExternalGrantsTable)
        .where(
          and(
            eq(swarmExternalGrantsTable.principal, params.principal),
            eq(swarmExternalGrantsTable.m, params.mission),
            eq(swarmExternalGrantsTable.verb, params.verb),
          ),
        )
        .run();
    } else {
      tx.delete(swarmExternalGrantsTable)
        .where(
          and(
            eq(swarmExternalGrantsTable.principal, params.principal),
            eq(swarmExternalGrantsTable.m, params.mission),
          ),
        )
        .run();
    }
  });
}

/** List mission ids visible to an external principal. */
export function listExternalVisibleMissions(
  db: PluginDb,
  principal: string,
  now: number,
): Set<string> {
  const rows = db.client
    .select()
    .from(swarmExternalGrantsTable)
    .where(eq(swarmExternalGrantsTable.principal, principal))
    .all();
  const visible = new Set<string>();
  for (const row of rows) {
    if (row.expires !== null && row.expires <= now) continue;
    if (row.m !== "*") visible.add(row.m);
  }
  return visible;
}
