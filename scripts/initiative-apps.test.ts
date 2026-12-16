import { test, expect } from "bun:test";
import { createNiwa, tempHome, baseStack, connectAsOwner } from "@niwa-labs/niwa/testing";
import { apps, appPublish, appApprove, appOpen, appGet, appRemove, appList } from "../packages/apps/src/index.ts";
import {
  initiative,
  initiativeApps,
  installInitiativeApps,
  rollbackInitiativeApp,
  initiativeInbox,
} from "../packages/initiative/src/index.ts";

test("bundled Apps require approval, open cleanly and preserve edited and removed apps", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(...baseStack().plugins, initiative({ resolve: () => ({ namespace: "fixture", user: "alice" }) }), apps());
  try {
    await host.serve();
    const owner = await connectAsOwner(home.path);
    try {
      const call = owner.call.bind(owner);
      const { published } = await installInitiativeApps(call, { personal: true });
      expect(published).toHaveLength(5);
      expect(initiativeApps()).toHaveLength(4);
      for (const release of published) {
        expect(release.status).toBe("pendingApproval");
        const { id, version } = release;
        await expect(owner.call(appApprove, { id, version, expectedHead: "0".repeat(64) })).rejects.toThrow();
        await owner.call(appApprove, { id, version, expectedHead: null });
        expect(await owner.call(appOpen, { id })).toMatchObject({ version, url: "/a/" + id + "/" });
        const info = await owner.call(appGet, { id, includeReports: true });
        expect(info.reports ?? []).toEqual([]);
      }
      expect((await owner.call(initiativeInbox, {})).requests).toEqual([]);
      const previous = Object.fromEntries(published.map((r) => [r.id, r.version]));
      const edit = await owner.call(appPublish, {
        id: "initiative-attention",
        expectedHead: previous["initiative-attention"],
        html: "<title>User edition</title>",
      });
      await owner.call(appRemove, { id: "initiative-results" });
      const again = await installInitiativeApps(call, { personal: true, previous });
      expect(again.skipped.sort()).toEqual(["initiative-attention", "initiative-results"]);
      expect((await owner.call(appList, {})).apps.find((a) => a.id === edit.id)?.head).toBe(edit.version);
      const old = previous["initiative-assigned"]!;
      const update = await owner.call(appPublish, {
        id: "initiative-assigned",
        expectedHead: old,
        html: "<title>Revision</title>",
      });
      expect((await rollbackInitiativeApp(call, update)).version).toBe(old);
      await expect(rollbackInitiativeApp(call, update)).rejects.toThrow();
    } finally {
      await owner.close();
    }
  } finally {
    await host.close();
    await home.cleanup();
  }
});
