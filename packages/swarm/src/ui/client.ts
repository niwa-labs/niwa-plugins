// NiwaClient adapter & security/budget guards for Swarm Studio trusted screens.
// Strictly rejects any direct `session.pool.*` action calls and enforces UTF-8 <= 65,536 byte envelopes.

import type { NiwaClient, ViewerSummary } from "@niwa-labs/niwa/ui";
import { MAX_ENVELOPE_BYTES, TARGET_ENVELOPE_BYTES, utf8Bytes } from "./text.ts";

export interface SessionRecordLike {
  readonly id?: string;
  readonly seq?: number;
  readonly type: string;
  readonly at?: number;
  readonly data: unknown;
}

export type SessionStreamEvent =
  | { readonly kind: "record"; readonly record: SessionRecordLike }
  | { readonly kind: "frame"; readonly channel: string; readonly data: unknown };

export interface ViewerPermissions {
  readonly id: string;
  readonly owner: boolean;
  readonly allowed: ReadonlySet<string>;
  can(action: string): boolean;
}

export class EnvelopeLimitError extends Error {
  readonly bytes: number;
  readonly limit: number;
  constructor(bytes: number, limit = MAX_ENVELOPE_BYTES) {
    super(`Размер запроса (${bytes} Б) превышает лимит Niwa (${limit} Б).`);
    this.name = "EnvelopeLimitError";
    this.bytes = bytes;
    this.limit = limit;
  }
}

/**
 * Measure the complete UTF-8 JSON envelope sent over Niwa RPC.
 * Throws EnvelopeLimitError if serialized bytes exceed 65,536 bytes.
 */
export function assertEnvelopeBudget(action: string, input: unknown): number {
  const serialized = JSON.stringify({ action, input });
  const bytes = utf8Bytes(serialized);
  if (bytes > MAX_ENVELOPE_BYTES) {
    throw new EnvelopeLimitError(bytes, MAX_ENVELOPE_BYTES);
  }
  return bytes;
}

export function isNearEnvelopeBudget(action: string, input: unknown): boolean {
  try {
    return utf8Bytes(JSON.stringify({ action, input })) > TARGET_ENVELOPE_BYTES;
  } catch {
    return true;
  }
}

/**
 * Invoke a Niwa action via `NiwaClient.call` with strict pool-isolation & envelope guards.
 */
export async function callSwarm<T = Record<string, unknown>>(
  client: NiwaClient,
  action: string,
  input: Record<string, unknown> = {},
): Promise<T> {
  // Enforce host contract: Swarm Studio NEVER queries subscription pool APIs directly.
  if (action.startsWith("session.pool.")) {
    throw new Error("Swarm Studio не обращается к данным пулов подписок.");
  }
  assertEnvelopeBudget(action, input);
  return client.call<T>(action, input);
}

function actionAllowed(allowed: ReadonlySet<string>, action: string): boolean {
  if (allowed.has("*") || allowed.has(action)) return true;
  const dot = action.indexOf(".");
  if (dot > 0 && allowed.has(`${action.slice(0, dot)}.*`)) return true;
  return false;
}

export function toViewerPermissions(summary: ViewerSummary): ViewerPermissions {
  const allowed = new Set<string>([...(summary.allowedActions ?? []), ...(summary.capabilities ?? [])]);
  const id = summary.principal?.id
    ? `${summary.principal.kind}:${summary.principal.id}`
    : "anonymous";
  return {
    id,
    owner: summary.isOwner,
    allowed,
    can(action: string) {
      return summary.isOwner || actionAllowed(allowed, action);
    },
  };
}

export async function getViewerPermissions(client: NiwaClient): Promise<ViewerPermissions> {
  try {
    const summary = await client.viewer();
    return toViewerPermissions(summary);
  } catch {
    return { id: "anonymous", owner: false, allowed: new Set(), can: () => false };
  }
}

export async function openSwarmRequests(client: NiwaClient): Promise<unknown[]> {
  if (!client.requests?.open) return [];
  const res = await client.requests.open({ limit: 50 });
  if (Array.isArray(res)) return res;
  return Array.isArray(res?.items) ? [...res.items] : [];
}

export async function answerSwarmRequest(
  client: NiwaClient,
  id: string,
  answer: unknown,
): Promise<unknown> {
  assertEnvelopeBudget("request.answer", { id, answer });
  return client.call("request.answer", { id, answer });
}

