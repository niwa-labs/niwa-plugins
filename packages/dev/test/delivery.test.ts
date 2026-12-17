import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { action, actionRef } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import { baseStack, connectAsOwner, createNiwa, eventually, tempHome, workflow } from "@niwa-labs/niwa/testing";
import { workflowList, workflowRegister, workflowWait, workflowStart } from "@niwa-labs/niwa/workflow/records";
import { DELIVERY, DeliveryEvidence, DeliveryRef, DeliveryStart, DeliveryVerify, dev, devStart } from "../src/index.ts";

const revision = "a".repeat(40);
const start = actionRef("shipping.start", {
  input: DeliveryStart, output: DeliveryRef, description: "Start a delivery in the fixture",
  internal: true, target: input => input.target,
});
const verify = actionRef("shipping.verify", {
  input: DeliveryVerify, output: DeliveryEvidence, description: "Confirm the delivered revision in this fixture",
  internal: true, target: input => input.target,
});

test("only a pinned child and a verified revision may deliver; replays cannot publish twice", async () => {
  const home = await tempHome();
  const host = createNiwa({home:home.path});
  const calls: DeliveryStart[] = [];
  let verifications = 0;
  let wrong = false;
  const binding = {
    id: "", version: "", independentReview:true,
    match: () => true,
    args: () => ({ revision }),
  };
  host.use(...baseStack().plugins, dev({projects:[{
    root:home.path, deliveries:["deploy"], procedures:[binding],
    supply:{plugin:"shipping",targets:["test"],pollMs:5,attempts:3},
  }]}),plugin("shipping", api => {
    api.action(action(start, {
      effect:"irreversible",recovery:"repeat-with-key",
      run(input, ctx) {
        expect(ctx.caller.kind === "client" && ctx.caller.principal?.kind).toBe("owner");
        calls.push(input);
        return {reference:"build-" + calls.length};
      },
    }));
    api.action(action(verify, {
      effect:"record",recovery:"repeat",
      run(input) {
        expect(input.revision).toBe(revision);
        if (!verifications++) return {status:"pending" as const,summary:"Building"};
        return {status:"verified" as const,summary:"Running",receipt:"health/" + input.reference,revision:wrong ? "b".repeat(40) : revision};
      },
    }));
    api.offer(DELIVERY,{start,verify});
  }),workflow({scheduledPrompts:false}));
  try {
    await host.serve();
    const owner = await connectAsOwner(home.path);
    try {
      const file = join(home.path, "procedure.ts");
      writeFileSync(file, [
        'export default workflow({description:"Test project procedure",uses:[],',
        'input:z.object({revision:z.string()}),',
        'output:z.object({status:z.literal("done"),summary:z.string(),receipt:z.string(),revision:z.string()})',
        '},async ({revision}) => ({status:"done" as const,summary:"Tests passed",receipt:"build/proof",revision}));',
      ].join("\n"));
      const target = await owner.call(workflowRegister,{file});
      binding.id = target.id;
      binding.version = target.version;
      await eventually(async () => (await host.call(workflowList,{})).items.some(i=>i.builtin?.plugin==="dev"),30_000);
      const input = {
        cwd:home.path, kind:"procedure" as const, request:"Release approved build", key:"build-01",
        target:"test", delivery:"deploy" as const, refs:["ticket:A"],independentReview:true,
      };
      await expect(owner.call(devStart,{...input,target:"unknown"})).rejects.toThrow("approved delivery target");
      const first = await owner.call(devStart,input);
      expect(first.executor).toBe("workflow");
      const done = await owner.call(workflowWait,{run:first.run,timeoutMs:25_000,includeResult:true});
      expect(done.outcome ?? done).toMatchObject({status:"done",result:{status:"done",receipt:"health/build-1",revision}});
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({key:input.key,refs:input.refs,revision,target:"test"});
      expect(verifications).toBe(2);
      expect(await owner.call(devStart,input)).toEqual(first);
      expect(calls).toHaveLength(1);
      wrong = true;
      const second = await owner.call(devStart,{...input,key:"build-02"});
      const failed = await owner.call(workflowWait,{run:second.run,timeoutMs:25_000,includeResult:true});
      expect(failed.outcome ?? failed).toMatchObject({status:"done",result:{status:"failed"}});
      const requested = (await host.records.read()).find(row =>
        row.type==="workflow.run.requested" && (row.data as {run?:string}).run === first.run)!;
      const data = requested.data as {workflow:string;args:unknown};
      const forged = await owner.call(workflowStart,{id:data.workflow,args:data.args,wait:true,timeoutMs:10_000});
      expect(forged.state).toBe("paused");
      expect(calls).toHaveLength(2);
    } finally { await owner.close(); }
  } finally { await host.close(); await home.cleanup(); }
},100_000);
