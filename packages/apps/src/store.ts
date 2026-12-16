/**
 * Content-addressed bundle store for `@niwa-labs/niwa-apps` under `<home>/apps/`.
 *
 * Layout:
 *   <home>/apps/<id>/<version>/...                immutable original sources (preserved for next iteration + workflows/*.ts)
 *   <home>/apps/<id>/<version>/_built/document.html  compiled self-contained sandbox HTML built at publish time
 *   <home>/apps/<id>/<version>.json               manifest written atomically LAST (temp + fsync + rename)
 *   <home>/apps/<id>/files/...                    persistent user files served via `/api/apps/<id>/files`
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { AppConfigSchema, AppId, AppManifestSchema, AppVersion } from "./records.ts";
import type { AppConfig, AppDataSchema, AppManifest, AppPermissions, AppStoredFile } from "./records.ts";
import { AppRefusal } from "./errors.ts";

/** Subdirectory under host home holding all app bundles, manifests, and persistent files. */
export const APPS_DIR = "apps";

/** Default maximum unpacked bundle size (25 MiB). */
export const DEFAULT_MAX_BUNDLE_BYTES = 25 * 1024 * 1024;

/** Maximum files allowed inside one app bundle. */
export const MAX_BUNDLE_FILES = 500;

/** Directory/file names skipped when copying a directory bundle. */
const EXCLUDED_NAMES = new Set(["node_modules", ".git", ".DS_Store"]);

/** Author build plugin/config files that are never executed and rejected if attempting build hooks. */
const FORBIDDEN_BUILD_CONFIGS = new Set([
  "bunfig.toml",
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "webpack.config.js",
  "webpack.config.ts",
  "rollup.config.js",
  "rollup.config.mjs",
  "esbuild.config.js",
  "esbuild.config.mjs",
]);

/** Default entry candidates inspected in order when `entry` is omitted. */
const ENTRY_CANDIDATES = ["index.html", "index.tsx", "app.tsx", "index.ts", "app.ts"] as const;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".zip": "application/zip",
};

