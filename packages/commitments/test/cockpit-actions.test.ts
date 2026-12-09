// The host lists the commitments cockpit module.

import { expect, test } from "bun:test";
import { actionName } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { baseStack, createNiwa, tempHome } from "@niwa-labs/testing";

import { commitments } from "../src/index.ts";

test("the plugin offers its cards to the cockpit", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  try {
    // Commitments deliver through the agents plugin and wait on the timers: a host that has them.
    niwa.use(...baseStack().plugins, plugin("agents", () => {}), commitments());
    await niwa.serve();
    const catalog = (await niwa.call(actionName("niwa.cockpit.catalog"), {})) as { modules: Array<{ id: string; package: string }> };
    expect(catalog.modules.map((one) => one.id)).toContain("commitments");
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
