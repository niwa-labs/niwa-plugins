// The host lists the evidence cockpit module.

import { expect, test } from "bun:test";
import { actionName } from "@niwa-labs/core";
import { createNiwa, tempHome } from "@niwa-labs/testing";

import { evidence } from "../src/index.ts";

test("the plugin offers its page to the cockpit", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  try {
    niwa.use(evidence());
    await niwa.serve();
    const catalog = (await niwa.call(actionName("niwa.cockpit.catalog"), {})) as { modules: Array<{ id: string; plugin: string }> };
    expect(catalog.modules).toContainEqual(expect.objectContaining({ id: "evidence", plugin: "evidence" }));
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
