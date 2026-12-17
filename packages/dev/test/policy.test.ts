import { test, expect } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { type Caller, principalOf } from "@niwa-labs/niwa/core";
import { allowedTask, DevBrief, type DevProject, type DevTask, projectsOf, route, playbookOf } from "../src/index.ts";

const cwd = realpathSync(import.meta.dir);
const task: DevTask = {request:"fix", cwd, delivery:"local"};
const project:DevProject = {root:cwd, deliveries:["local","pr","research","deploy"]};
const pin = {id:"wf-fixture",version:"a".repeat(64)};
const available = {session:true, swarm:true, checks:true, pstack:pin, supply:true};
const select = async (input: Partial<DevTask>) => (await route({...task,...input},project,available)).executor;

test("no raw engine choice, permission grant, shell command or history in the brief",()=>{
  for (const prop of ["strategy","executor","allow","cmd","promptHistory","principal","profile","worktrees","options"]) {
    expect(DevBrief.safeParse({...task,[prop]:"override"}).success).toBe(false);
  }
  expect(DevBrief.safeParse({...task,risk:0.2}).success).toBe(false);
  expect(DevBrief.safeParse({...task,request:"  "}).success).toBe(false);
});
test("local work cannot silently become a PR; changing streams get a coordinator",async()=>{
  for (const kind of ["feature","bug-fix","refactor"] as const) {
    expect(await select({kind})).toBe("session");
    expect(await select({kind,delivery:"pr"})).toBe("pstack");
  }
  expect(await select({complexity:"hard",scope:"bounded"})).toBe("session");
  expect(await select({parallelism:"coordinated"})).toBe("swarm");
  expect(await select({parallelism:"independent",complexity:"hard"})).toBe("swarm");
  expect(await select({scope:"evolving",budget:"small"})).toBe("session");
  expect(await select({delivery:"research",complexity:"hard"})).toBe("pstack");
  expect(await select({delivery:"research",complexity:"standard"})).toBe("session");
  expect(await select({delivery:"deploy",target:"test",independentReview:true})).toBe("pstack");
  expect(playbookOf({...task,kind:"refactor",delivery:"pr"})).toBe("refactoring");
  expect(playbookOf({...task,kind:"bug-fix"})).toBeUndefined();
  await expect(select({independentReview:true})).rejects.toThrow("independent review");
  await expect(select({repositories:["other"]})).rejects.toThrow("multi-repository");
});
test("a host selects only when there is a real choice, within the admitted set",async()=>{
  let calls=0;
  const policy={id:"test",select:()=>{calls++;return "pstack" as const;}};
  expect((await route({...task,delivery:"pr"}, project,available,policy)).executor).toBe("pstack");
  expect(calls).toBe(0);
  await expect(route({...task,scope:"evolving"},project,available,policy)).rejects.toThrow("forbidden");
  expect(calls).toBe(1);
  await expect(route({...task,delivery:"deploy"},project,{...available,supply:false})).rejects.toThrow("delivery provider");
  await expect(route(task,project,{...available,checks:false,swarm:false})).rejects.toThrow("check");
});
test("only a pinned workflow explicitly capable of multiple checkouts may take both",async()=>{
  const multi = {...task,repositories:[realpathSync(join(cwd,".."))],independentReview:true};
  const match={...pin,match:()=>true,args:()=>({}),multiRepository:true,independentReview:true};
  const procs={...project,procedures:[match]};
  expect((await route(multi,procs,{...available,procedure:pin})).executor).toBe("workflow");
  await expect(route(multi,{...project,procedures:[{...match,multiRepository:false}]},{...available,procedure:pin})).rejects.toThrow();
  await expect(route(multi,{...project,procedures:[match,match]},{...available,procedure:pin})).rejects.toThrow("Ambiguous");
});
test("authority must cover every checkout, target and actor before a policy runs",async()=>{
  const actor={kind:"client",id:"fixture",principal:principalOf("client","test")} as Caller;
  const projects=projectsOf({projects:[project]});
  await expect(allowedTask(projects,undefined,actor,task)).rejects.toThrow("not authorized");
  await expect(allowedTask(projects,()=>true,actor,{...task, repositories:[join(cwd,"..")]})).rejects.toThrow("not authorized");
  await expect(allowedTask(projects,()=>true,actor,{...task,delivery:"deploy",target:"live"})).rejects.toThrow("target");
  await expect(allowedTask(projects,()=>true,actor,{...task,kind:"research",delivery:"pr"})).rejects.toThrow("Research");
  expect((await allowedTask(projects,()=>true,actor,{...task,repositories:[cwd]})).task.repositories).toEqual([]);
});

test("prescreen optional executors before asking the host; no secondary agent or unnecessary probe",async()=>{
  const seen:string[]=[];
  const denied=async (executor:string) => {
    seen.push(executor);
    return executor==="swarm"?"profile not authorized":undefined;
  };
  const change={...task,scope:"evolving" as const};
  const policy={id:"test",select:():never=>{throw Error("do not ask the model for one choice")}};
  expect((await route(change,project,available,policy,denied)).executor).toBe("session");
  expect(seen).toEqual(["swarm","session"]);
  seen.length=0;
  expect((await route(task,project,available,undefined,denied)).executor).toBe("session");
  expect(seen).toEqual(["session"]);
  await expect(route(change,project,{...available,session:false},policy,denied)).rejects.toThrow("profile not authorized");
  await expect(route(change,project,available,undefined,async()=>{throw Error("transport failure")})).rejects.toThrow("transport failure");
});

test("comparison selects an approved fixture only and cannot fetch agent-supplied content", async () => {
  const visual = { id:"settings", title:"Settings", width:360, height:280, theme:"dark" as const,
    capture: async () => { throw new Error("routing must not invoke a fixture"); } };
  const host={kind:"host"} as const;
  const approved=projectsOf({projects:[{...project,visuals:[visual]}]});
  expect((await allowedTask(approved,undefined,host,{...task,visual:"settings"})).task.visual).toBe("settings");
  expect(DevBrief.safeParse({...task,visual:"https://elsewhere.test"}).success).toBe(false);
  await expect(allowedTask(approved,undefined,host,{...task,visual:"missing"})).rejects.toThrow("visual scenario from settings");
  await expect(allowedTask(approved,undefined,host,{...task,delivery:"research",visual:"settings"})).rejects.toThrow("visual scenario");
  expect(()=>projectsOf({projects:[{...project,visuals:[visual,visual]}]})).toThrow("repeated");
});
