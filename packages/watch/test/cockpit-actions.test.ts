// The watch plugin offers its trusted UI module to the surface catalog.

import { expect, test } from "bun:test";
import { plugin } from "@niwa-labs/niwa/plugin";
import { UI_MODULE, type UiModule } from "@niwa-labs/niwa/surface/contract";
import { createNiwa, tempHome } from "@niwa-labs/niwa/testing";

import { watch } from "../src/index.ts";

test("the plugin offers its trusted UI module to the surface catalog", async () => {
  const home = await tempHome();
  const captured: UiModule[] = [];
  const surfaceProbe = plugin("surface", (api) => {
    for (const offer of api.offers(UI_MODULE)) captured.push(offer.value);
  });
  const niwa = createNiwa({ home: home.path });
  try {
    niwa.use(watch(), surfaceProbe);
    await niwa.serve();
    expect(captured).toHaveLength(1);
    expect(captured[0]?.id).toBe("watch");
    expect(captured[0]?.screens.map((s) => s.id)).toEqual(["watch.anomalies"]);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
