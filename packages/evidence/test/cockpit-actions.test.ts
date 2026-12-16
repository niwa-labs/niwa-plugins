// The evidence plugin offers its UI_MODULE with related PR section to the surface catalog.

import { expect, test } from "bun:test";
import { plugin } from "@niwa-labs/niwa/plugin";
import { UI_MODULE, type UiModule } from "@niwa-labs/niwa/surface/contract";
import { createNiwa, tempHome } from "@niwa-labs/niwa/testing";

import { evidence } from "../src/index.ts";

test("the plugin offers its trusted UI module and pr related section to the surface catalog", async () => {
  const home = await tempHome();
  const captured: UiModule[] = [];
  const surfaceProbe = plugin("surface", (api) => {
    for (const offer of api.offers(UI_MODULE)) captured.push(offer.value);
  });
  const niwa = createNiwa({ home: home.path });
  try {
    niwa.use(evidence(), surfaceProbe);
    await niwa.serve();
    expect(captured).toHaveLength(1);
    expect(captured[0]?.id).toBe("evidence");
    expect(captured[0]?.screens.map((s) => s.id)).toEqual(["evidence.gates"]);
    expect(captured[0]?.related).toEqual([
      { kind: "pr", section: "evidence", title: "Evidence", screen: "evidence.gates" },
    ]);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
