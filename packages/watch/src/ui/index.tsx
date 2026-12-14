/** Browser UI module bundle for `@niwa-labs/watch`. */

import type { UiModuleBundle } from "@niwa-labs/ui";

import { watchAnomaliesScreen } from "./anomalies-screen.tsx";

export * from "./subjects.ts";
export * from "./decisions.ts";
export { WatchAnomaliesView, watchAnomaliesScreen, type WatchAnomaliesParams } from "./anomalies-screen.tsx";

export const watchUiModule: UiModuleBundle = {
  id: "watch",
  screens: {
    "watch.anomalies": watchAnomaliesScreen,
  },
};

export default watchUiModule;
