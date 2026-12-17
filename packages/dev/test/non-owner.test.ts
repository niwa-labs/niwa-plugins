import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { callerOf, grant, principalOf, recordId } from "@niwa-labs/niwa/core";
import { baseStack, connect, connectAsOwner, createNiwa, eventually, fakeHarness, FAKE_HARNESS, openBoxes, tempHome, workflow } from "@niwa-labs/niwa/testing";
import { RunRequested, workflowList, workflowRegister, workflowWait } from "@niwa-labs/niwa/workflow/records";
import { dev, devRequestRef, devStart } from "../src/index.ts";

test("authorized non-owner without dev.internal.* or session.* runs a procedure, cannot escalate to session, and unauthorized callers are denied", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const { instance, control } = fakeHarness({ answer: { status: "done", summary: "Should not run", evidence: ["x"] } });
  const binding = {
    id: "", version: "",
    match: (task: { kind?: string }) => task.kind === "procedure",
    args: () => ({ value: "ok" }),
  };
  host.use(
    ...baseStack({ harnesses: [{ instance, control }], sandbox: openBoxes() }).plugins,
    dev({
      projects: [{
        root: home.path,
        deliveries: ["local", "research"],
        session: { harness: FAKE_HARNESS },
        procedures: [binding],
      }],
      authorize: (caller) =>
        caller.kind === "host" ||
        (caller.kind === "client" && (caller.principal?.kind === "owner" || caller.principal?.id === "alice")),
    }),
    workflow({ scheduledPrompts: false }),
  );
  try {
    await host.serve();
    const owner = await connectAsOwner(home.path);
    // Explicitly grant NO dev.internal.* and NO session.*
    const aliceToken = host.issueToken(principalOf("client", "alice"), {
      grant: grant(["dev.start", "workflow.start", "workflow.wait", "niwa.records.read"]),
    });
    const bobToken = host.issueToken(principalOf("client", "bob"), {
      grant: grant(["dev.start", "workflow.start", "workflow.wait", "niwa.records.read"]),
    });
    const alice = await connect({ home: home.path, id: "alice", token: aliceToken });
    const bob = await connect({ home: home.path, id: "bob", token: bobToken });
    try {
      const file = join(home.path, "proc.ts");
      writeFileSync(file, [
        'export default workflow({description:"Minimal procedure with no session permissions",uses:[],',
        'input:z.object({value:z.string()}),',
        'output:z.object({status:z.literal("done"),summary:z.string(),receipt:z.string()})',
        '},async ({value}) => ({status:"done" as const,summary:"Finished "+value,receipt:"proc/"+value}));',
      ].join("\n"));
      const registered = await owner.call(workflowRegister, { file });
      binding.id = registered.id;
      binding.version = registered.version;
      await eventually(async () => (await host.call(workflowList, {})).items.some(i => i.builtin?.plugin === "dev"), 30_000);

      // 1. Authorized non-owner runs procedure without dev.internal.* or session.*
      const started = await alice.call(devStart, {
        cwd: home.path, key: "alice-proc", kind: "procedure", request: "Run approved procedure",
      });
      expect(started.executor).toBe("workflow");
      const done = await alice.call(workflowWait, { run: started.run, timeoutMs: 25_000, includeResult: true });
      expect(done.outcome ?? done).toMatchObject({
        status: "done",
        result: { status: "done", executor: "workflow", summary: "Finished ok", receipt: "proc/ok" },
      });

      // Verify provenance records match the caller principal (required by Rin development tracking)
      const records = await host.records.read();
      const ref = devRequestRef(callerOf(principalOf("client", "alice")), "alice-proc");
      const reqRow = records.find(r => r.type === RunRequested.name && RunRequested.schema.parse(r.data).run === started.run)!;
      const accRow = records.find(r => r.type === "dev.accepted" && (r.data as { ref?: string }).ref === ref)!;
      expect(reqRow.id).toBe(recordId(`dev/${ref}/start/emit/1`));
      expect(reqRow.actor).toMatchObject({ kind: "client", principal: principalOf("client", "alice"), issuedBy: "workflow" });
      expect(accRow.actor).toMatchObject({ kind: "client", principal: principalOf("client", "alice"), issuedBy: "dev" });
      expect(accRow.seq).toBeLessThan(reqRow.seq);

      // 2. Same caller without session.* cannot escalate to a session executor
      await expect(alice.call(devStart, {
        cwd: home.path, key: "alice-session", kind: "research", request: "Try session without session grant",
      })).rejects.toThrow("Session permissions unavailable");
      expect(control.asked).toHaveLength(0);

      // 3. Unauthorized non-owner is strictly denied even with dev.start grant
      await expect(bob.call(devStart, {
        cwd: home.path, key: "bob-proc", kind: "procedure", request: "Unauthorized attempt",
      })).rejects.toThrow("not authorized");
    } finally {
      await bob.close();
      await alice.close();
      await owner.close();
    }
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 90_000);
