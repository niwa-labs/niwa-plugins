// The host lists the plan cockpit module.

import { expect, test } from "bun:test";
import { actionName } from "@niwa-labs/core";
import { createNiwa, tempHome } from "@niwa-labs/testing";

import { plan } from "../src/index.ts";

test("the plugin offers its page to the cockpit", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  try {
    niwa.use(plan());
    await niwa.serve();
    const catalog = (await niwa.call(actionName("niwa.cockpit.catalog"), {})) as { modules: Array<{ id: string; plugin: string }> };
    expect(catalog.modules).toContainEqual(expect.objectContaining({ id: "plan", plugin: "plan" }));
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
