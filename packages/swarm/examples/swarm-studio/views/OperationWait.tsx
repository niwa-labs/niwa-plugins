// STRICT Section 4.1 compliance:
// On a pending host wait show ONLY the generic worker badge "Ожидание операции ↗".
// Clicking calls `window.niwa.ui.navigate("/pools")` ONLY when the viewer is authorized.
// Never fetch pool data, display subscription names, retry classes, countdowns, or mount pool controls.

import { getHost, previewMode } from "../bridge.ts";
import { Icon } from "./Icons.tsx";

export interface OperationWaitProps {
  /** Whether the viewer is authorized to inspect `/pools` (`viewer.can("session.pool.summary") || viewer.owner`). */
  readonly canOpenPools: boolean;
  /** Optional click hook for testing or preview mode feedback. */
  readonly onNavigate?: (path: string) => void;
}

export function OperationWait({ canOpenPools, onNavigate }: OperationWaitProps) {
  const label = "Ожидание операции ↗";

  if (!canOpenPools) {
    return (
      <span className="ss-op-wait" role="status" aria-label="Ожидание операции">
        <Icon name="clock" size={13} />
        <span>Ожидание операции</span>
      </span>
    );
  }

  function openPools() {
    if (onNavigate) {
      onNavigate("/pools");
      return;
    }
    const bridge = getHost();
    if (bridge?.ui?.navigate) {
      bridge.ui.navigate("/pools");
    } else if (previewMode && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("swarm-studio:pools-link", { detail: "/pools" }));
    }
  }

  return (
    <button
      type="button"
      className="ss-op-wait"
      title="Открыть хостовую страницу операций и подписок"
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        openPools();
      }}
    >
      <Icon name="clock" size={13} />
      <span>{label}</span>
    </button>
  );
}
