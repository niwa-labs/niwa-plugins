/** Browser UI module bundle for `@niwa-labs/evidence`. */

import type { UiModuleBundle } from "@niwa-labs/ui";

import { evidenceGatesScreen } from "./gates-screen.tsx";

export * from "./coverage.ts";
export { EvidenceGatesView, evidenceGatesScreen, type EvidenceGatesParams } from "./gates-screen.tsx";

export const evidenceUiModule: UiModuleBundle = {
  id: "evidence",
  screens: {
    "evidence.gates": evidenceGatesScreen,
  },
};

export default evidenceUiModule;
