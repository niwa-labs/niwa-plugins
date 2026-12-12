const AgentReview = z.object({
  verdict: z.enum(["approve", "changes", "comment"]),
  summary: z.string().min(1),
  highlights: z.array(z.string()).default([]),
});

const ReviewOutput = z.object({
  repo: z.object({ host: z.string().min(1), path: z.string().min(1) }),
  number: z.number().int().positive(),
  title: z.string(),
  branch: z.string(),
  base: z.string(),
  checks: z.enum(["none", "pending", "green", "red"]),
  verdict: z.enum(["approve", "changes", "comment"]),
  summary: z.string().min(1),
  highlights: z.array(z.string()),
  reviewedAt: z.number().int().nonnegative(),
});

export default workflow(
  {
    name: "pr-review",
    description: "Review a pull request and return a structured verdict",
    phases: [
      { title: "Inspect", detail: "Read live PR metadata and CI checks from forge" },
      { title: "Review", detail: "Ask an agent for a structured review verdict" },
    ],
    input: z.object({
      repo: z.object({
        host: z.string().min(1),
        path: z.string().min(1),
      }),
      number: z.number().int().positive(),
      focus: z.string().optional(),
    }),
    output: ReviewOutput,
    uses: ["forge.pr.read", "forge.checks.read", "session.start.*"],
  },
  async ({ repo, number, focus }) => {
    phase("Inspect");
    const targetRepo = { host: repo.host, path: repo.path };
    const pr = await niwa.forge.pr.read({ repo: targetRepo, number }, { label: "read-pr" });
    const checks = await niwa.forge.checks.read({ repo: targetRepo, number }, { label: "read-checks" });
    log(`Loaded PR #${String(number)}: ${pr.title} (${pr.branch} -> ${pr.base}, checks: ${checks.state})`);

    phase("Review");
    const prompt = [
      `Review pull request #${String(number)} in ${targetRepo.host}/${targetRepo.path}.`,
      `Title: ${pr.title}`,
      `Branches: ${pr.branch} -> ${pr.base} (head ${pr.head})`,
      `State: ${pr.state}${pr.draft ? " (draft)" : ""}`,
      `CI checks: ${checks.state}`,
      ...(pr.author ? [`Author: ${pr.author}`] : []),
      ...(focus && focus.trim() !== "" ? [`Requested focus: ${focus.trim()}`] : []),
      "",
      'Return a verdict ("approve", "changes", or "comment"), a concise summary, and key highlights.',
    ].join("\n");

    const review = await ask({ schema: AgentReview, label: "agent-review" }, prompt);
    const reviewedAt = await now({ label: "reviewed-at" });

    return {
      repo: targetRepo,
      number,
      title: pr.title,
      branch: pr.branch,
      base: pr.base,
      checks: checks.state,
      verdict: review.verdict,
      summary: review.summary,
      highlights: review.highlights,
      reviewedAt,
    };
  },
);
