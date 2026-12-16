import { expect, test } from "bun:test";
import { actionName } from "@niwa-labs/niwa/core";
import { createNiwa, tempHome, baseStack, eventually, workflow } from "@niwa-labs/niwa/testing";
import { Changed, initiative, initiativeSubmit, initiativeGet } from "../src/index.ts";

test("the public pending trigger runs a real fixture workflow once and accepts its receipt", async () => {
  const home = await tempHome(),
    host = createNiwa({ home: home.path });
  try {
    // One isolated tenant, one fixture workflow and a deterministic receipt oracle.
    host.use(
      ...baseStack().plugins,
      initiative({
        resolve: () => ({ namespace: "fixture", user: "alice" }),
        verify: (_, d, r) => r === "local:" + d.key,
      }),
      workflow({ triggers: [Changed] }),
    );
    await host.serve();
    const file = home.path + "/receipt.ts";
    await Bun.write(
      file,
      `export default workflow({
     description:"Record a fixture receipt",
     on:[{type:"initiative.changed",filter:{namespace:"fixture",user:"alice",status:"pending"}}],
     uses:["initiative.check"],
     output:z.string(),
   },async(trigger)=>{
     const key=trigger.data.key;
     const delivery=await call("initiative.check",{key,status:"done",receipt:"local:"+key},{key:"proof"});
     return delivery.status;
   });`,
    );
    await host.call(actionName("workflow.install"), { file, description: "Fixture receipt" });
    const duty = { key: "release:102", subject: "Fixture", expected: "Local receipt" };
    await host.call(initiativeSubmit, duty);
    await host.call(initiativeSubmit, duty);
    const finished = async () => (await host.records.read()).filter((row) => row.type === "workflow.run.finished");
    await eventually(async () => (await finished()).length > 0, 30000);
    expect((await finished()).map((r) => r.data)).toMatchObject([{ outcome: { result: "done" } }]);
    expect((await host.call(initiativeGet, { key: duty.key })).receipt).toBe("local:" + duty.key);
    expect((await host.records.read()).filter((row) => row.type === "initiative.changed")).toHaveLength(2);
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 60000);
