// The forge UI module registers via UI_MODULE and cancels armed merges using canonical host action inputs.

import { afterEach, expect, test } from "bun:test";

import { plugin } from "@niwa-labs/niwa/plugin";
import { UI_MODULE, type UiModule } from "@niwa-labs/niwa/surface/contract";

import { forgePrMerge, forgePrMergeCancel, forgePrMergePending, forgeRepoWatch } from "../src/index.ts";
import { cancelInput } from "../src/ui/pulls.ts";
import { sha } from "./fake-gitlab.ts";
import { BILLING, forgeHost, openMr } from "./support.ts";
import type { ForgeHost } from "./support.ts";

const hosts: ForgeHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});

test("the plugin offers its trusted UI module to the surface catalog", async () => {
  const captured: UiModule[] = [];
  const surfaceProbe = plugin("surface", (api) => {
    for (const offer of api.offers(UI_MODULE)) captured.push(offer.value);
  });
  const host = await forgeHost({ after: [surfaceProbe] });
  hosts.push(host);

  expect(captured).toHaveLength(1);
  expect(captured[0]?.id).toBe("forge");
  expect(captured[0]?.screens.map((s) => s.id)).toEqual(["forge.prs", "forge.pr"]);
  expect(captured[0]?.screens.find((s) => s.id === "forge.pr")?.owns).toBe("pr");
});

test("an armed merge is called off with the input the host gave with it", async () => {
  const host = await forgeHost();
  hosts.push(host);
  await host.niwa.call(forgeRepoWatch, { repo: BILLING });
  openMr(host);
  await host.niwa.call(forgePrMerge, { repo: BILLING, number: 7, expectHead: sha("topic-1"), method: "merge", when: "pipeline" });
  const [armed] = (await host.niwa.call(forgePrMergePending, {})).items;
  if (armed === undefined) throw new Error("the merge was not armed");

  const input = cancelInput(armed);
  expect(input).toEqual({ repo: BILLING, number: 7 });
  // What the screen sends is what the host's own schema takes, the nested repository included.
  expect(forgePrMergeCancel.input.safeParse(input).success).toBe(true);
  expect(await host.niwa.call(forgePrMergeCancel, input!)).toEqual({ cancelled: true });
  expect((await host.niwa.call(forgePrMergePending, {})).items).toEqual([]);
});
