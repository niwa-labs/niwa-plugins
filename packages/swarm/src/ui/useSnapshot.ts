import { useCallback, useEffect, useRef, useState } from "react";
import { useNiwa, type ChangeNotice } from "@niwa-labs/niwa/ui";
import { formatError, isDeniedError } from "./client.ts";
import { snapshotFingerprint } from "./state-utils.ts";

export { snapshotFingerprint };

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
  /** Live invalidation topics subscribed via `NiwaClient.on` (never host pool topics). */
  readonly topics: readonly string[];
  /** Optional mission id filter so unrelated mission notices do not trigger reloads. */
  readonly missionId?: string;
  /** Skip loading when false (e.g. no mission selected). */
  readonly enabled?: boolean;
  /** Called if access is revoked (401/403 or `notice.revoked`) so caller can evict cached state. */
  readonly onRevoked?: () => void;
}

export interface SnapshotState<T> {
  readonly data: T | undefined;
  readonly loading: boolean;
  readonly error: string;
  readonly stale: boolean;
  readonly syncedAt: number;
  readonly reload: () => void;
}

function noticeMatchesMission(notice: ChangeNotice, missionId?: string): boolean {
  if (!missionId || notice.reset || !notice.keys || notice.keys.length === 0) return true;
  return notice.keys.some((k) => k === missionId || k.startsWith(`${missionId}:`));
}

export function useSnapshot<T>(opts: UseSnapshotOptions<T>): SnapshotState<T> {
  const { scopeKey, load, topics, missionId, enabled = true, onRevoked } = opts;
  const client = useNiwa();

  const loadRef = useRef(load);
  loadRef.current = load;
  const onRevokedRef = useRef(onRevoked);
  onRevokedRef.current = onRevoked;

  const [data, setData] = useState<T | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<string>("");
  const [stale, setStale] = useState<boolean>(false);
  const [syncedAt, setSyncedAt] = useState<number>(0);

  const reloadRef = useRef<(force?: boolean) => void>(() => {});
  const viewGenRef = useRef<number>(0);

  const topicsKey = topics.join("\0");

  useEffect(() => {
    const viewGen = ++viewGenRef.current;
    // Reset mission-bound view state immediately on scopeKey switch to prevent cross-mission bleed.
    setData(undefined);
    setError("");
    setStale(false);

    if (!enabled) {
      setLoading(false);
      return;
    }

    setLoading(true);

    let alive = true;
    let requestSeq = 0;
    let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
    let loaded = false;
    let lastFingerprint: string | null = null;

    const isCurrent = () => alive && viewGenRef.current === viewGen;

    const runLoad = async (force = false) => {
      const seq = ++requestSeq;
      try {
        const next = await loadRef.current();
        if (!isCurrent() || seq !== requestSeq) return;

        const nextSig = snapshotFingerprint(next, scopeKey);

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
        setError(formatError(e));
        if (loaded) setStale(true);
      }
    };

    const scheduleCoalescedRefresh = () => {
      if (!isCurrent() || coalesceTimer !== undefined) return;
      coalesceTimer = setTimeout(() => {
        coalesceTimer = undefined;
        void runLoad(false);
      }, COALESCE_MS);
    };

    reloadRef.current = (force = true) => {
      void runLoad(force);
    };

    const unsubscribers: Array<() => void> = [];
    if (typeof client.on === "function") {
      for (const topic of topics) {
        try {
          const dispose = client.on(topic, (notice) => {
            if (!isCurrent()) return;
            if (notice.revoked) {
              setData(undefined);
              loaded = false;
              lastFingerprint = null;
              setStale(false);
              onRevokedRef.current?.();
              return;
            }
            if (noticeMatchesMission(notice, missionId)) {
              scheduleCoalescedRefresh();
            }
          });
          unsubscribers.push(dispose);
        } catch {
          /* Fallback to explicit refresh / focus sync if live subscription is unavailable. */
        }
      }
    }

    void runLoad(true);

    const onReconnectOrFocus = () => {
      if (!isCurrent() || (typeof document !== "undefined" && document.hidden)) return;
      scheduleCoalescedRefresh();
    };

    if (typeof window !== "undefined") {
      window.addEventListener("online", onReconnectOrFocus);
      window.addEventListener("focus", onReconnectOrFocus);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onReconnectOrFocus);
    }

    return () => {
      alive = false;
      for (const dispose of unsubscribers) dispose();
      if (coalesceTimer !== undefined) clearTimeout(coalesceTimer);
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onReconnectOrFocus);
        window.removeEventListener("focus", onReconnectOrFocus);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onReconnectOrFocus);
      }
    };
  }, [client, scopeKey, topicsKey, missionId, enabled]);

  const reload = useCallback(() => {
    reloadRef.current(true);
  }, []);

  return { data, loading, error, stale, syncedAt, reload };
}
