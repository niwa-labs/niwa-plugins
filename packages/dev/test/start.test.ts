import { test, expect } from "bun:test";
import { createNiwa, tempHome, workflow, kv, baseStack, fakeHarness, FAKE_HARNESS, openBoxes, connectAsOwner } from "@niwa-labs/niwa/testing";
import { workflowWait } from "@niwa-labs/niwa/workflow/records";
import { dev, devStart } from "../src/index.ts";

test("the owner can start one investigation, reuse the receipt and reject key conflicts", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const { instance, control } = fakeHarness({ answer: { status:"done", summary:"Found the source", evidence:["src/route.ts:31"] } });
  try {
    host.use(...baseStack({ harnesses: [{ instance, control }], sandbox: openBoxes() }).plugins,
      kv(), dev({ projects: [{root:home.path, deliveries:["research"], session:{harness:FAKE_HARNESS}}] }), workflow());
    await host.serve();
    const owner = await connectAsOwner(home.path);
    try {
      const input = { cwd: home.path, key: "investigate", request:"Trace the call", kind:"research" as const };
      const [first, second] = await Promise.all([owner.call(devStart,input), owner.call(devStart,input)]);
      expect(first.run).toBe(second.run);
      expect(first.executor).toBe("session");
      await expect(owner.call(devStart,{ ...input, request: "different" })).rejects.toThrow("different task");
      const done = await owner.call(workflowWait, { run:first.run, timeoutMs: 12000 });
      expect(done.outcome ?? done).toMatchObject({status:"done",result:{status:"done",summary:"Found the source"}});
      expect(await owner.call(devStart,input)).toEqual(first);
    } finally { await owner.close(); }
  } finally { await host.close(); await home.cleanup(); }
}, 65_000);
