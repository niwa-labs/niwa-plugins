// STRICT pool-isolation compliance:
// On a pending host wait show ONLY the generic worker badge "Ожидание операции ↗".
// Clicking navigates to the host operations view ONLY when the viewer is authorized.
// Never fetch pool data, display subscription names, retry classes, countdowns, or mount pool controls.

import { target, useNavigation, type Target } from "@niwa-labs/niwa/ui";
import { Icon } from "./Icons.tsx";

export interface OperationWaitProps {
  /** Whether the viewer is authorized to inspect host operations (`viewer.owner || viewer.can("session.pool.summary")`). */
  readonly canOpenPools: boolean;
  /** Optional click hook for testing. */
  readonly onNavigate?: (to: Target) => void;
}

export function OperationWait({ canOpenPools, onNavigate }: OperationWaitProps) {
  const nav = useNavigation();
  const label = "Ожидание операции ↗";

  if (!canOpenPools) {
    return (
      <span className="ss-op-wait" role="status" aria-label="Ожидание операции">
        <Icon name="clock" size={13} />
        <span>Ожидание операции</span>
      </span>
    );
  }

  function openOperations() {
    const dest = target.view("ops");
    if (onNavigate) {
      onNavigate(dest);
      return;
    }
    nav.navigate(dest);
  }

  return (
    <button
      type="button"
      className="ss-op-wait"
      title="Открыть хостовую страницу операций и подписок"
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        openOperations();
      }}
    >
      <Icon name="clock" size={13} />
      <span>{label}</span>
    </button>
  );
}
