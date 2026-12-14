// Pure, React-free domain helpers for Swarm Studio (grouping, canonical fingerprinting).

import type { MissionRow } from "./contracts.ts";

/**
 * Canonical JSON fingerprint ignoring volatile `asOf` timestamps.
 * Ensures a quiet board with identical state never triggers a false stale banner.
 */
export function snapshotFingerprint(value: unknown, scopeKey = ""): string | null {
  try {
    const canonical = (v: unknown): unknown => {
      if (v === null || typeof v !== "object") return v;
      if (Array.isArray(v)) return v.map(canonical);
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        if (key === "asOf") continue;
        const val = (v as Record<string, unknown>)[key];
        if (val !== undefined) out[key] = canonical(val);
      }
      return out;
    };
    return `${scopeKey}|${JSON.stringify(canonical(value))}`;
  } catch {
    return null;
  }
}

export interface GroupedMissions {
  readonly active: readonly MissionRow[];
  readonly paused: readonly MissionRow[];
  readonly recent: readonly MissionRow[];
}

export function groupMissions(rows: readonly MissionRow[]): GroupedMissions {
  const active: MissionRow[] = [];
  const paused: MissionRow[] = [];
  const recent: MissionRow[] = [];

  for (const row of rows) {
    if (row.state === "running" || row.state === "creating" || row.state === "draining") {
      active.push(row);
    } else if (row.state === "paused") {
      paused.push(row);
    } else {
      recent.push(row);
    }
  }

  const byUpdatedDesc = (a: MissionRow, b: MissionRow) =>
    b.updated - a.updated || a.mission.localeCompare(b.mission);
  active.sort(byUpdatedDesc);
  paused.sort(byUpdatedDesc);
  recent.sort(byUpdatedDesc);

  return { active, paused, recent };
}
