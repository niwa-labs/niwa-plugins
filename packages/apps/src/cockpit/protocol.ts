/**
 * Pure helpers and bridge postMessage protocol shared by the `@niwa-labs/apps` Cockpit module.
 *
 * Kept framework-agnostic so routing, path sanitization, theme detection, auto-open parsing,
 * and bidirectional `postMessage` handling with `@niwa-labs/web`'s `bridge.ts` can be tested
 * deterministically without a browser.
 */

import type { EntityRef, StoredRecord } from "@niwa-labs/cockpit-sdk";

import { AppId, AppVersion, type AppSummary } from "../records.ts";

/** Journal record types that update the apps gallery and home tile. */
export const APP_LIST_REFRESH_TYPES = ["app.published", "app.activated", "app.removed", "app.reported"] as const;

/** Journal record types that update an open app frame (version switcher, errors, status). */
export const APP_FRAME_REFRESH_TYPES = ["app.published", "app.activated", "app.reported", "app.removed"] as const;

/** Theme values understood by `/a/_/niwa.js` (`bridge.ts`) and `/a/_/niwa.css`. */
export type CockpitTheme = "light" | "dark";

/** Messages Cockpit (`FramePage`) posts down into the embedded app `<iframe>`. */
export type ParentToAppMessage =
  | { readonly type: "niwa:theme"; readonly theme: CockpitTheme }
  | { readonly type: "niwa:path"; readonly path: string };

/** Validated command parsed from a `postMessage` emitted by `bridge.ts` inside an app iframe. */
export type AppBridgeCommand =
  | { readonly kind: "ready"; readonly appId: string; readonly version: string }
  | { readonly kind: "path"; readonly appId?: string | undefined; readonly path: string }
  | {
      readonly kind: "open";
      readonly target: "app" | "session" | "run";
      readonly id: string;
      readonly path?: string | undefined;
      readonly href: string;
    }
  | { readonly kind: "openHref"; readonly href: string }
  | { readonly kind: "version"; readonly appId: string; readonly version: string };

export type GalleryFilter = "all" | "pinned";

/** Return an object record or undefined for unknown JSON payloads. */
export function recordObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Extract the app id string from a journal record's `data` object, if present. */
export function recordAppId(data: unknown): string | undefined {
  const obj = recordObject(data);
  if (typeof obj?.id === "string") return obj.id;
  if (typeof obj?.app === "string") return obj.app;
  return undefined;
}

/** Short 8-character content-addressed version label. */
export function shortVersion(version: string | undefined): string {
  if (!version) return "";
  return version.slice(0, 8);
}

