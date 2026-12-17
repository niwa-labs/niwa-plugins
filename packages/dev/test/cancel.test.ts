import { test, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome, createNiwa, baseStack, workflow, eventually, connectAsOwner } from "@niwa-labs/niwa/testing";
import { workflowCancel, workflowWait, workflowList, workflowRegister, RunRequested } from "@niwa-labs/niwa/workflow/records";
import { dev, devStart } from "../src/index.ts";

test("cancellation follows only the verified original child of a stopped dispatcher",async()=>{
  const home=await tempHome();
  const host=createNiwa({home:home.path});
  const proc={id:"",version:"",match:()=>true,args:()=>({})};
  host.use(...baseStack().plugins,dev({projects:[{root:home.path,deliveries:["local"],procedures:[proc]}]}),workflow());
  try {
    await host.serve();
    const owner=await connectAsOwner(home.path);
    try {
      const file=join(home.path,"held.ts");
      writeFileSync(file,'export default workflow({description:"Wait inside the approved procedure",uses:[],input:z.object({}),output:z.object({ok:z.boolean()})}, async (_,niwa)=>{await niwa.sleep("stay","1h");return {ok:true};});');
      Object.assign(proc,await owner.call(workflowRegister,{file}));
      await eventually(async()=>(await host.call(workflowList,{})).items.some(i=>i.builtin?.plugin==="dev"),30_000);
      const parent=await owner.call(devStart,{cwd:home.path,kind:"procedure",request:"Run the procedure"});
      let child:string|undefined;
      await eventually(async()=>{
        const row=(await host.records.read()).find(row=>row.type===RunRequested.name&&RunRequested.schema.parse(row.data).workflow===proc.id);
        if (row) child=RunRequested.schema.parse(row.data).run;
        return !!child;
      },25_000);
      await owner.call(workflowCancel,{run:parent.run});
      const ended=await owner.call(workflowWait,{run:child!,timeoutMs:12_000});
      expect(ended.outcome??ended).toEqual({status:"cancelled"});
    } finally {await owner.close();}
  } finally {await host.close();await home.cleanup();}
},90_000);
