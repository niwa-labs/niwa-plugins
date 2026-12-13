import { useCallback, useEffect, useRef, useState } from "react";
import {
  currentHashPath,
  formatError,
  getHost,
  isDeniedError,
  parseStudioRoute,
  type BridgeRecord,
  type StudioRoute,
} from "./bridge.ts";
import { snapshotFingerprint } from "./state-utils.ts";

export { snapshotFingerprint };

export function useStudioRoute(): StudioRoute {
  const [raw, setRaw] = useState<string>(currentHashPath);

  useEffect(() => {
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      const next =
        typeof detail === "string"
          ? detail
          : typeof detail?.path === "string"
            ? detail.path
            : currentHashPath();
      setRaw(next || "/");
    };
    const names = ["swarm-studio:path", "hashchange", "popstate", "niwa:path"];
    for (const name of names) window.addEventListener(name, onChange);
    return () => {
      for (const name of names) window.removeEventListener(name, onChange);
    };
  }, []);

  return parseStudioRoute(raw);
}

const MAX_GAP_PAGE_LIMIT = 128;
const MAX_GAP_PAGES = 4;
const COALESCE_MS = 160;

export function isUserEditing(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector(
      '[data-protect="true"],textarea:focus,input:focus,[aria-busy="true"]',
    ),
  );
}

export interface UseSnapshotOptions<T> {
  /** Cache / isolation key (e.g. `${viewerId}:${missionId}`). Changing this discards in-flight responses. */
  readonly scopeKey: string;
  /** Async loader returning the authoritative snapshot. */
  readonly load: () => Promise<T>;
  /** Record type patterns for SSE invalidation (never include host pool records). */
  readonly events: readonly string[];
  /** Optional record filter (e.g. `{ mission }`) so unrelated missions do not trigger reloads. */
  readonly filter?: Readonly<Record<string, unknown>>;
  /** Extract monotonic journal watermark from loaded snapshot for bounded gap recovery. */
  readonly getWatermark?: (data: T) => number | undefined;
  /** Skip loading when false (e.g. no mission selected). */
  readonly enabled?: boolean;
  /** Called if access is revoked (401/403) so caller can evict cached mission state. */
  readonly onRevoked?: () => void;
}

export interface SnapshotState<T> {
  readonly data: T | undefined;
  readonly loading: boolean;
  readonly error: string;
  readonly stale: boolean;
  readonly syncedAt: number;
  readonly dirtySections: ReadonlySet<string>;
  readonly reload: () => void;
}

