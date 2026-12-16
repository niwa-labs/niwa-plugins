/**
 * The REST API of a GitLab server, as the module speaks to it.
 *
 * `fetch` is given, so a test speaks to a fake server and nothing here reaches the network by
 * itself. A read keeps the ETag of every URL it read, page by page, and asks again with
 * `If-None-Match`: a `304` answers what was read before. The server's own counts of the limit are
 * what the client goes by: when `RateLimit-Remaining` reaches zero it does not ask again before
 * `RateLimit-Reset`, and a `429` is refused for its `Retry-After`. The token goes in a header and
 * nowhere else: no error says it.
 */

import { CatchableError } from "@niwa-labs/niwa/core";

/** What the client fetches with: the global `fetch`, or a fake server. */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<Response>;

/** Why a call to the server did not do what it was asked. */
export type ForgeErrorCode =
  | "unknown-server"
  | "unknown-secret"
  | "unsafe-secret"
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "conflict"
  | "refused"
  | "rate-limited"
  | "server"
  | "not-watched"
  | "merged"
  | "wrong-ref";

/**
 * A refusal of the forge module or of the server: the code says which, the message says why. It is
 * the caller's to catch: a pull request that is gone or a limit that is spent is an answer.
 */
export class ForgeError extends CatchableError {
  override name = "ForgeError";
  override readonly code: ForgeErrorCode;
  /** The HTTP status of the server's answer, when the server answered. */
  readonly status: number | undefined;
  /** For `rate-limited`: how long to wait before asking again. */
  readonly retryAfterMs: number | undefined;