/** Format byte sizes concisely for version history rows. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** Russian plural form helper: `pluralRu(2, "версия", "версии", "версий")`. */
export function pluralRu(count: number, one: string, few: string, many: string): string {
  const abs = Math.abs(Math.trunc(count));
  const mod100 = abs % 100;
  const mod10 = abs % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${abs} ${many}`;
  if (mod10 === 1) return `${abs} ${one}`;
  if (mod10 >= 2 && mod10 <= 4) return `${abs} ${few}`;
  return `${abs} ${many}`;
}

/**
 * Validate and normalize an internal app subpath (`"/settings"`, `"runs/1"` -> `"/runs/1"`).
 * Rejects control characters, backslashes, and `..` traversal segments.
 */
export function sanitizeAppPath(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (/[\0\r\n\\]/.test(trimmed)) return undefined;
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const pathOnly = normalized.split(/[?#]/, 1)[0] ?? normalized;
  if (pathOnly.split("/").some((segment) => segment === "..")) return undefined;
  return normalized;
}

/** Build the Cockpit URL for an app: `/apps/<id>` with optional `?path=...`. */
export function appCockpitHref(id: string, path?: string): string {
  const base = `/apps/${encodeURIComponent(id)}`;
  const clean = sanitizeAppPath(path);
  if (clean === undefined || clean === "/") return base;
  return `${base}?path=${encodeURIComponent(clean)}`;
}

/** Build the versioned iframe URL `/a/<id>/<version>/` preserving virtual `?path=...` query. */
export function appIframeSrc(id: string, version: string, path?: string): string {
  const base = `/a/${encodeURIComponent(id)}/${version}/`;
  const clean = sanitizeAppPath(path);
  if (clean === undefined || clean === "/") return base;
  return `${base}?path=${encodeURIComponent(clean)}`;
}

/** Build the standalone "Open in New Tab" URL (`/a/<id>/<version>/` or `/a/<id>/`). */
export function appStandaloneHref(id: string, version?: string, path?: string): string {
  const base = version ? `/a/${encodeURIComponent(id)}/${version}/` : `/a/${encodeURIComponent(id)}/`;
  const clean = sanitizeAppPath(path);
  if (clean === undefined || clean === "/") return base;
  return `${base}?path=${encodeURIComponent(clean)}`;
}

/** Whether an arbitrary href from an iframe is a safe internal Cockpit navigation path. */
function isSafeCockpitHref(href: string): boolean {
  if (!href.startsWith("/") || href.startsWith("//")) return false;
  if (/[\0\r\n\\]/.test(href)) return false;
  const first = href.split(/[/?#]/)[1]?.toLowerCase() ?? "";
  return first !== "api" && first !== "a" && first !== "assets" && first !== "modules" && first !== "login";
}

/**
 * Parse a `postMessage` payload sent by `@niwa-labs/web/src/bridge.ts` (`window.niwa.ui.*`).
 *
 * Supported bridge messages:
 * - `{ type: "niwa:ready", app: { id, version } }`
 * - `{ type: "niwa:path" | "niwa.path" | "niwa:navigate", appId?, path }`
 * - `{ type: "niwa:open", target: "app" | "session" | "run", id, path?, href? }`
 * - `{ type: "niwa:openApp", id, path? }` / `"niwa:openSession"` / `"niwa:openRun"`
 * - `{ type: "niwa:version", appId, version }`
 */
export function parseAppBridgeMessage(
  data: unknown,
  expectedAppId: string,
  resolveEntityHref?: (ref: EntityRef) => string | undefined,
): AppBridgeCommand | undefined {
  const payload = recordObject(data);
  if (payload === undefined || typeof payload.type !== "string") return undefined;

  switch (payload.type) {
    case "niwa:ready": {
      const appObj = recordObject(payload.app);
      const id = typeof appObj?.id === "string" ? appObj.id : expectedAppId;
      const version = typeof appObj?.version === "string" ? appObj.version : "";
      if (id !== expectedAppId) return undefined;
      return { kind: "ready", appId: id, version };
    }

    case "niwa:path":
    case "niwa.path":
    case "niwa:navigate": {
      if (typeof payload.appId === "string" && payload.appId !== expectedAppId) return undefined;
      const path = sanitizeAppPath(typeof payload.path === "string" ? payload.path : undefined);
      if (path === undefined) return undefined;
      return {
        kind: "path",
        ...(typeof payload.appId === "string" ? { appId: payload.appId } : {}),
        path,
      };
    }

    case "niwa:open": {
      const target = payload.target;
      const id = typeof payload.id === "string" ? payload.id.trim() : "";
      if (target === "app") {
        const parsedId = AppId.safeParse(id);
        if (!parsedId.success) return undefined;
        const cleanPath = sanitizeAppPath(typeof payload.path === "string" ? payload.path : undefined);
        return {
          kind: "open",
          target: "app",
          id: parsedId.data,
          ...(cleanPath === undefined ? {} : { path: cleanPath }),
          href: appCockpitHref(parsedId.data, cleanPath),
        };
      }
      if (target === "session" && id !== "") {
        const href = resolveEntityHref?.({ kind: "session", id }) ?? `/sessions/${encodeURIComponent(id)}`;
        return { kind: "open", target: "session", id, href };
      }
      if (target === "run" && id !== "") {
        const href = resolveEntityHref?.({ kind: "run", id }) ?? `/runs/${encodeURIComponent(id)}`;
        return { kind: "open", target: "run", id, href };
      }
      if (typeof payload.href === "string" && isSafeCockpitHref(payload.href)) {
        return { kind: "openHref", href: payload.href };
      }
      return undefined;
    }

    case "niwa:openApp": {
      const id = typeof payload.id === "string" ? payload.id.trim() : "";
      const parsedId = AppId.safeParse(id);
      if (!parsedId.success) return undefined;
      const cleanPath = sanitizeAppPath(typeof payload.path === "string" ? payload.path : undefined);
      return {
        kind: "open",
        target: "app",
        id: parsedId.data,
        ...(cleanPath === undefined ? {} : { path: cleanPath }),
        href: appCockpitHref(parsedId.data, cleanPath),
      };
    }

    case "niwa:openSession": {
      const id = typeof payload.id === "string" ? payload.id.trim() : "";
      if (id === "") return undefined;
      const href = resolveEntityHref?.({ kind: "session", id }) ?? `/sessions/${encodeURIComponent(id)}`;
      return { kind: "open", target: "session", id, href };
    }

    case "niwa:openRun": {
      const id = typeof payload.id === "string" ? payload.id.trim() : "";
      if (id === "") return undefined;
      const href = resolveEntityHref?.({ kind: "run", id }) ?? `/runs/${encodeURIComponent(id)}`;
      return { kind: "open", target: "run", id, href };
    }

    case "niwa:version": {
      const appId = typeof payload.appId === "string" ? payload.appId : "";
      const version = typeof payload.version === "string" ? payload.version : "";
      if (appId !== expectedAppId || !AppVersion.safeParse(version).success) return undefined;
      return { kind: "version", appId, version };
    }

    default:
      return undefined;
  }
}

/** Build the message sent to an embedded app iframe to synchronize Cockpit's theme. */
export function themeSyncMessage(theme: CockpitTheme): ParentToAppMessage {
  return { type: "niwa:theme", theme };
}

/** Build the message sent to an embedded app iframe to synchronize the URL `?path=...`. */
export function pathSyncMessage(path: string | undefined): ParentToAppMessage {
  return { type: "niwa:path", path: sanitizeAppPath(path) ?? "/" };
}

/** Detect Cockpit's active light/dark theme from `document.documentElement` or media query. */
export function detectCockpitTheme(
  docEl?: Pick<HTMLElement, "getAttribute" | "classList"> | null,
  win?: Pick<Window, "matchMedia"> | null,
): CockpitTheme {
  const el = docEl === undefined ? (typeof document !== "undefined" ? document.documentElement : null) : docEl;
  if (el) {
    const attr = el.getAttribute("data-theme");
    if (attr === "light" || attr === "dark") return attr;
    if (el.classList.contains("dark")) return "dark";
    if (el.classList.contains("light")) return "light";
  }
  const w = win === undefined ? (typeof window !== "undefined" ? window : null) : win;
  if (w?.matchMedia?.("(prefers-color-scheme: dark)").matches) return "dark";
  return "light";
}

/** Parse a live `app.opened` journal record into a safe Cockpit target path (`/apps/<id>[?path=...]`). */
export function parseAppOpenedTarget(record: StoredRecord): string | undefined {
  if (record.type !== "app.opened") return undefined;
  const obj = recordObject(record.data);
  if (obj === undefined || typeof obj.id !== "string") return undefined;
  const parsedId = AppId.safeParse(obj.id);
  if (!parsedId.success) return undefined;
  const rawPath = typeof obj.path === "string" ? obj.path : undefined;
  if (rawPath !== undefined) {
    const clean = sanitizeAppPath(rawPath);
    if (clean === undefined) return undefined;
    return appCockpitHref(parsedId.data, clean);
  }
  return appCockpitHref(parsedId.data);
}

/** Filter and search apps for the gallery page while keeping pinned apps prioritized. */
export function filterApps(
  apps: readonly AppSummary[],
  filter: GalleryFilter,
  query: string,
): AppSummary[] {
  const needle = query.trim().toLowerCase();
  return apps.filter((app) => {
    if (filter === "pinned" && !app.pinned) return false;
    if (needle === "") return true;
    return [app.title, app.id, app.description ?? "", app.author ?? ""].some((field) =>
      field.toLowerCase().includes(needle),
    );
  });
}

/** Choose apps to highlight on the Home quick-launch tile: pinned apps if any, else recent apps. */
export function selectHomeApps(
  apps: readonly AppSummary[],
  limit = 8,
): { readonly pinnedOnly: boolean; readonly items: AppSummary[] } {
  const pinned = apps.filter((app) => app.pinned);
  if (pinned.length > 0) {
    return { pinnedOnly: true, items: pinned.slice(0, limit) };
  }
  return { pinnedOnly: false, items: apps.slice(0, limit) };
}