export function useSnapshot<T>(opts: UseSnapshotOptions<T>): SnapshotState<T> {
  const { scopeKey, load, events, filter, getWatermark, enabled = true, onRevoked } = opts;

  const loadRef = useRef(load);
  loadRef.current = load;
  const watermarkGetterRef = useRef(getWatermark);
  watermarkGetterRef.current = getWatermark;
  const onRevokedRef = useRef(onRevoked);
  onRevokedRef.current = onRevoked;

  const [data, setData] = useState<T | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<string>("");
  const [stale, setStale] = useState<boolean>(false);
  const [syncedAt, setSyncedAt] = useState<number>(0);
  const [dirtySections, setDirtySections] = useState<ReadonlySet<string>>(() => new Set());

  const reloadRef = useRef<(force?: boolean) => void>(() => {});
  const viewGenRef = useRef<number>(0);

  const eventsKey = events.join("\0");
  const filterKey = filter ? JSON.stringify(filter) : "";

  useEffect(() => {
    const viewGen = ++viewGenRef.current;
    // Reset mission-bound view state immediately on scopeKey switch to prevent cross-mission bleed.
    setData(undefined);
    setError("");
    setStale(false);
    setDirtySections(new Set());

    if (!enabled) {
      setLoading(false);
      return;
    }

    setLoading(true);

    let alive = true;
    let requestSeq = 0;
    let coalesceTimer = 0;
    let loaded = false;
    let lastFingerprint: string | null = null;
    let watermark = 0;
    const seenRecordIds = new Set<string>();
    const pendingDirty = new Set<string>();
    const bufferedDuringInit: BridgeRecord[] = [];
    let initializing = true;

    const isCurrent = () => alive && viewGenRef.current === viewGen;

    const rememberRecord = (rec: BridgeRecord): boolean => {
      if (!rec?.id || seenRecordIds.has(rec.id)) return false;
      seenRecordIds.add(rec.id);
      if (seenRecordIds.size > 512) {
        const first = seenRecordIds.values().next().value;
        if (first) seenRecordIds.delete(first);
      }
      if (typeof rec.seq === "number" && rec.seq > watermark) {
        watermark = rec.seq;
      }
      const sections = (rec.data as { sections?: unknown } | null)?.sections;
      if (Array.isArray(sections)) {
        for (const s of sections) {
          if (typeof s === "string") pendingDirty.add(s);
        }
      }
      return true;
    };

    const runLoad = async (force = false) => {
      const seq = ++requestSeq;
      try {
        const next = await loadRef.current();
        if (!isCurrent() || seq !== requestSeq) return;

        const nextSig = snapshotFingerprint(next, scopeKey);
        const wm = watermarkGetterRef.current?.(next);
        if (typeof wm === "number" && wm > watermark) watermark = wm;

        // Quiet board guard: identical canonical fingerprint never triggers a stale banner.
        if (!force && loaded && isUserEditing()) {
          if (nextSig !== null && nextSig === lastFingerprint) {
            setSyncedAt(Date.now());
            setStale(false);
            setError("");
          } else {
            setStale(true);
          }
          return;
        }

        setData(next);
        loaded = true;
        lastFingerprint = nextSig;
        setSyncedAt(Date.now());
        setLoading(false);
        setStale(false);
        setError("");
        if (pendingDirty.size > 0) {
          setDirtySections(new Set(pendingDirty));
          pendingDirty.clear();
        }
      } catch (e) {
        if (!isCurrent() || seq !== requestSeq) return;
        setLoading(false);
        if (isDeniedError(e)) {
          setData(undefined);
          loaded = false;
          lastFingerprint = null;
          setError(formatError(e));
          setStale(false);
          onRevokedRef.current?.();
          return;
        }
        // Only mark stale on actual transport/resync failure (never on quiet boards).
        setError(formatError(e));
        if (loaded) setStale(true);
      }
    };

    const scheduleCoalescedRefresh = () => {
      if (!isCurrent() || coalesceTimer) return;
      coalesceTimer = window.setTimeout(() => {
        coalesceTimer = 0;
        void runLoad(false);
      }, COALESCE_MS);
    };

    // Bounded watermark recovery after reconnect / visibility resume (<=128 records per page).
    const recoverGapFromWatermark = async () => {
      const bridge = getHost();
      if (!bridge?.records?.read || !isCurrent()) {
        scheduleCoalescedRefresh();
        return;
      }
      try {
        let cursorFrom = watermark;
        let sawNew = false;
        for (let page = 0; page < MAX_GAP_PAGES; page += 1) {
          if (!isCurrent()) return;
          const batch = await bridge.records.read({
            types: [...events],
            ...(filter ? { filter } : {}),
            ...(cursorFrom > 0 ? { from: cursorFrom + 1 } : {}),
          });
          if (!Array.isArray(batch) || batch.length === 0) break;
          const bounded = batch.slice(0, MAX_GAP_PAGE_LIMIT);
          let highest = cursorFrom;
          for (const rec of bounded) {
            if (rememberRecord(rec)) sawNew = true;
            if (typeof rec.seq === "number" && rec.seq > highest) highest = rec.seq;
          }
          if (highest <= cursorFrom) break;
          cursorFrom = highest;
          if (batch.length < MAX_GAP_PAGE_LIMIT) break;
        }
        if (sawNew) {
          scheduleCoalescedRefresh();
        }
      } catch {
        // Resync failed: mark stale so the user sees an explicit refresh prompt.
        if (isCurrent() && loaded) setStale(true);
      }
    };

    reloadRef.current = (force = true) => {
      void runLoad(force);
    };

    // Subscribe BEFORE initial snapshot load (buffer incoming records during init).
    let unsubscribe: (() => void) | undefined;
    const bridge = getHost();
    if (bridge?.records?.on && events.length > 0) {
      try {
        unsubscribe = bridge.records.on(
          {
            types: [...events],
            ...(filter ? { filter } : {}),
          },
          (record) => {
            if (!isCurrent()) return;
            if (initializing) {
              bufferedDuringInit.push(record);
              return;
            }
            if (rememberRecord(record)) {
              scheduleCoalescedRefresh();
            }
          },
        );
      } catch {
        /* Fallback to explicit refresh / focus sync if SSE is unavailable. */
      }
    }

    void runLoad(true).then(() => {
      if (!isCurrent()) return;
      initializing = false;
      let needsFollowUp = false;
      for (const rec of bufferedDuringInit.splice(0)) {
        if (typeof rec.seq === "number" && rec.seq > watermark && rememberRecord(rec)) {
          needsFollowUp = true;
        }
      }
      if (needsFollowUp) scheduleCoalescedRefresh();
    });

    const onReconnectOrFocus = () => {
      if (!isCurrent() || document.hidden) return;
      void recoverGapFromWatermark();
    };

    window.addEventListener("online", onReconnectOrFocus);
    window.addEventListener("focus", onReconnectOrFocus);
    document.addEventListener("visibilitychange", onReconnectOrFocus);

    return () => {
      alive = false;
      unsubscribe?.();
      if (coalesceTimer) window.clearTimeout(coalesceTimer);
      window.removeEventListener("online", onReconnectOrFocus);
      window.removeEventListener("focus", onReconnectOrFocus);
      document.removeEventListener("visibilitychange", onReconnectOrFocus);
    };
  }, [scopeKey, eventsKey, filterKey, enabled]);

  const reload = useCallback(() => {
    reloadRef.current(true);
  }, []);

  return { data, loading, error, stale, syncedAt, dirtySections, reload };
}
