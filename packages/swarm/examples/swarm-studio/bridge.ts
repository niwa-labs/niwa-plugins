import {
  MAX_ENVELOPE_BYTES,
  TARGET_ENVELOPE_BYTES,
  utf8Bytes,
} from "./text.ts";

export interface BridgeRecord {
  readonly id: string;
  readonly seq: number;
  readonly stream: string;
  readonly type: string;
  readonly schema: number;
  readonly root: string;
  readonly cause: string | null;
  readonly at: number;
  readonly actor: { readonly kind: string; readonly [k: string]: unknown };
  readonly data: unknown;
}

export interface BridgeRecordQuery {
  readonly types?: readonly string[];
  readonly filter?: Readonly<Record<string, unknown>>;
  readonly stream?: string;
  readonly from?: number;
  readonly where?: (record: BridgeRecord) => boolean;
}

export interface BridgeViewer {
  readonly id: string;
  readonly owner: boolean;
  readonly actions: ReadonlySet<string>;
  can(action: string | { readonly name: string }): boolean;
}

export interface BridgeFileInfo {
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  readonly updatedAt: number;
  readonly url: string;
}

export type BridgeSessionStreamEvent =
  | { readonly kind: "record"; readonly record: BridgeRecord }
  | { readonly kind: "frame"; readonly channel: string; readonly data: unknown };

export interface NiwaBridgeLike {
  readonly app?: {
    readonly id: string;
    readonly version: string;
    readonly title: string;
    readonly author?: string;
  };
  call<T = unknown>(action: string, input?: unknown): Promise<T>;
  readonly records?: {
    read(query?: BridgeRecordQuery): Promise<BridgeRecord[]>;
    on(
      query: BridgeRecordQuery | ((record: BridgeRecord) => void),
      fn?: (record: BridgeRecord) => void,
    ): () => void;
  };
  readonly state?: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown, opts?: { readonly expectedVersion?: number }): Promise<{ version: number }>;
    delete(key: string, opts?: { readonly expectedVersion?: number }): Promise<void>;
    list(prefix?: string): Promise<Array<{ key: string; value: unknown; version: number }>>;
    on(fn: (change: { key: string; value?: unknown; deleted?: boolean }) => void): () => void;
  };
  readonly files?: {
    list(): Promise<BridgeFileInfo[]>;
    upload(fileOrBlob: Blob | ArrayBuffer | Uint8Array | string, name?: string): Promise<BridgeFileInfo>;
    url(name: string): string;
    delete(name: string): Promise<{ deleted: boolean }>;
  };
  readonly sessions?: {
    read(session: string, opts?: Record<string, unknown>): Promise<unknown>;
    stream(session: string, fn: (event: BridgeSessionStreamEvent) => void): () => void;
  };
  readonly requests?: {
    open(opts?: Record<string, unknown>): Promise<unknown[]>;
    answer(id: string, answer: unknown): Promise<unknown>;
  };
  viewer?(): Promise<BridgeViewer>;
  readonly ui?: {
    readonly theme: "light" | "dark";
    onTheme(fn: (theme: "light" | "dark") => void): () => void;
    navigate(path: string): void;
    openApp(id: string, path?: string): void;
    openSession(id: string): void;
    openRun(id: string): void;
  };
}

declare global {
  interface Window {
    niwa?: NiwaBridgeLike;
  }
}

export type PreviewMode = "active" | "empty" | null;

function readPreviewMode(): PreviewMode {
  if (typeof location === "undefined") return null;
  const raw = new URLSearchParams(location.search).get("preview");
  return raw === "active" || raw === "empty" ? raw : null;
}

export const previewMode: PreviewMode = readPreviewMode();

export function getHost(): NiwaBridgeLike | undefined {
  if (previewMode) return undefined;
  return typeof window !== "undefined" ? window.niwa : undefined;
}

type MockHandler = (action: string, input: Record<string, unknown>) => unknown | Promise<unknown>;
let previewHandler: MockHandler | undefined;
let previewRequestsHandler:
  | { open: (opts?: Record<string, unknown>) => Promise<unknown[]>; answer: (id: string, answer: unknown) => Promise<unknown> }
  | undefined;
