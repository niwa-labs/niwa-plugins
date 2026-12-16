import { Attention, type Scope } from "./records.ts";
import type { Tx } from "./store.ts";

// Only edges reach a person's inbox. Changing evidence updates the view in place.
export function attention(tx: Tx, s: Scope, key: string, subject: string, reason: string, was: boolean, open: boolean) {
  if (was !== open) tx.emit(Attention, { ...s, key, subject, reason, open });
}