  constructor(code: ForgeErrorCode, message: string, opts: { status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.code = code;
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export interface GitLabOptions {
  /** The base URL of the server, such as `https://gitlab.example.com`. */
  readonly url: string;
  /** The token, read when a request is made: the owner may replace it while the host runs. */
  readonly token: () => string;
  readonly fetch: FetchLike;
  /** The clock, in milliseconds since the epoch. */
  readonly now: () => number;
}

/** A query string, from values that are set. */
export type Query = Record<string, string | number | boolean | undefined>;

/** What was read from a URL, and the tag that names it. */
interface Cached {
  readonly etag: string;
  readonly body: unknown;
  readonly next: string | undefined;
}

/** One upstream page returned by a GitLab list endpoint. */
export interface GitLabPage<T> {
  readonly items: readonly T[];
  readonly page: string;
  readonly nextPage?: string;
}

/** A client of one GitLab server. */
export class GitLab {
  readonly #options: GitLabOptions;
  readonly #cache = new Map<string, Cached>();
  /** The moment before which the server is not asked again; 0 when nothing holds it back. */
  #blockedUntil = 0;

  constructor(options: GitLabOptions) {
    this.#options = options;
  }

  /** How long until the server may be asked again, in milliseconds; 0 when it may be now. */
  waitMs(): number {
    return Math.max(0, this.#blockedUntil - this.#options.now());
  }

  /** Read one resource. */
  async get<T>(path: string, query: Query = {}): Promise<T> {
    return (await this.#read(this.#url(path, { ...query }))).body as T;
  }

  /** Read one upstream page of a list endpoint. */
  async readPage<T>(path: string, query: Query = {}, opts: { page?: string; perPage?: number } = {}): Promise<GitLabPage<T>> {
    const page = opts.page ?? "1";
    const answer: Cached = await this.#read(this.#url(path, { per_page: opts.perPage ?? 100, ...query, page }));
    const items = answer.body as T[];
    const nextPage = answer.next !== undefined && answer.next !== page ? answer.next : undefined;
    return { items, page, ...(nextPage === undefined ? {} : { nextPage }) };
  }

  /**
   * Stream pages of a list endpoint lazily starting from `startPage`, without silent truncation.
   * When `maxPages` is set and reached while upstream still has more pages, returns `{ truncated: true, nextPage }`.
   */
  async *iteratePages<T>(
    path: string,
    query: Query = {},
    opts: { startPage?: string; perPage?: number; maxPages?: number } = {},
  ): AsyncGenerator<GitLabPage<T>, { nextPage?: string; truncated: boolean }> {
    let page: string | undefined = opts.startPage ?? "1";
    for (let read = 0; page !== undefined; read += 1) {
      if (opts.maxPages !== undefined && read >= opts.maxPages) {
        return { nextPage: page, truncated: true };
      }
      const batch: GitLabPage<T> = await this.readPage<T>(path, query, { page, perPage: opts.perPage });
      yield batch;
      page = batch.nextPage;
    }
    return { truncated: false };
  }

  /**
   * Read every page of a list. With `enough`, the reading stops after the first page of which it
   * says the rest is not needed.
   */
  async list<T>(path: string, query: Query = {}, enough?: (page: readonly T[]) => boolean): Promise<T[]> {
    return (await this.pages<T>(path, query, enough === undefined ? {} : { enough })).items;
  }

  /**
   * Read pages of a list, optionally capped at `maxPages`. When `maxPages` cuts reading while the
   * server still has another page and `enough` had not asked to stop, `truncated` is true and
   * `nextPage` names the next upstream page to resume from.
   */
  async pages<T>(
    path: string,
    query: Query = {},
    opts: { enough?: (page: readonly T[]) => boolean; maxPages?: number; startPage?: string; perPage?: number } = {},
  ): Promise<{ items: T[]; truncated: boolean; nextPage?: string }> {
    const items: T[] = [];
    const iter = this.iteratePages<T>(path, query, {
      startPage: opts.startPage,
      perPage: opts.perPage,
      maxPages: opts.maxPages,
    });
    for (;;) {
      const step = await iter.next();
      if (step.done) {
        return { items, truncated: step.value.truncated, ...(step.value.nextPage === undefined ? {} : { nextPage: step.value.nextPage }) };
      }
      items.push(...step.value.items);
      if (opts.enough?.(step.value.items) === true) {
        await iter.return({ truncated: false });
        return { items, truncated: false };
      }
    }
  }

  /**
   * Read up to `keep` bytes of a resource (such as a job log) ending at `beforeBytes` (default: end
   * of log), streaming with bounded memory and reporting exact raw byte bounds and total size.
   * Decoded from the first whole UTF-8 character within the selected byte window.
   */
  async tail(
    path: string,
    keep: number,
    beforeBytes?: number,
  ): Promise<{ text: string; startByte: number; endByte: number; size: number }> {
    const response = await this.#fetch("GET", this.#url(path, {}), {});
    const limitEnd = beforeBytes === undefined ? Number.POSITIVE_INFINITY : Math.max(0, beforeBytes);
    const chunks: Uint8Array[] = [];
    let held = 0;
    let size = 0;
    let endByte = 0;
    const reader = response.body?.getReader();
    for (let chunk = await reader?.read(); chunk !== undefined && !chunk.done; chunk = await reader?.read()) {
      const offset = size;
      size += chunk.value.length;
      if (offset < limitEnd) {
        const take = offset + chunk.value.length <= limitEnd ? chunk.value : chunk.value.subarray(0, limitEnd - offset);
        if (take.length > 0) {
          chunks.push(take);
          held += take.length;
          endByte = offset + take.length;
          // The oldest chunk goes once the ones after it hold the requested window.
          while (chunks.length > 1 && held - (chunks[0]?.length ?? 0) >= keep) held -= chunks.shift()?.length ?? 0;
        }
      }
    }
    const bytes = new Uint8Array(held);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    const baseOffset = endByte - held;
    const rawLocalStart = Math.max(0, held - keep);
    let localStart = rawLocalStart;
    // A cut inside a UTF-8 character leaves its continuation bytes: start after them (unless that would empty the window).
    if (baseOffset + localStart > 0) {
      while (localStart < held && ((bytes[localStart] ?? 0) & 0xc0) === 0x80) localStart += 1;
      if (localStart === held && held > 0) localStart = rawLocalStart;
    }
    const startByte = baseOffset + localStart;
    return { text: new TextDecoder().decode(bytes.subarray(localStart)), startByte, endByte, size };
  }

  /**
   * Change something: `POST`, `PUT` or `DELETE`, with a JSON body. `secrets` are values the body
   * carries that no error may repeat: a server may echo what it was given.
   */
  async send<T>(method: "POST" | "PUT" | "DELETE", path: string, body?: unknown, secrets: readonly string[] = []): Promise<T> {
    const response = await this.#fetch(method, this.#url(path, {}), body === undefined ? {} : { "Content-Type": "application/json" }, body, secrets);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text.length === 0 ? undefined : JSON.parse(text)) as T;
  }

  #url(path: string, query: Query): string {
    const url = new URL(`${this.#options.url.replace(/\/+$/, "")}/api/v4${path}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
    return url.toString();
  }

  async #read(url: string): Promise<Cached> {
    const cached = this.#cache.get(url);
    const response = await this.#fetch("GET", url, cached === undefined ? {} : { "If-None-Match": cached.etag });
    if (response.status === 304 && cached !== undefined) return cached;
    const body: unknown = await response.json();
    const next = response.headers.get("X-Next-Page") ?? "";
    const answer: Cached = { etag: response.headers.get("ETag") ?? "", body, next: next.length > 0 ? next : undefined };
    if (answer.etag.length > 0) this.#cache.set(url, answer);
    else this.#cache.delete(url);
    return answer;
  }

  async #fetch(method: string, url: string, headers: Record<string, string>, body?: unknown, secrets: readonly string[] = []): Promise<Response> {
    const wait = this.waitMs();
    if (wait > 0) {
      throw new ForgeError("rate-limited", `the server's request limit is spent; it may be asked again in ${String(Math.ceil(wait / 1000))}s`, {
        retryAfterMs: wait,
      });
    }
    const token = this.#options.token();
    const init = {
      method,
      headers: { Accept: "application/json", ...headers, "PRIVATE-TOKEN": token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    let response: Response;
    try {
      response = await this.#options.fetch(url, init);
    } catch (error) {
      throw new ForgeError("server", `${method} ${pathOf(url)} did not reach the server: ${error instanceof Error ? error.name : "error"}`);
    }
    this.#note(response);
    if (response.ok || response.status === 304) return response;
    throw await errorOf(method, url, response, this.waitMs(), [token, ...secrets]);
  }

  /** Take the server's counts of its limit. */
  #note(response: Response): void {
    const now = this.#options.now();
    if (response.status === 429) {
      this.#blockedUntil = Math.max(this.#blockedUntil, now + retryAfterMs(response.headers.get("Retry-After"), now));
      return;
    }
    const remaining = Number(response.headers.get("RateLimit-Remaining") ?? Number.NaN);
    const reset = Number(response.headers.get("RateLimit-Reset") ?? Number.NaN);
    if (remaining === 0 && Number.isFinite(reset)) this.#blockedUntil = Math.max(this.#blockedUntil, reset * 1000);
  }
}

/** `Retry-After` in milliseconds: seconds or an HTTP date; a minute when the server does not say. */
function retryAfterMs(header: string | null, now: number): number {
  if (header === null) return 60_000;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - now) : 60_000;
}

/** The path of a URL, for a message: never its query, never a header. */
function pathOf(url: string): string {
  return new URL(url).pathname;
}

/** The error a failed answer stands for, with what the server said. */
async function errorOf(method: string, url: string, response: Response, waitMs: number, secrets: readonly string[]): Promise<ForgeError> {
  const said = await messageOf(response, secrets);
  const what = `${method} ${pathOf(url)}: ${String(response.status)}${said === undefined ? "" : ` ${said}`}`;
  const status = response.status;
  if (status === 429) return new ForgeError("rate-limited", what, { status, retryAfterMs: waitMs });
  if (status === 401) return new ForgeError("unauthorized", what, { status });
  if (status === 403) return new ForgeError("forbidden", what, { status });
  if (status === 404) return new ForgeError("not-found", what, { status });
  if (status === 409) return new ForgeError("conflict", what, { status });
  if (status >= 400 && status < 500) return new ForgeError("refused", what, { status });
  return new ForgeError("server", what, { status });
}

/**
 * The `message` or `error` of an answer, as text, bounded. The secrets are taken out of the whole
 * text first: cut before, one that straddles the bound would leave its first characters in.
 */
async function messageOf(response: Response, secrets: readonly string[]): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { message?: unknown; error?: unknown };
    const said = body.message ?? body.error;
    if (said === undefined) return undefined;
    let text = typeof said === "string" ? said : JSON.stringify(said);
    for (const value of secrets) if (value.length > 0) text = text.split(value).join("[secret]");
    return text.slice(0, 500);
  } catch {
    return undefined;
  }
}
