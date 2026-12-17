import { test, expect } from "bun:test";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { proc, principalOf } from "@niwa-labs/niwa";
import { plugin, type PluginApi } from "@niwa-labs/niwa/plugin";
import { baseStack, createNiwa, connectAsOwner, eventually, fakeHarness, git, kv, openBoxes, sessions, tempHome, workflow } from "@niwa-labs/niwa/testing";
import { workflowWait, workflowList } from "@niwa-labs/niwa/workflow/records";
import { dev, devStart, DevResult } from "../packages/dev/src/index.ts";
import { swarm, swarmFinish, swarmGenerationsTable, swarmMissionsTable } from "../packages/swarm/src/index.ts";

test("one entry chooses local gates or a single autonomous coordinator; the receipt survives restart", async () => {
  const home = await tempHome();
  const cwd = join(home.path, "checkout");
  mkdirSync(cwd);
  const marker = join(cwd, "ready");
  const fake = fakeHarness({ answer: { status:"done", summary:"Applied change", evidence:[] } });
  const root = { id:"project", local:cwd, profiles:["standard"] };
  let api!: PluginApi;
  const open = async () => {
    const host = createNiwa({ home:home.path });
    const sandbox = openBoxes();
    host.use(...baseStack().plugins.filter(plugin => plugin.name !== "sessions"),
      sessions({ harnesses:[fake.binding], sandbox, niwaMcp:{command:"echo", args:[]} }),
      git({cleanup:false}), kv(), proc({ sandbox }),
      swarm({ devStart:{ roots:[root] }, resolveRoot:async pin => ({...pin, local:cwd, label:"project", base:"main"}) }),
      dev({ projects:[{
        root:cwd, deliveries:["local"], session:{harness:fake.instance.id},
        visuals:[{
          id:"static",title:"Unchanged screen",width:1,height:1,theme:"light",
          capture: async () => Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64"),
        }],
        checks:[{ cmd:[process.execPath, "-e", 'if (!(await Bun.file("ready").exists())) process.exit(1)'] }],
        swarm:{ rootPin:{id:root.id,rev:1}, profile:"standard" },
      }] }),
      plugin("probe", current => { api = current; }),
      workflow({ scheduledPrompts:false }));
    await host.serve();
    await eventually(async () => {
      const {items} = await host.call(workflowList,{});
      return ["dev","swarm"].every(p => items.some(i => i.builtin?.plugin === p));
    }, 40_000, "builtin registration");
    const agent = await connectAsOwner(home.path);
    return { host, agent, close: async () => { await agent.close(); await host.close(); } };
  };
  let env = await open();
  try {
    const ask = { cwd, request:"Fix parsing and check the migration", key:"fix-parser", kind:"bug-fix" as const };
    writeFileSync(marker,"ok");
    const started = await env.agent.call(devStart,ask);
    expect(started.executor).toBe("session");
    const wait = (run:string) => env.agent.call(workflowWait,{ run, timeoutMs:25_000, includeResult:true });
    const finished = await wait(started.run);
    expect(finished.outcome ?? finished).toMatchObject({ status:"done", result:{status:"done",executor:"session",receipt:expect.any(String)} });
    expect(fake.control.asked).toHaveLength(1);
    expect(env.host.db.client.select().from(swarmMissionsTable).all()).toHaveLength(0);
    const noChange = await env.agent.call(devStart,{ ...ask,key:"unchanged",visual:"static" });
    const checkedView = await wait(noChange.run);
    if (checkedView.outcome?.status !== "done") throw new Error("Missing blocked task outcome");
    const view = DevResult.parse(checkedView.outcome.result);
    expect(view).toMatchObject({ status:"blocked", visual:{ scenario:"static" } });
    expect(view.visual?.before).toEqual(view.visual?.after);
    expect(view.receipt).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain("iVBOR");
    rmSync(marker);
    const failed = await env.agent.call(devStart,{ ...ask,key:"failing-test" });
    const checked = await wait(failed.run);
    expect(checked.outcome ?? checked).toMatchObject({ status:"done",result:{status:"failed", executor:"session"} });
    await expect(env.agent.call(devStart,{ ...ask, key:"publish",delivery:"pr" })).rejects.toThrow("not authorized");
    await env.close();
    env = await open();
    expect(await env.agent.call(devStart,ask)).toEqual(started);
    expect(fake.control.asked).toHaveLength(3);
    const complex = { ...ask, key:"team", scope:"evolving" as const, parallelism:"coordinated" as const };
    const team = await env.agent.call(devStart,complex);
    expect(team.executor).toBe("swarm");
    await eventually(async () => {
      if (fake.control.sent.length) return true;
      const state = await env.host.call(workflowWait,{run:team.run,timeoutMs:100});
      if (state.state === "paused" || state.state === "finished") throw new Error(JSON.stringify(state));
      return false;
    },30_000);
    expect(fake.control.sent[0]).toContain(ask.request);
    expect(env.host.db.client.select().from(swarmMissionsTable).all()).toHaveLength(1);
    const live = env.host.db.client.select().from(swarmGenerationsTable).all().find(g => g.isCurrent === 1)!;
    const as = principalOf("session", live.mark!);
    await api.call(swarmFinish, {key:"finish",summary:"Parser verified.",summaryRef:"summary",evidence:["proof"],planRev:0}, {as});
    const result = await wait(team.run);
    expect(result.outcome ?? result).toMatchObject({status:"done",result:{executor:"swarm",status:"done",receipt:expect.any(String)}});
    expect(await env.agent.call(devStart,complex)).toEqual(team);
    expect(fake.control.sent.length).toBe(1);
  } finally { await env.close(); await home.cleanup(); }
}, 150_000);
