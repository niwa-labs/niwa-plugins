/** Browser UI module bundle for `@niwa-labs/niwa-forge`. */

import type { UiModuleBundle } from "@niwa-labs/niwa/ui";

import { forgePrScreen } from "./pr-screen.tsx";
import { forgePrsScreen } from "./prs-screen.tsx";

export * from "./pulls.ts";
export { ForgePrsView, forgePrsScreen, type ForgePrsParams } from "./prs-screen.tsx";
export { ForgePrView, forgePrScreen, type ForgePrParams, type ForgePrSection } from "./pr-screen.tsx";

export const forgeUiModule: UiModuleBundle = {
  id: "forge",
  screens: {
    "forge.prs": forgePrsScreen,
    "forge.pr": forgePrScreen,
  },
};

export default forgeUiModule;
