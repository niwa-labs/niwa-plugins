import { and, eq, desc } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { ActionDbTransaction as Tx } from "@niwa-labs/niwa/core";
import type { Scope } from "./records.ts";
export type { Tx };
export type Reader = Pick<Tx, "select">;

const state = sqliteTable("initiative_state", {
  id: text("id").primaryKey(),
  scope: text("scope").notNull(),
  kind: text("kind").notNull(),
  value: text("value").notNull(),
  seq: integer("seq").notNull(),
});
export const migration = {
  version: 1,
  name: "initiative_state",
  sql: `CREATE TABLE initiative_state(id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, seq INTEGER NOT NULL);
       CREATE INDEX initiative_scope ON initiative_state(scope, kind, seq);`,
};
type Kind = "duty" | "observation" | "rule" | "scan" | "generation" | "release" | "inspection";
const partition = (s: Scope) => JSON.stringify([s.namespace, s.user]);
export function id(s: Scope, kind: Kind, key: string) {
  return "initiative:" + new Bun.CryptoHasher("sha256").update(JSON.stringify([partition(s), kind, key])).digest("hex");
}
export function read<T>(tx: Reader, token: string): T | undefined {
  const row = tx.select().from(state).where(eq(state.id, token)).get();
  return row && JSON.parse(row.value);
}
export function list<T>(tx: Reader, s: Scope, kind: Kind): T[] {
  return tx
    .select()
    .from(state)
    .where(and(eq(state.scope, partition(s)), eq(state.kind, kind)))
    .orderBy(desc(state.seq))
    .all()
    .map((row) => JSON.parse(row.value));
}
export function save(tx: Tx, s: Scope, kind: Kind, key: string, data: unknown, seq: number) {
  const value = JSON.stringify(data);
  tx.insert(state)
    .values({ id: id(s, kind, key), scope: partition(s), kind, value, seq })
    .onConflictDoUpdate({ target: state.id, set: { value, seq } })
    .run();
}

export function forgetObservation(tx: Tx, s: Scope, key: string) {
  tx.delete(state)
    .where(eq(state.id, id(s, "observation", key)))
    .run();
}
