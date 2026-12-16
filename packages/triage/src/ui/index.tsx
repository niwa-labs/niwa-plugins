/** Browser UI module bundle for `@niwa-labs/niwa-triage`. */

import type { UiModuleBundle } from "@niwa-labs/niwa/ui";

import { triageDiagnosesScreen } from "./diagnoses-screen.tsx";

export {
  TriageDiagnosesView,
  triageDiagnosesScreen,
  type TriageDiagnosesParams,
} from "./diagnoses-screen.tsx";

export const triageUiModule: UiModuleBundle = {
  id: "triage",
  screens: {
    "triage.diagnoses": triageDiagnosesScreen,
  },
};

export default triageUiModule;