export function contentTypeOf(filePath: string): string {
  return CONTENT_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function appsRootDir(home: string): string {
  return join(home, APPS_DIR);
}

export function appDir(home: string, id: AppId): string {
  return join(home, APPS_DIR, AppId.parse(id));
}

export function appVersionDir(home: string, id: AppId, version: AppVersion): string {
  return join(appDir(home, id), AppVersion.parse(version));
}

export function appManifestPath(home: string, id: AppId, version: AppVersion): string {
  return join(appDir(home, id), `${AppVersion.parse(version)}.json`);
}

export function appFilesDir(home: string, id: AppId): string {
  return join(appDir(home, id), "files");
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

function isSafeStoredFilename(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false;
  if (name === "." || name === ".." || name.startsWith(".")) return false;
  if (/[/\\\x00-\x1f\x7f]/.test(name)) return false;
  return basename(name) === name;
}

function writeFileDurable(filePath: string, data: Buffer | string): void {
  const fd = openSync(filePath, "w", 0o644);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Normalize a relative bundle path and reject traversal, absolute paths, reserved `_built`, or control chars. */
export function normalizeBundlePath(raw: string): string {
  if (raw.includes("\0") || raw.includes("\\")) {
    throw new AppRefusal("invalid-entry", `invalid bundle path "${raw}"`);
  }
  const stripped = raw.replace(/^\.\//, "").replace(/^\/+/, "");
  if (stripped.length === 0) {
    throw new AppRefusal("invalid-entry", "bundle path must not be empty");
  }
  const segments = stripped.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg === "_built")) {
    throw new AppRefusal("invalid-entry", `bundle path "${raw}" must be a clean relative path`);
  }
  return segments.join("/");
}

function decodeHtmlEntities(text: string): string {
  return text
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replace(/&#(\d+);/g, (_, num: string) => {
      const code = Number(num);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

/** Infer an app display title from an HTML document's `<title>` element. */
export function extractHtmlTitle(html: string): string | undefined {
  const match = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i.exec(html);
  if (match === null) return undefined;
  const cleaned = decodeHtmlEntities(match[1] ?? "").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.length > 120 ? cleaned.slice(0, 120).trim() : cleaned;
}

/** Validate `external` origin strings as `http:` or `https:` URLs and deduplicate them. */
export function validateExternalOrigins(external: readonly string[] | undefined): string[] | undefined {
  if (external === undefined) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of external) {
    let parsed: URL;
    try {
      parsed = new URL(item);
    } catch {
      throw new AppRefusal("invalid-external", `invalid external origin "${item}": expected an http(s) URL`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new AppRefusal("invalid-external", `invalid external origin "${item}": only http and https protocols are allowed`);
    }
    const origin = parsed.origin;
    if (!seen.has(origin)) {
      seen.add(origin);
      out.push(origin);
    }
  }
  return out;
}

export type BundleSource =
  | { readonly kind: "html"; readonly html: string }
  | { readonly kind: "file"; readonly file: string }
  | { readonly kind: "dir"; readonly dir: string };

export interface CollectedBundle {
  readonly files: ReadonlyMap<string, Buffer>;
  readonly defaultEntry?: string;
}

export interface CollectBundleOptions {
  readonly maxBundleBytes?: number;
  readonly maxFiles?: number;
}

/**
 * Collect all regular files of a bundle from inline HTML, a single file, or a directory tree.
 *
 * Security controls (Astra §2.7 item 1):
 * - Rejects ALL symlinks (even internal symlinks) in bundles.
 * - Rejects path escapes, NUL bytes, reserved `_built/` collisions, and author build plugin configs.
 * - Rejects duplicate paths after Unicode NFC + case-insensitive normalization.
 * - Enforces unpacked byte size limit and max file count.
 */
export function collectBundle(source: BundleSource, opts: CollectBundleOptions = {}): CollectedBundle {
  const maxBytes = opts.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  const maxFiles = opts.maxFiles ?? MAX_BUNDLE_FILES;

  if (source.kind === "html") {
    const buf = Buffer.from(source.html, "utf8");
    if (buf.byteLength > maxBytes) {
      throw new AppRefusal("bundle-too-large", `HTML bundle exceeds ${String(maxBytes)} byte limit`);
    }
    return {
      files: new Map<string, Buffer>([["index.html", buf]]),
      defaultEntry: "index.html",
    };
  }

  if (source.kind === "file") {
    const absPath = resolve(source.file);
    if (!existsSync(absPath)) {
      throw new AppRefusal("missing-source", `source file "${source.file}" does not exist`);
    }
    const linkInfo = lstatSync(absPath);
    if (linkInfo.isSymbolicLink()) {
      throw new AppRefusal("symlink-escape", `source file "${source.file}" must not be a symbolic link`);
    }
    if (!linkInfo.isFile()) {
      throw new AppRefusal("invalid-source", `source path "${source.file}" is not a regular file`);
    }
    if (linkInfo.size > maxBytes) {
      throw new AppRefusal("bundle-too-large", `source file "${source.file}" exceeds ${String(maxBytes)} byte limit`);
    }
    const ext = extname(absPath).toLowerCase();
    const rawName = basename(absPath);
    const targetName = ext === ".html" || ext === ".htm" ? "index.html" : normalizeBundlePath(rawName);
    return {
      files: new Map<string, Buffer>([[targetName, readFileSync(absPath)]]),
      defaultEntry: targetName,
    };
  }

  const absDir = resolve(source.dir);
  if (!existsSync(absDir)) {
    throw new AppRefusal("missing-source", `source directory "${source.dir}" does not exist`);
  }
  const rootLink = lstatSync(absDir);
  if (!rootLink.isDirectory()) {
    throw new AppRefusal("invalid-source", `source path "${source.dir}" is not a directory`);
  }
  const rootReal = realpathSync(absDir);

  const files = new Map<string, Buffer>();
  const normalizedKeys = new Map<string, string>();
  let totalBytes = 0;

  const walk = (currentDir: string, relPrefix: string): void => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => compareStrings(a.name, b.name));
    for (const entry of entries) {
      if (EXCLUDED_NAMES.has(entry.name)) continue;
      if (entry.name.includes("\0") || entry.name.includes("\\")) {
        throw new AppRefusal("invalid-source", `invalid file name inside "${source.dir}"`);
      }
      const fullPath = join(currentDir, entry.name);
      const relPath = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
      if (relPath === "_built" || relPath.startsWith("_built/")) {
        throw new AppRefusal("invalid-source", `reserved path "${relPath}" is not allowed inside author bundle`);
      }
      if (FORBIDDEN_BUILD_CONFIGS.has(entry.name.toLowerCase())) {
        throw new AppRefusal("invalid-source", `author build config/plugin file "${relPath}" is not permitted in app bundles`);
      }

      const linkInfo = lstatSync(fullPath);
      if (linkInfo.isSymbolicLink()) {
        throw new AppRefusal("symlink-escape", `symbolic link "${relPath}" is forbidden inside app bundles`);
      }

      if (linkInfo.isDirectory()) {
        walk(fullPath, relPath);
        continue;
      }

      if (!linkInfo.isFile()) continue;

      const normKey = relPath.normalize("NFC").toLowerCase();
      const collision = normalizedKeys.get(normKey);
      if (collision !== undefined) {
        throw new AppRefusal(
          "duplicate-normalized-path",
          `bundle contains duplicate paths after normalization: "${collision}" and "${relPath}"`,
        );
      }
      normalizedKeys.set(normKey, relPath);

      if (files.size >= maxFiles) {
        throw new AppRefusal("bundle-too-large", `bundle exceeds maximum ${String(maxFiles)} files`);
      }

      const bytes = readFileSync(fullPath);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) {
        throw new AppRefusal("bundle-too-large", `bundle exceeds maximum ${String(maxBytes)} unpacked bytes`);
      }
      files.set(relPath, bytes);
    }
  };

  walk(rootReal, "");

  if (files.size === 0) {
    throw new AppRefusal("empty-bundle", `source directory "${source.dir}" contains no publishable files`);
  }

  return { files };
}

/** Parse optional `app.json` from the collected bundle root. */
export function parseAppConfig(files: ReadonlyMap<string, Buffer>): AppConfig | undefined {
  const rawBytes = files.get("app.json");
  if (rawBytes === undefined) return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBytes.toString("utf8"));
  } catch (error) {
    throw new AppRefusal(
      "invalid-app-json",
      `app.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const checked = AppConfigSchema.safeParse(parsedJson);
  if (!checked.success) {
    const details = checked.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
    throw new AppRefusal("invalid-app-json", `invalid app.json: ${details}`);
  }
  return checked.data;
}

/** Resolve effective `entry`, `title`, `description`, `icon`, `external`, `permissions`, `dataSchema`, and `pinned`. */
export function resolveBundleMetadata(args: {
  readonly id: AppId;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly defaultEntry?: string;
  readonly config?: AppConfig;
  readonly input: {
    readonly title?: string;
    readonly description?: string;
    readonly icon?: string;
    readonly entry?: string;
    readonly external?: readonly string[];
    readonly permissions?: AppPermissions;
    readonly dataSchema?: AppDataSchema;
    readonly pinned?: boolean;
  };
  readonly existingPinned?: boolean;
}): {
  readonly entry: string;
  readonly title: string;
  readonly description?: string;
  readonly icon?: string;
  readonly external?: string[];
  readonly permissions?: AppPermissions;
  readonly dataSchema?: AppDataSchema;
  readonly pinned: boolean;
} {
  const { id, files, defaultEntry, config, input, existingPinned } = args;

  let entry: string | undefined;
  if (input.entry !== undefined) {
    entry = normalizeBundlePath(input.entry);
  } else if (config?.entry !== undefined) {
    entry = normalizeBundlePath(config.entry);
  } else if (defaultEntry !== undefined && files.has(defaultEntry)) {
    entry = defaultEntry;
  } else {
    for (const candidate of ENTRY_CANDIDATES) {
      if (files.has(candidate)) {
        entry = candidate;
        break;
      }
    }
  }

  if (entry === undefined) {
    throw new AppRefusal(
      "missing-entry",
      `bundle has no default entry file (${ENTRY_CANDIDATES.join(", ")}); specify "entry" explicitly or include index.html`,
    );
  }
  if (!files.has(entry)) {
    throw new AppRefusal("missing-entry", `entry file "${entry}" does not exist in the app bundle`);
  }

  let inferredTitle: string | undefined;
  const entryExt = extname(entry).toLowerCase();
  if (entryExt === ".html" || entryExt === ".htm") {
    const entryBytes = files.get(entry);
    if (entryBytes !== undefined) {
      inferredTitle = extractHtmlTitle(entryBytes.toString("utf8"));
    }
  }

  const title = input.title ?? config?.title ?? inferredTitle ?? String(id);
  const description = input.description ?? config?.description;
  const icon = input.icon ?? config?.icon;
  const external = validateExternalOrigins(input.external ?? config?.external ?? input.permissions?.external ?? config?.permissions?.external);
  const mergedPermissions = mergePermissions(config?.permissions, input.permissions, external);
  const dataSchema = input.dataSchema ?? config?.dataSchema;
  const pinned = input.pinned ?? config?.pinned ?? existingPinned ?? false;

  return {
    entry,
    title,
    ...(description === undefined ? {} : { description }),
    ...(icon === undefined ? {} : { icon }),
    ...(external === undefined ? {} : { external }),
    ...(mergedPermissions === undefined ? {} : { permissions: mergedPermissions }),
    ...(dataSchema === undefined ? {} : { dataSchema }),
    pinned,
  };
}

function mergePermissions(
  fromConfig: AppPermissions | undefined,
  fromInput: AppPermissions | undefined,
  external: readonly string[] | undefined,
): AppPermissions | undefined {
  if (fromConfig === undefined && fromInput === undefined && (external === undefined || external.length === 0)) {
    return undefined;
  }
  const plugins = [...new Set([...(fromConfig?.plugins ?? []), ...(fromInput?.plugins ?? [])])];
  const actions = [...new Set([...(fromConfig?.actions ?? []), ...(fromInput?.actions ?? [])])];
  const files = fromInput?.files ?? fromConfig?.files;
  const sessions = fromInput?.sessions ?? fromConfig?.sessions;
  const workflows = fromInput?.workflows ?? fromConfig?.workflows;
  const requests = fromInput?.requests ?? fromConfig?.requests;
  const ext = external !== undefined && external.length > 0 ? [...external] : undefined;
  return {
    ...(plugins.length === 0 ? {} : { plugins }),
    ...(actions.length === 0 ? {} : { actions }),
    ...(files === undefined ? {} : { files }),
    ...(sessions === undefined ? {} : { sessions }),
    ...(workflows === undefined ? {} : { workflows }),
    ...(requests === undefined ? {} : { requests }),
    ...(ext === undefined ? {} : { external: ext }),
  };
}

/**
 * Compute deterministic content-addressed release digest (sha256 over sorted relative paths + bytes).
 */
export function hashBundleFiles(files: ReadonlyMap<string, Buffer>): {
  readonly version: AppVersion;
  readonly fileHashes: Record<string, string>;
  readonly fileCount: number;
  readonly totalBytes: number;
} {
  const sortedPaths = [...files.keys()].sort(compareStrings);
  const bundleHash = createHash("sha256");
  const fileHashes: Record<string, string> = {};
  let totalBytes = 0;

  for (const relPath of sortedPaths) {
    const bytes = files.get(relPath)!;
    fileHashes[relPath] = sha256Hex(bytes);
    totalBytes += bytes.byteLength;
    bundleHash.update(relPath, "utf8");
    bundleHash.update("\0", "utf8");
    bundleHash.update(String(bytes.byteLength), "utf8");
    bundleHash.update("\0", "utf8");
    bundleHash.update(bytes);
    bundleHash.update("\n", "utf8");
  }

  return {
    version: AppVersion.parse(bundleHash.digest("hex")),
    fileHashes,
    fileCount: sortedPaths.length,
    totalBytes,
  };
}

/** Write all bundle source files into an isolated staging directory under `<home>/apps/<id>/`. */
export function stageBundleFiles(
  home: string,
  id: AppId,
  files: ReadonlyMap<string, Buffer>,
): { readonly stageDir: string; cleanup(): void } {
  const baseDir = appDir(home, id);
  mkdirSync(baseDir, { recursive: true });
  const stageDir = join(baseDir, `.stage-${String(process.pid)}-${randomBytes(6).toString("hex")}`);
  mkdirSync(stageDir, { recursive: true });

  const cleanup = (): void => {
    rmSync(stageDir, { recursive: true, force: true });
  };

  try {
    for (const [relPath, bytes] of files) {
      const target = join(stageDir, relPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileDurable(target, bytes);
    }
  } catch (error) {
    cleanup();
    throw error;
  }

  return { stageDir, cleanup };
}

/** Write the publish-time compiled document (`_built/document.html`) into the staging dir and remove temp helper files. */
export function writeStagedBuiltDocument(stageDir: string, relPath: string, html: string): void {
  // Clean up any temporary compiler wrapper files left in stageDir root.
  for (const name of readdirSync(stageDir)) {
    if (name.startsWith(".__niwa_")) {
      rmSync(join(stageDir, name), { force: true });
    }
  }
  const target = join(stageDir, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileDurable(target, html);
}

/** Commit a staged bundle durably into `<home>/apps/<id>/<version>/`. */
export function commitStagedBundle(home: string, id: AppId, version: AppVersion, stageDir: string): string {
  const versionDir = appVersionDir(home, id, version);
  if (existsSync(versionDir)) {
    // Ensure `_built/document.html` exists if upgrading an older stored directory.
    const stagedBuilt = join(stageDir, "_built", "document.html");
    const targetBuilt = join(versionDir, "_built", "document.html");
    if (existsSync(stagedBuilt) && !existsSync(targetBuilt)) {
      mkdirSync(dirname(targetBuilt), { recursive: true });
      writeFileDurable(targetBuilt, readFileSync(stagedBuilt));
    }
    rmSync(stageDir, { recursive: true, force: true });
    return versionDir;
  }
  try {
    renameSync(stageDir, versionDir);
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    if (!existsSync(versionDir)) throw error;
  }
  return versionDir;
}

/** Atomically and durably write `<home>/apps/<id>/<version>.json` manifest (write + fsync + rename). */
export function writeVersionManifest(home: string, id: AppId, version: AppVersion, manifest: AppManifest): void {
  const validated = AppManifestSchema.parse(manifest);
  const target = appManifestPath(home, id, version);
  mkdirSync(dirname(target), { recursive: true });
  const aside = `${target}.tmp-${String(process.pid)}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileDurable(aside, `${JSON.stringify(validated, null, 2)}\n`);
    renameSync(aside, target);
  } catch (error) {
    rmSync(aside, { force: true });
    throw error;
  }
}

