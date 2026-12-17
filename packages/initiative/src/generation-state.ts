import { DeniedError } from "@niwa-labs/niwa/core";
import { attention } from "./attention.ts";
import { GenerationChanged, GenerationRequest, type Generation, type Scope } from "./records.ts";
import { id, list, read, save, type Reader, type Tx } from "./store.ts";
import type { Draft } from "./generation-bundle.ts";

export type Basis = { source: string; topic: string }[];
export type Job = {
  scope: Scope;
  request: GenerationRequest;
  item: Generation;
  basis?: Basis;
  draft?: Draft;
  open?: boolean;
  effect?: "publish" | "approve" | "reject" | "restore";
  claimed?: boolean;
  seq: number;
};
export const keyFor = (scope: Scope, key: string) => id(scope, "generation", key);
const index = { namespace: "initiative", user: "generated" };
export function release(tx: Reader, app: string, version: string) {
  const token = read<string>(tx, id(index, "release", app + ":" + version));
  return token ? read<Job>(tx, token) : undefined;
}
export function lookup(tx: Reader, scope: Scope, key: string) {
  const row = read<Job>(tx, keyFor(scope, key));
  if (!row) throw new DeniedError("Generation unavailable");
  return row;
}
export function predecessor(tx: Tx, scope: Scope, request: GenerationRequest) {
  if (!request.update) return;
  const { id, expectedHead } = request.update;
  const found = release(tx, id, expectedHead);
  if (!found?.draft || found.scope.namespace !== scope.namespace || found.scope.user !== scope.user ||
      found.item.phase !== "active" || found.draft.version !== expectedHead || found.request.kind !== request.kind)
    throw new DeniedError("No matching approved generated predecessor");
  return found;
}
export function persist(tx: Tx, row: Job) {
  save(tx, row.scope, "generation", row.request.key, row, row.seq);
}
export function change(tx: Tx, row: Job, notify: boolean, phase: Generation["phase"], reason?: string) {
  const { scope, item, request } = row;
  const token = keyFor(scope, request.key);
  const event = tx.emit(GenerationChanged, { token, phase });
  row.seq = event.seq;
  item.phase = phase;
  if (phase === "publishing") delete item.receipt;
  item.updatedAt = event.at;
  if (reason) item.reason = reason;
  else delete item.reason;
  const open = (phase === "draft" && request.kind !== "report") || phase === "approval" ||
    phase === "blocked" || (phase === "publishing" && !!row.open);
  if (notify) attention(tx, scope, "gen:" + token.slice(-40), "Приложение · " + item.id,
    phase === "blocked" ? "Проверьте причину остановки в личном статусе приложения." : reason ?? "Проверка завершена.",
    !!row.open, open);
  row.open = open;
  if (row.draft && phase === "publishing" && row.effect === "publish") {
    save(tx, index, "release", item.id + ":" + row.draft.version, token, event.seq);
    save(tx, index, "release", item.id + ":" + row.draft.digest, token, event.seq);
  }
  persist(tx, row);
  return item;
}

export function enqueue(tx: Tx, scope: Scope, input: GenerationRequest, notify: boolean, basis?: Basis) {
  const request = GenerationRequest.parse(input);
  const token = keyFor(scope, request.key);
  const prior = read<Job>(tx, token);
  if (prior) {
    if (JSON.stringify(prior.request) !== JSON.stringify(request) || JSON.stringify(prior.basis) !== JSON.stringify(basis))
      throw new Error("Generation key already bound");
    return prior.item;
  }
  if (request.update) {
    if (!predecessor(tx, scope, request)?.item.current) throw new DeniedError("Inactive generated predecessor");
    if (list<Job>(tx, scope, "generation").some((j) => j.item.id === request.update!.id &&
        (["queued", "building", "draft", "publishing", "approval"].includes(j.item.phase) ||
        (j.item.phase === "blocked" && j.claimed))))
      throw new Error("An earlier revision has not been resolved");
  }
  const item: Generation = { ...request, id: request.update?.id ?? "generated-" + token.slice(-40),
    phase: "queued", updatedAt: 0 };
  return change(tx, { request, scope, item, basis, seq: 0 }, notify, "queued");
}