export async function readSessionHistory(
  client: NiwaClient,
  session: string,
  range?: { readonly from?: number; readonly limit?: number; readonly cursor?: string },
): Promise<unknown> {
  if (!client.sessions?.read) return { items: [] };
  return client.sessions.read(session, range);
}

/** Normalize raw `client.sessions.stream` events into structured frame/record events. */
export function normalizeSessionStreamEvent(raw: unknown): SessionStreamEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "frame" && typeof obj.channel === "string") {
    return { kind: "frame", channel: obj.channel, data: obj.data };
  }
  if (obj.kind === "record" && obj.record && typeof obj.record === "object") {
    return { kind: "record", record: obj.record as SessionRecordLike };
  }
  if (typeof obj.type === "string" && "data" in obj) {
    return { kind: "record", record: obj as unknown as SessionRecordLike };
  }
  if (typeof obj.channel === "string" && "data" in obj) {
    return { kind: "frame", channel: obj.channel, data: obj.data };
  }
  if (
    typeof obj.text === "string" ||
    typeof obj.delta === "string" ||
    obj.kind === "tool-call" ||
    obj.kind === "tool-result"
  ) {
    return { kind: "frame", channel: "assistant", data: obj };
  }
  return null;
}

export function streamSessionLive(
  client: NiwaClient,
  session: string,
  fn: (event: SessionStreamEvent) => void,
): () => void {
  if (!client.sessions?.stream) return () => {};
  return client.sessions.stream(session, (raw) => {
    const normalized = normalizeSessionStreamEvent(raw);
    if (normalized) fn(normalized);
  });
}

export function newIdempotencyKey(prefix = "ss"): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function formatError(err: unknown): string {
  if (err == null) return "Неизвестная ошибка";
  const obj = err as { details?: { message?: unknown }; message?: unknown };
  return String(obj.details?.message ?? obj.message ?? err);
}

export function errorCode(err: unknown): string {
  const obj = err as { details?: { code?: unknown }; code?: unknown };
  return String(obj?.details?.code ?? obj?.code ?? "");
}

export function isDeniedError(err: unknown): boolean {
  const obj = err as { status?: number };
  const code = errorCode(err).toLowerCase();
  return obj?.status === 401 || obj?.status === 403 || code === "forbidden" || code === "denied";
}

export function isConflictError(err: unknown): boolean {
  const obj = err as { status?: number };
  const code = errorCode(err).toUpperCase();
  return obj?.status === 409 || code === "CONFLICT" || code === "STALE_REVISION";
}

// ==================== VIEWER + MISSION KEYED STATE (via client.state ONLY) ====================

const memoryState = new Map<string, unknown>();
let stateWriteChain: Promise<unknown> = Promise.resolve();

export function stateKey(viewerId: string, scope: string, missionId?: string): string {
  const safeViewer = viewerId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40) || "anon";
  if (!missionId) return `v1:${safeViewer}:${scope}`;
  const safeMission = missionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  return `v1:${safeViewer}:m:${safeMission}:${scope}`;
}

export async function readAppState<T>(client: NiwaClient, key: string): Promise<T | undefined> {
  if (!client.state?.get) return memoryState.get(key) as T | undefined;
  try {
    const entry = await client.state.get<T>(key);
    if (entry === null || entry === undefined) return memoryState.get(key) as T | undefined;
    if (typeof entry === "object" && "value" in entry && "key" in entry) {
      return (entry as { readonly value: T }).value;
    }
    return entry as unknown as T;
  } catch {
    return memoryState.get(key) as T | undefined;
  }
}

export function writeAppState(client: NiwaClient, key: string, value: unknown): Promise<void> {
  memoryState.set(key, value);
  if (!client.state?.set) return Promise.resolve();
  try {
    assertEnvelopeBudget("kv.set", { key, value });
  } catch {
    return Promise.resolve();
  }
  const next = stateWriteChain.then(async () => {
    try {
      await client.state.set(key, value);
    } catch {
      /* State persistence is best-effort. */
    }
  });
  stateWriteChain = next.catch(() => {});
  return next;
}

export function evictMissionMemoryState(viewerId: string, missionId: string): void {
  const prefix = stateKey(viewerId, "", missionId).replace(/:$/, ":");
  for (const k of Array.from(memoryState.keys())) {
    if (k.startsWith(prefix)) memoryState.delete(k);
  }
}
