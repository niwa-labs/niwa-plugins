import { test, expect } from "bun:test";
import { actionName } from "@niwa-labs/niwa/core";
import { createNiwa, tempHome, connectAsOwner, baseStack, workflow } from "@niwa-labs/niwa/testing";
import { apps, appPublish, appApprove, appOpen, appGet } from "../src/index.ts";
import { developmentApp } from "../src/development.ts";
import { waitingRun } from "./development-fixture.ts";

test("personal development view follows a registered run through a question and a real check", async () => {
  const home = await tempHome(),
    host = createNiwa({ home: home.path });
  host.use(...baseStack().plugins, workflow(), apps());
  try {
    await host.serve();
    const owner = await connectAsOwner(home.path);
    try {
      const { id, version, status, pendingPermissions } = await owner.call(appPublish, developmentApp());
      expect(status).toBe("pendingApproval");
      expect(pendingPermissions?.sort()).toEqual(["workflow.inspect", "workflow.runs"]);
      await owner.call(appApprove, { id, version, expectedHead: null });
      expect(await owner.call(appOpen, { id })).toMatchObject({ version });
      const { run, request } = await waitingRun(owner, home.path);
      expect(await owner.call(actionName("workflow.runs"), {})).toMatchObject({ entries: [{ run, requests: 1 }] });
      const before = (await owner.call(actionName("workflow.inspect"), { run, includeResult: true })) as {
        phases: { state: string }[];
        steps: { action: string; branch?: string; result?: { ok?: boolean } }[];
      };
      expect(before.phases.map(p => p.state)).toEqual(["done", "done", "current", "ahead"]);
      const branches = before.steps.filter((t) => t.action === "workflow.check");
      expect(branches.map((t) => t.branch).sort()).toEqual(["p1.build", "p1.package"]);
      expect(branches.every((t) => t.result?.ok)).toBe(true);
      await owner.call(actionName("request.answer"), { id: request, answer: { ids: ["yes"] } });
      expect(await owner.call(actionName("workflow.wait"), { run, timeoutMs: 30000, includeResult: true })).toMatchObject({
        state: "finished",
        outcome: { status: "done", result: { verification: { action: "workflow.check", ok: true } } },
      });
      expect(await owner.call(actionName("workflow.inspect"), { run })).toMatchObject({
        phases: Array.from({ length: 4 }, () => ({ state: "done" })),
      });
      expect((await owner.call(appGet, { id, includeReports: true })).reports ?? []).toEqual([]);
    } finally {
      await owner.close();
    }
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 120000);