let previewSessionHandler:
  | {
      read: (session: string, opts?: Record<string, unknown>) => Promise<unknown>;
      stream: (session: string, fn: (event: BridgeSessionStreamEvent) => void) => () => void;
    }
  | undefined;

export function registerPreviewFixtures(opts: {
  call: MockHandler;
  requests?: typeof previewRequestsHandler;
  sessions?: typeof previewSessionHandler;
}): void {
  if (previewMode) {
    previewHandler = opts.call;
    previewRequestsHandler = opts.requests;
    previewSessionHandler = opts.sessions;
  }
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
 * Measure the complete UTF-8 JSON envelope sent over POST /api/call.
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

export async function call<T = Record<string, unknown>>(
  action: string,
  input: Record<string, unknown> = {},
): Promise<T> {
  // Enforce host contract: Studio NEVER queries subscription pool APIs directly.
  if (action.startsWith("session.pool.")) {
    throw new Error("Swarm Studio не обращается к данным пулов подписок.");
  }
  assertEnvelopeBudget(action, input);
  if (previewMode) {
    if (!previewHandler) throw new Error("Не заданы фикстуры предпросмотра.");
    return (await previewHandler(action, input)) as T;
  }
  const bridge = getHost();
  if (!bridge) throw new Error("Нет подключения к Niwa. Откройте приложение в Cockpit.");
  return bridge.call<T>(action, input);
}

export async function getViewer(): Promise<BridgeViewer> {
  if (previewMode) {
    const actions = new Set<string>(["session.pool.summary", "request.answer", "swarm.launch"]);
    return {
      id: "preview-owner",
      owner: true,
      actions,
      can(action) {
        const name = typeof action === "string" ? action : action.name;
        return actions.has(name);
      },
    };
  }
  const bridge = getHost();
  if (!bridge?.viewer) {
    return { id: "anonymous", owner: false, actions: new Set(), can: () => false };
  }
  return bridge.viewer();
}

export async function openRequests(opts?: Record<string, unknown>): Promise<unknown[]> {
  if (previewMode) {
    return previewRequestsHandler ? previewRequestsHandler.open(opts) : [];
  }
  const bridge = getHost();
  if (!bridge?.requests) return [];
  return bridge.requests.open(opts);
}

export async function answerRequest(id: string, answer: unknown): Promise<unknown> {
  assertEnvelopeBudget("request.answer", { id, answer });
  if (previewMode) {
    if (!previewRequestsHandler) return { accepted: true };
    return previewRequestsHandler.answer(id, answer);
  }
  const bridge = getHost();
  if (!bridge?.requests) throw new Error("Недоступен канал решений Niwa.");
  return bridge.requests.answer(id, answer);
}

export async function readSessionHistory(session: string, opts?: Record<string, unknown>): Promise<unknown> {
  if (previewMode) {
    return previewSessionHandler ? previewSessionHandler.read(session, opts) : { records: [] };
  }
  const bridge = getHost();
  if (!bridge?.sessions) return { records: [] };
  return bridge.sessions.read(session, opts);
}

export function streamSessionLive(
  session: string,
  fn: (event: BridgeSessionStreamEvent) => void,
): () => void {
  if (previewMode) {
    return previewSessionHandler ? previewSessionHandler.stream(session, fn) : () => {};
  }
  const bridge = getHost();
  if (!bridge?.sessions?.stream) return () => {};
  return bridge.sessions.stream(session, fn);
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
  return obj?.status === 401 || obj?.status === 403 || errorCode(err) === "FORBIDDEN";
}

export function isConflictError(err: unknown): boolean {
  const obj = err as { status?: number };
  const code = errorCode(err).toUpperCase();
  return obj?.status === 409 || code === "CONFLICT" || code === "STALE_REVISION";
}

// ==================== VIEWER + MISSION KEYED STATE (via niwa.state ONLY) ====================

const memoryState = new Map<string, unknown>();
let stateWriteChain: Promise<unknown> = Promise.resolve();

export function stateKey(viewerId: string, scope: string, missionId?: string): string {
  const safeViewer = viewerId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40) || "anon";
  if (!missionId) return `v1:${safeViewer}:${scope}`;
  const safeMission = missionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  return `v1:${safeViewer}:m:${safeMission}:${scope}`;
}