/** Read and validate `<home>/apps/<id>/<version>.json` manifest if present. */
export function readVersionManifest(home: string, id: AppId, version: AppVersion): AppManifest | undefined {
  const target = appManifestPath(home, id, version);
  if (!existsSync(target)) return undefined;
  try {
    const raw: unknown = JSON.parse(readFileSync(target, "utf8"));
    const parsed = AppManifestSchema.safeParse(raw);
    if (!parsed.success) return undefined;
    if (parsed.data.id !== id || parsed.data.version !== version) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}

/** Verify that a stored version's manifest, bundle directory, entry file, and prebuilt document all exist on disk. */
export function verifyStoredVersion(home: string, id: AppId, version: AppVersion): AppManifest | undefined {
  const manifest = readVersionManifest(home, id, version);
  if (manifest === undefined) return undefined;
  const dir = appVersionDir(home, id, version);
  if (!existsSync(dir)) return undefined;
  try {
    const rootReal = realpathSync(dir);
    const entryReal = realpathSync(join(rootReal, manifest.entry));
    if (!isWithinRoot(rootReal, entryReal) || !statSync(entryReal).isFile()) return undefined;
    if (manifest.builtEntry !== undefined) {
      const builtReal = realpathSync(join(rootReal, manifest.builtEntry));
      if (!isWithinRoot(rootReal, builtReal) || !statSync(builtReal).isFile()) return undefined;
    }
  } catch {
    return undefined;
  }
  return manifest;
}

/** List persistent user files stored under `<home>/apps/<id>/files/`. */
export function listStoredAppFiles(home: string, id: AppId): AppStoredFile[] {
  const dir = appFilesDir(home, id);
  if (!existsSync(dir)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(dir);
  } catch {
    return [];
  }
  let names: string[];
  try {
    names = readdirSync(rootReal);
  } catch {
    return [];
  }

  const out: AppStoredFile[] = [];
  for (const name of names.sort(compareStrings)) {
    if (!isSafeStoredFilename(name)) continue;
    const entryPath = join(rootReal, name);
    try {
      const linkInfo = lstatSync(entryPath);
      if (!linkInfo.isFile()) continue;
      const realEntry = realpathSync(entryPath);
      if (!isWithinRoot(rootReal, realEntry)) continue;
      out.push({
        name,
        size: linkInfo.size,
        contentType: contentTypeOf(name),
        updatedAt: Math.trunc(linkInfo.mtimeMs),
        url: `/api/apps/${encodeURIComponent(String(id))}/files/${encodeURIComponent(name)}`,
      });
    } catch {
      // Skip files removed concurrently.
    }
  }
  return out;
}

/** Delete all on-disk files for an app (`<home>/apps/<id>`), including bundles, manifests, and persistent files. */
export function purgeAppStorage(home: string, id: AppId): boolean {
  const dir = appDir(home, id);
  const existed = existsSync(dir);
  if (existed) {
    rmSync(dir, { recursive: true, force: true });
  }
  return existed;
}
