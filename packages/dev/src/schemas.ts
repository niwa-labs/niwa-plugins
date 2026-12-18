import type { ScriptApi } from "@niwa-labs/niwa/script";

/** Shared by the agent-facing action and the stored workflow, using the sandbox's own zod. */
export function schemas(z: ScriptApi["z"]) {
  const text = z.string().trim().min(1);
  const notes = z.array(text.max(1200)).max(32);
  const key = text.max(160);
  const Delivery = z.enum(["research", "local", "pr", "merge", "release", "deploy"]);
  const DevBrief = z.strictObject({
    request: text.max(12000).describe("Agreed outcome. Keep exact decisions, omit chat history."),
    title: text.max(120).regex(/^[^\r\n]+$/).optional().describe("Short, safe label for personal tracking. No sources or private data."),
    badge: text.max(18).regex(/^[^\r\n]+$/).optional().describe("Ultra-short 1-2 word badge (<=18 chars, e.g. 'Continuity', 'Replay') for status bars and compact UI slots."),
    cwd: text.describe("Absolute checkout path."),
    key: key.optional().describe("Reuse only for an identical retry."),
    kind: z.enum(["feature","bug-fix","refactor","research","procedure"]).optional(),
    complexity: z.enum(["trivial", "standard", "hard"]).optional(),
    risk: z.enum(["low", "medium", "high"]).optional().describe("Impact of an incorrect change."),
    budget: z.enum(["small", "medium", "large"]).optional(),
    parallelism: z.enum(["single", "independent", "coordinated"]).optional().describe("Do separate work areas change each other's plans?"),
    scope: z.enum(["bounded", "evolving", "unknown"]).optional(),
    delivery: Delivery.optional().describe("Stop at this outcome. Default local, or research for a question."),
    target: text.max(300).optional().describe("Authorized delivery environment or target."),
    repositories: z.array(text).max(24).optional().describe("Additional approved checkout paths."),
    independentReview: z.boolean().optional(),
    visual: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/).optional().describe("Approved UI scenario for a before/after check."),
    constraints: notes.optional(),
    acceptance: notes.optional(),
    refs: notes.optional().describe("Source links or stable artifact references."),
  });
  const DevExecutor = z.enum(["session", "pstack", "swarm", "workflow"]);
  const DevResult = z.strictObject({
    status: z.enum(["done", "blocked", "failed"]),
    executor: DevExecutor,
    summary: text,
    receipt: text.optional(),
    evidence: z.array(text).optional(),
    visual: z.strictObject({
      scenario: text, title: text, width: z.int().positive(), height: z.int().positive(), theme: z.enum(["light","dark"]),
      before: z.string().regex(/^[a-f0-9]{64}$/), after: z.string().regex(/^[a-f0-9]{64}$/),
    }).optional(),
    revision: text.optional(),
    pr: text.optional(),
    session: text.optional(),
    child: text.optional(),
    mission: text.optional(),
  });
  return { Delivery, DevBrief, DevExecutor, DevResult };
}
