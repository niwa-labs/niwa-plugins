/**
 * builder.ts — publish-time isolated bundle compilation, local asset inlining,
 * strict static security validation (no inline event handlers, no network imports,
 * no executable author build plugins), and SHA-256 script hashing.
 *
 * Single plain HTML files pass with ZERO React and ZERO manifest; TSX/React bundles are
 * compiled ONCE at `app.publish` into `_built/document.html` so view time does ZERO compilation.
 */

import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { AppRefusal } from "./errors.ts";

/** Built document relative path stored alongside immutable original sources in `<home>/apps/<id>/<digest>/`. */
export const BUILT_DOCUMENT_REL_PATH = "_built/document.html";

/** Current Niwa Apps sandbox SDK contract version embedded in release manifests. */
export const APP_SDK_VERSION = "2";

/** Default publish-time build timeout (30 s). */
export const DEFAULT_BUILD_TIMEOUT_MS = 30_000;

/** Max single inlined asset (CSS/image) bytes for self-contained sandbox HTML. */
const MAX_INLINE_ASSET_BYTES = 5 * 1024 * 1024;

/** Trusted browser UI packages that TSX/React apps may import and bundle at publish time. */
const ALLOWED_BROWSER_PACKAGES = new Set([
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react/compiler-runtime",
  "@niwa-labs/niwa/ui-kit",
  "@niwa-labs/ui-kit",
]);

