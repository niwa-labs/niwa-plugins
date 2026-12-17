import type { ScriptApi } from "@niwa-labs/niwa/script";
import { schemas } from "../schemas.ts";

declare const z: ScriptApi["z"];
declare const workflow: ScriptApi["workflow"];
declare const record: ScriptApi["record"];

const text = z.string().min(1);
const { DevBrief, DevExecutor: executor, DevResult: output } = schemas(z);
type DevResult = import("zod").z.output<typeof output>;
const answer = z.strictObject({
  status: z.enum(["done", "blocked"]), summary: text, evidence: z.array(text).max(32),
});
const StepOp = z.enum([
  "plan", "capture", "session.start", "session.ask", "session.end",
  "check", "team", "status", "child", "result", "supply", "verify",
]);
type StepOp = import("zod").z.output<typeof StepOp>;
const StepRequest = record("step", z.strictObject({
  ref: text,
  nonce: text,
  step: text,
  op: StepOp,
  phase: z.enum(["before", "after"]).optional(),
  revision: text.optional(),
  index: z.number().int().nonnegative().optional(),
  session: text.optional(),
  mission: text.optional(),
}));

interface Plan {
  brief: string;
  checks: number;
  supply?: { attempts: number; pollMs: number };
}
interface Snapshot {
  id: string;
  title: string;
  width: number;
  height: number;
  theme: "light" | "dark";
  phase: "before" | "after";
  hash: string;
  png: string;
}

export default workflow({
  name: "dev-start",
  description: "Start development and check the agreed result",
  input: z.strictObject({
    ref: text, executor, reason: text, policy: text,
    task: DevBrief,
  }),
  output,
  uses: ["niwa.records.read"],
  emits: [StepRequest],
  phases: [
    { title: "Route", detail: "Check the task and approved project binding" },
    { title: "Execute", detail: "Run one executor for this checkout" },
    { title: "Verify", detail: "Check completion and evidence" },
    { title: "Deliver", detail: "Confirm the requested outcome" },
  ],
}, async ({ ref, task, executor }, niwa): Promise<DevResult> => {
  const nonce = Math.floor((await niwa.random({ key: "nonce" })) * 4503599627370496).toString(16).padStart(13, "0");
  async function runStep<T>(
    key: string,
    op: StepOp,
    extra: { phase?: "before" | "after"; revision?: string; index?: number; session?: string; mission?: string } = {},
  ): Promise<T> {
    await niwa.emit(StepRequest, { ref, nonce, step: key, op, ...extra }, { key });
    const waited = await niwa.wait("dev.step.done", { filter: { ref, nonce, step: key }, from: 0, key: key + ":wait" });
    const done = waited.data as { ok: boolean; value?: unknown; error?: string };
    if (!done.ok) throw new Error(done.error ?? "DevStart step failed");
    return done.value as T;
  }

  niwa.phase("Route");
  const plan = await runStep<Plan>("authorize", "plan");
  const before = task.visual
    ? await runStep<Snapshot>("before", "capture", { phase: "before" })
    : undefined;
  let result: DevResult;
  niwa.phase("Execute");
  if (executor === "session") {
    const readOnly = task.delivery === "research";
    const session = await runStep<{ session: string }>("engineer", "session.start");
    try {
      const response = answer.parse(await runStep("develop", "session.ask", { session: session.session }));
      niwa.phase("Verify");
      if (response.status === "blocked") return { executor, session: session.session, ...response };
      if (readOnly && !response.evidence.length)
        return { executor, status: "blocked", session: session.session, summary: "Investigation returned no sources" };
      const evidence = [...response.evidence];
      for (let index = 0; index < plan.checks; index++) {
        const check = await runStep<{ passed: boolean; record: string; summary: string }>("test-" + index, "check", { index });
        evidence.push(check.record);
        if (!check.passed) return { executor, status: "failed", summary: check.summary, session: session.session, evidence };
      }
      result = { executor, status: "done", summary: response.summary, evidence, session: session.session,
        receipt: readOnly ? "session:" + session.session : evidence[evidence.length - 1]! };
    } finally { await runStep("close", "session.end", { session: session.session }); }
  } else if (executor === "swarm") {
    const team = await runStep<{ blocked?: string; mission?: string; open_board?: string }>("team", "team");
    if (team.blocked || !team.mission || !team.open_board)
      return { executor, status: "blocked", summary: team.blocked ?? "Team unavailable" };
    const { mission, open_board } = team;
    const closed = await niwa.wait.any("closed", [{ kind: "event", type: "swarm.closed", filter: { mission }, after: 0 }]);
    niwa.phase("Verify");
    const final = await runStep<{ state: string; summary?: string }>("confirm-close", "status", { mission });
    const data = closed.data as { outcome: string; receiptRef: string };
    if (data.outcome !== "completed" || final.state !== "completed" || !data.receiptRef)
      return { executor, status: "failed", mission, summary: "Team ended " + data.outcome, evidence: [open_board] };
    result = { executor, status: "done", mission, receipt: data.receiptRef,
      summary: final.summary ?? "Team completed", evidence: [open_board, data.receiptRef] };
  } else {
    const { run } = await runStep<{ run: string }>("start-child", "child");
    await niwa.wait("workflow.run.finished", { filter: { run }, from: 0, key: "child-finished" });
    niwa.phase("Verify");
    result = await runStep<DevResult>("verify-child", "result");
    if (result.status !== "done") return result;
  }
  if (before) {
    const after = await runStep<Snapshot>("after", "capture", {
      phase: "after", ...(result.revision ? { revision: result.revision } : {}),
    });
    if (before.id !== task.visual || after.id !== before.id || before.theme !== after.theme ||
        before.width !== after.width || before.height !== after.height)
      throw new Error("Visual scenario changed between checks");
    result.visual = { scenario: before.id, title: before.title, width: before.width, height: before.height,
      theme: before.theme, before: before.hash, after: after.hash };
    if (before.hash === after.hash) return { ...result, status: "blocked", receipt: undefined,
      summary: "The requested visual change is not visible in the approved scenario" };
  }
  niwa.phase("Deliver");
  if (!plan.supply) return result;
  if (!result.revision) return { executor, status: "blocked", summary: "No verified revision for delivery", child: result.child };
  const { reference } = await runStep<{ reference: string }>("deliver", "supply");
  const evidence = [...(result.evidence ?? []), reference];
  for (let i = 0; i < plan.supply.attempts; i++) {
    if (i) await niwa.sleep("wait-delivery-" + i, plan.supply.pollMs);
    const proof = await runStep<{ status: "pending" | "verified" | "failed"; summary: string; receipt?: string; revision?: string }>(
      "verify-delivery-" + i, "verify",
    );
    if (proof.status === "verified" && proof.receipt) return { ...result, summary: proof.summary,
      receipt: proof.receipt, revision: proof.revision, evidence: [...evidence, proof.receipt] };
    if (proof.status === "failed") return { ...result, status: "failed", summary: proof.summary, receipt: undefined, evidence };
  }
  return { ...result, status: "blocked", summary: "Delivery confirmation still pending", receipt: undefined, evidence };
});