export async function readAppState<T>(key: string): Promise<T | undefined> {
  const bridge = getHost();
  if (!bridge?.state) return memoryState.get(key) as T | undefined;
  try {
    return await bridge.state.get<T>(key);
  } catch {
    return memoryState.get(key) as T | undefined;
  }
}

export function writeAppState(key: string, value: unknown): Promise<void> {
  memoryState.set(key, value);
  const bridge = getHost();
  if (!bridge?.state) return Promise.resolve();
  try {
    assertEnvelopeBudget("kv.set", { key, value });
  } catch {
    return Promise.resolve();
  }
  const next = stateWriteChain.then(async () => {
    try {
      await bridge.state!.set(key, value);
    } catch {
      /* App state persistence is best-effort. */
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

// ==================== HASH ROUTER ====================

export type StudioTab = "overview" | "workers" | "board" | "reel" | "decisions" | "history";

export interface StudioRoute {
  readonly raw: string;
  readonly missionId: string | null;
  readonly tab: StudioTab;
  readonly subId: string | null;
  readonly seq: number | null;
}

export function missionOpenBoardPath(missionId: string): string {
  return `/apps/swarm-studio#/m/${encodeURIComponent(missionId)}/overview`;
}

export function missionHash(
  missionId: string,
  tab: StudioTab = "overview",
  subId?: string | null,
  seq?: number | null,
): string {
  const encodedMission = encodeURIComponent(missionId);
  const encodedSub = subId ? `/${encodeURIComponent(subId)}` : "";
  const query = seq && seq > 0 ? `?seq=${seq}` : "";
  if (tab === "overview" && subId) {
    return `/m/${encodedMission}/thread/${encodeURIComponent(subId)}${query}`;
  }
  return `/m/${encodedMission}/${tab}${encodedSub}${query}`;
}

export function parseStudioRoute(rawPath: string): StudioRoute {
  const cleaned = rawPath.startsWith("#") ? rawPath.slice(1) : rawPath;
  const [pathname = "/", search = ""] = cleaned.split("?");
  const params = new URLSearchParams(search);
  const seqRaw = Number(params.get("seq") ?? "");
  const seq = Number.isSafeInteger(seqRaw) && seqRaw > 0 ? seqRaw : null;

  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] !== "m" || !parts[1]) {
    return { raw: pathname || "/", missionId: null, tab: "overview", subId: null, seq };
  }
  let missionId: string;
  try {
    missionId = decodeURIComponent(parts[1]);
  } catch {
    return { raw: "/", missionId: null, tab: "overview", subId: null, seq: null };
  }
  const section = parts[2] ?? "overview";
  let subId: string | null = null;
  if (parts[3]) {
    try {
      subId = decodeURIComponent(parts[3]);
    } catch {
      subId = parts[3];
    }
  }
  switch (section) {
    case "overview":
      return { raw: cleaned, missionId, tab: "overview", subId: null, seq };
    case "thread":
      return { raw: cleaned, missionId, tab: "overview", subId, seq };
    case "workers":
      return { raw: cleaned, missionId, tab: "workers", subId, seq };
    case "board":
      return { raw: cleaned, missionId, tab: "board", subId: subId ?? "main", seq };
    case "reel":
      return { raw: cleaned, missionId, tab: "reel", subId, seq };
    case "decisions":
      return { raw: cleaned, missionId, tab: "decisions", subId, seq };
    case "history":
      return { raw: cleaned, missionId, tab: "history", subId, seq };
    default:
      return { raw: cleaned, missionId, tab: "overview", subId: null, seq };
  }
}

export function currentHashPath(): string {
  if (typeof location === "undefined") return "/";
  if (location.hash.length > 1) return location.hash.slice(1);
  const fromQuery = new URLSearchParams(location.search).get("path");
  if (fromQuery) return fromQuery;
  return "/";
}

export function navigateStudio(path: string): void {
  const normalized = path.startsWith("/") ? path : "/" + path;
  if (typeof location !== "undefined" && typeof history !== "undefined") {
    if (location.hash !== "#" + normalized) {
      history.pushState(null, "", "#" + normalized);
    }
  }
  const bridge = getHost();
  bridge?.ui?.navigate(normalized);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("swarm-studio:path", { detail: normalized }));
  }
}