const SCRIPT_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs"]);
const HTML_EXTS = new Set([".html", ".htm"]);
const RESOLVE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".json",
  ".css",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.jsx",
];

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const NETWORK_SPECIFIER_RE = /^(?:https?:|data:|blob:|ftp:|ws:|wss:|file:)/i;
const IMPORT_NETWORK_SCAN_RE =
  /(?:import\s+(?:[^'"]*?\s+from\s+)?|export\s+[^'"]*?\s+from\s+|import\s*\(\s*)["']((?:https?:|data:|blob:|node:|bun:)[^"']+)["']/gi;

const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const LINK_STYLESHEET_RE = /<link\b([^>]*\brel\s*=\s*["']stylesheet["'][^>]*)>/gi;
const IMG_SRC_RE = /(<img\b[^>]*\bsrc\s*=\s*)(["'])([^"']+)\2/gi;
const INLINE_HANDLER_ATTR_RE = /\s+on[a-z]+\s*=/i;
const JS_URL_ATTR_RE = /\s+(?:href|src|action|formaction|xlink:href)\s*=\s*(?:"\s*javascript:|'\s*javascript:|javascript:)/i;
const FORBIDDEN_SANDBOX_TAG_RE = /<(?:base|iframe|object|embed)\b/i;

function cspSha256(content: string): string {
  return `'sha256-${createHash("sha256").update(content, "utf8").digest("base64")}'`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeInlineScript(js: string): string {
  return js.replace(/<\/script/gi, "<\\/script");
}

function escapeInlineStyle(css: string): string {
  return css.replace(/<\/style/gi, "<\\/style");
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

function extractAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const match = re.exec(attrs);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function resolveConfinedImport(bundleRootReal: string, baseDir: string, specifier: string): string {
  const unresolved = resolve(baseDir, specifier);
  if (!isWithinRoot(bundleRootReal, unresolved)) {
    throw new AppRefusal("invalid-source", `import "${specifier}" escapes the app bundle directory`);
  }
  for (const suffix of RESOLVE_SUFFIXES) {
    const target = `${unresolved}${suffix}`;
    if (!existsSync(target)) continue;
    const real = realpathSync(target);
    if (!isWithinRoot(bundleRootReal, real)) {
      throw new AppRefusal("symlink-escape", `import "${specifier}" resolves outside the app bundle directory`);
    }
    if (statSync(real).isFile()) return real;
  }
  throw new AppRefusal("build-failed", `could not resolve local import "${specifier}" inside app bundle`);
}

const BROWSER_PACKAGE_ALIASES: Readonly<Record<string, string>> = {
  "@niwa-labs/ui-kit": "@niwa-labs/niwa/ui-kit",
  "@niwa-labs/niwa/ui-kit": "@niwa-labs/ui-kit",
};

function resolveTrustedBrowserPackage(specifier: string): string {
  const resolverBase = dirname(fileURLToPath(import.meta.url));
  try {
    return Bun.resolveSync(specifier, resolverBase);
  } catch (error) {
    const alias = BROWSER_PACKAGE_ALIASES[specifier];
    if (alias !== undefined) {
      try {
        return Bun.resolveSync(alias, resolverBase);
      } catch {
        // Fall through to original refusal.
      }
    }
    throw new AppRefusal(
      "build-failed",
      `trusted browser package "${specifier}" could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function createIsolatedBundlerPlugin(bundleRootReal: string): Bun.BunPlugin {
  return {
    name: "niwa-app-isolated-publish-build",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.importer === "" || args.kind === "entry-point-build" || args.kind === "entry-point-run") {
          return undefined;
        }
        const spec = args.path;
        if (NETWORK_SPECIFIER_RE.test(spec)) {
          throw new AppRefusal("network-import", `network or remote import "${spec}" is forbidden in Niwa Apps`);
        }
        if (spec.startsWith("node:") || spec.startsWith("bun:")) {
          throw new AppRefusal("build-failed", `runtime built-in "${spec}" is not available in sandboxed browser apps`);
        }
        // Allow transitive imports inside trusted resolved packages (e.g. react-dom -> scheduler, ui-kit internals).
        if (args.importer && !isWithinRoot(bundleRootReal, args.importer)) {
          return undefined;
        }
        if (ALLOWED_BROWSER_PACKAGES.has(spec)) {
          return { path: resolveTrustedBrowserPackage(spec) };
        }
        if (spec.startsWith(".") || spec.startsWith("/")) {
          const baseDir = args.importer ? dirname(args.importer) : bundleRootReal;
          return { path: resolveConfinedImport(bundleRootReal, baseDir, spec) };
        }
        throw new AppRefusal(
          "build-failed",
          `unapproved external package import "${spec}" is not available in sandboxed apps (allowed: ${[...ALLOWED_BROWSER_PACKAGES].join(", ")})`,
        );
      });
    },
  };
}

/** Reject network imports or node:/bun: imports inside author browser JS/TS/HTML scripts before bundling. */
function assertNoForbiddenScriptImports(code: string, label: string): void {
  IMPORT_NETWORK_SCAN_RE.lastIndex = 0;
  const match = IMPORT_NETWORK_SCAN_RE.exec(code);
  if (match !== null) {
    const spec = match[1] ?? "";
    if (NETWORK_SPECIFIER_RE.test(spec)) {
      throw new AppRefusal("network-import", `network import "${spec}" in "${label}" is forbidden in sandboxed Niwa Apps`);
    }
    throw new AppRefusal("build-failed", `runtime built-in import "${spec}" in "${label}" is not available in browser apps`);
  }
}

/** Compile a local JS/TS/TSX entry inside `stageDir` into a single self-contained browser JS bundle. */
async function compileLocalBrowserScript(
  stageRootReal: string,
  entryAbsPath: string,
  timeoutMs: number,
): Promise<{ readonly code: string; readonly css: string }> {
  const buildPromise = Bun.build({
    throw: false,
    entrypoints: [entryAbsPath],
    target: "browser",
    format: "esm",
    plugins: [createIsolatedBundlerPlugin(stageRootReal)],
    minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    jsx: { runtime: "automatic", importSource: "react", development: false },
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    buildPromise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new AppRefusal("build-timeout", `app bundle build exceeded ${String(timeoutMs)} ms timeout`));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });

  if (!result.success) {
    const message = result.logs.map((log) => log.message).join("\n") || "failed to compile app bundle";
    if (/network or remote import/i.test(message)) {
      throw new AppRefusal("network-import", message);
    }
    if (/escapes the app bundle directory|resolves outside/i.test(message)) {
      throw new AppRefusal("symlink-escape", message);
    }
    throw new AppRefusal("build-failed", `app build failed: ${message}`);
  }

  let js = "";
  const cssParts: string[] = [];
  for (const output of result.outputs) {
    if (output.path.endsWith(".css")) {
      cssParts.push(await output.text());
    } else if (output.kind === "entry-point" || js === "") {
      js = await output.text();
    }
  }
  if (js === "") {
    throw new AppRefusal("build-failed", "app build produced no JavaScript output");
  }
  return { code: js, css: cssParts.join("\n") };
}

/** Validate assembled HTML strictly (zero inline `on*=` attributes, zero `javascript:`, zero external script src). */
export function validateAssembledAppHtml(html: string): { readonly scriptHashes: readonly string[] } {
  const scriptHashes: string[] = [];

  const withoutScriptsAndStyles = html
    .replace(SCRIPT_TAG_RE, (_full, rawAttrs: string, body: string) => {
      if (/\bsrc\s*=/i.test(rawAttrs)) {
        throw new AppRefusal(
          "network-import",
          "external <script src=...> is forbidden inside sandboxed apps; bundle local scripts inside the app directory",
        );
      }
      if (!/\btype\s*=\s*["']application\/(?:json|ld\+json)["']/i.test(rawAttrs)) {
        assertNoForbiddenScriptImports(body, "inline <script>");
        scriptHashes.push(cspSha256(body));
      }
      return "";
    })
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  const tags = withoutScriptsAndStyles.match(/<[a-z][^>]*>/gi) ?? [];
  for (const tag of tags) {
    if (INLINE_HANDLER_ATTR_RE.test(tag)) {
      throw new AppRefusal(
        "unsafe-inline-handler",
        "inline HTML event handler attributes (e.g. onclick=...) are forbidden under strict sandbox CSP; attach listeners in JavaScript instead",
      );
    }
    if (JS_URL_ATTR_RE.test(tag)) {
      throw new AppRefusal("unsafe-inline-handler", "javascript: URLs are forbidden inside sandboxed Niwa Apps");
    }
    if (FORBIDDEN_SANDBOX_TAG_RE.test(tag)) {
      throw new AppRefusal("unsafe-inline-handler", "nested <iframe>, <object>, <embed>, and <base> tags are forbidden inside sandboxed Niwa Apps");
    }
  }

  return { scriptHashes };
}

export interface BuiltReleaseOutput {
  readonly builtEntry: string;
  readonly documentHtml: string;
  readonly scriptHashes: readonly string[];
}

/**
 * Compile and validate an app bundle AT PUBLISH TIME into a self-contained sandbox HTML document
 * (`_built/document.html`) with exact SHA-256 script hashes.
 *
 * - Plain single-file HTML: validates strictly without invoking React/bundler!
 * - HTML referencing local `.ts`/`.tsx`/`.js`/`.css`/images: compiles & inlines all local assets at publish time!
 * - Direct `.ts`/`.tsx` entry: compiles entry + React mount wrapper into self-contained HTML at publish time!
 */
export async function buildReleaseDocument(args: {
  readonly stageDir: string;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly entry: string;
  readonly title: string;
  readonly buildTimeoutMs?: number;
}): Promise<BuiltReleaseOutput> {
  const { stageDir, files, entry, title } = args;
  const timeoutMs = args.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
  const stageRootReal = realpathSync(stageDir);

  // Pre-scan all non-workflow JS/TS files for forbidden network/runtime imports.
  for (const [relPath, bytes] of files) {
    if (relPath.startsWith("workflows/")) continue;
    const ext = extname(relPath).toLowerCase();
    if (SCRIPT_EXTS.has(ext)) {
      assertNoForbiddenScriptImports(bytes.toString("utf8"), relPath);
    }
  }

  const entryExt = extname(entry).toLowerCase();

  // Case 1: Entry is a `.ts` / `.tsx` / `.js` / `.jsx` module -> compile self-contained React/mount HTML shell.
  if (SCRIPT_EXTS.has(entryExt)) {
    const wrapperSource = `
import * as mod from "./${entry.replaceAll("\\", "/")}";
const rootEl = document.getElementById("root");
if (typeof mod.default === "function") {
  const [{ createElement }, { createRoot }] = await Promise.all([
    import("react"),
    import("react-dom/client"),
  ]);
  createRoot(rootEl).render(createElement(mod.default));
} else if (typeof mod.mount === "function") {
  mod.mount(rootEl);
}
`;
    const wrapperPath = join(stageRootReal, ".__niwa_entry_wrapper.tsx");
    await Bun.write(wrapperPath, wrapperSource);
    const compiled = await compileLocalBrowserScript(stageRootReal, wrapperPath, timeoutMs);
    const styleBlock = compiled.css.trim() === "" ? "" : `<style>${escapeInlineStyle(compiled.css)}</style>`;
    const scriptBody = escapeInlineScript(compiled.code);
    const documentHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
${styleBlock}
</head>
<body>
<div id="root"></div>
<script type="module">${scriptBody}</script>
</body>
</html>
`;
    const { scriptHashes } = validateAssembledAppHtml(documentHtml);
    return { builtEntry: BUILT_DOCUMENT_REL_PATH, documentHtml, scriptHashes };
  }

  // Case 2: Entry is HTML -> inline local stylesheets, compile & inline local scripts, inline local images.
  if (!HTML_EXTS.has(entryExt)) {
    throw new AppRefusal("invalid-entry", `unsupported app entry extension "${entryExt}"; expected .html, .ts, or .tsx`);
  }

  const rawHtml = files.get(entry)?.toString("utf8");
  if (rawHtml === undefined) {
    throw new AppRefusal("missing-entry", `entry file "${entry}" does not exist in bundle`);
  }

  const entryDir = dirname(join(stageRootReal, entry));
  let assembled = rawHtml;

  // 2a. Process <link rel="stylesheet" href="...">: drop legacy `/a/_/niwa.css`, inline local CSS, reject remote CSS.
  assembled = assembled.replace(LINK_STYLESHEET_RE, (fullTag, rawAttrs: string) => {
    const href = extractAttr(rawAttrs, "href")?.trim();
    if (!href) return fullTag;
    if (href === "/a/_/niwa.css") return "";
    if (NETWORK_SPECIFIER_RE.test(href) || href.startsWith("//")) {
      throw new AppRefusal("network-import", `external stylesheet "${href}" is forbidden in sandboxed Niwa Apps`);
    }
    const cleanRel = href.split(/[?#]/, 1)[0] ?? href;
    const absPath = resolveConfinedImport(stageRootReal, entryDir, cleanRel.startsWith("/") ? `.${cleanRel}` : cleanRel);
    const relKey = relative(stageRootReal, absPath).split(sep).join("/");
    const cssBytes = files.get(relKey);
    if (cssBytes === undefined) {
      throw new AppRefusal("build-failed", `referenced local stylesheet "${href}" not found in bundle`);
    }
    if (cssBytes.byteLength > MAX_INLINE_ASSET_BYTES) {
      throw new AppRefusal("bundle-too-large", `stylesheet "${href}" exceeds inline asset limit`);
    }
    return `<style>${escapeInlineStyle(cssBytes.toString("utf8"))}</style>`;
  });

  // 2b. Process local <img src="./..."> assets as data: URIs (leaving data:/blob: untouched).
  assembled = assembled.replace(IMG_SRC_RE, (fullMatch, prefix: string, quote: string, src: string) => {
    const trimmed = src.trim();
    if (trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return fullMatch;
    if (NETWORK_SPECIFIER_RE.test(trimmed) || trimmed.startsWith("//")) {
      return fullMatch; // Blocked at runtime by default img-src data: blob: CSP.
    }
    const cleanRel = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
    try {
      const absPath = resolveConfinedImport(stageRootReal, entryDir, cleanRel.startsWith("/") ? `.${cleanRel}` : cleanRel);
      const relKey = relative(stageRootReal, absPath).split(sep).join("/");
      const imgBytes = files.get(relKey);
      if (imgBytes === undefined || imgBytes.byteLength > MAX_INLINE_ASSET_BYTES) return fullMatch;
      const mime = MIME_BY_EXT[extname(relKey).toLowerCase()] ?? "application/octet-stream";
      return `${prefix}${quote}data:${mime};base64,${imgBytes.toString("base64")}${quote}`;
    } catch {
      return fullMatch;
    }
  });

  // 2c. Process <script ...>: compile & inline local <script src="./..."> (and drop legacy `/a/_/niwa.js`).
  const scriptMatches: Array<{ readonly full: string; readonly attrs: string; readonly body: string }> = [];
  assembled.replace(SCRIPT_TAG_RE, (full, attrs: string, body: string) => {
    scriptMatches.push({ full, attrs, body });
    return full;
  });

  const extraCssBlocks: string[] = [];
  for (const tag of scriptMatches) {
    const src = extractAttr(tag.attrs, "src")?.trim();
    if (src === undefined) {
      // Inline script in HTML: check if it imports local files (`./...`) or React; if so, compile it!
      const isModule = /\btype\s*=\s*["']module["']/i.test(tag.attrs);
      const hasLocalOrPkgImport =
        isModule && /(?:^|[;\s])import\s+(?:[\s\S]*?from\s+)?["'][^"']+["']/.test(tag.body);
      if (hasLocalOrPkgImport) {
        assertNoForbiddenScriptImports(tag.body, `${entry} <script type="module">`);
        const tempInline = join(entryDir, `.__niwa_inline_${createHash("sha256").update(tag.body).digest("hex").slice(0, 12)}.tsx`);
        await Bun.write(tempInline, tag.body);
        const compiled = await compileLocalBrowserScript(stageRootReal, tempInline, timeoutMs);
        if (compiled.css.trim() !== "") extraCssBlocks.push(compiled.css);
        const replacement = `<script type="module">${escapeInlineScript(compiled.code)}</script>`;
        assembled = assembled.replace(tag.full, () => replacement);
      }
      continue;
    }
    if (src === "/a/_/niwa.js") {
      assembled = assembled.replace(tag.full, () => "");
      continue;
    }
    if (NETWORK_SPECIFIER_RE.test(src) || src.startsWith("//")) {
      throw new AppRefusal("network-import", `external script "${src}" is forbidden in sandboxed Niwa Apps`);
    }
    const cleanRel = src.split(/[?#]/, 1)[0] ?? src;
    const absPath = resolveConfinedImport(stageRootReal, entryDir, cleanRel.startsWith("/") ? `.${cleanRel}` : cleanRel);
    const compiled = await compileLocalBrowserScript(stageRootReal, absPath, timeoutMs);
    if (compiled.css.trim() !== "") extraCssBlocks.push(compiled.css);
    const replacement = `<script type="module">${escapeInlineScript(compiled.code)}</script>`;
    assembled = assembled.replace(tag.full, () => replacement);
  }

  if (extraCssBlocks.length > 0) {
    const cssHtml = `<style>${escapeInlineStyle(extraCssBlocks.join("\n"))}</style>`;
    assembled = /<\/head>/i.test(assembled) ? assembled.replace(/<\/head>/i, () => `${cssHtml}</head>`) : `${cssHtml}${assembled}`;
  }

  const { scriptHashes } = validateAssembledAppHtml(assembled);
  return { builtEntry: BUILT_DOCUMENT_REL_PATH, documentHtml: assembled, scriptHashes };
}
