// Deterministic built-in Swarm supervisor workflow (`swarm-supervisor`).
//
// Owns command ordering, bounded parallel dispatch across disjoint members, persistent isolated
// session lifecycle (`prompt: ""`, `context: "isolated"`), non-blocking `session.turn-submit`
// (zero Swarm-owned retry or quota logic!), and clean `continueAsNew` rotation every 512 commands
// or 2 MiB of replay input.

import type { ScriptApi, WaitAnySource } from "@niwa-labs/niwa/script";

declare const workflow: ScriptApi["workflow"];
declare const z: ScriptApi["z"];

const SupervisorInput = z.object({
  mission: z.string().min(1),
  epoch: z.number().int().positive(),
  rootPin: z
    .object({
      id: z.string().min(1),
      rev: z.number().int().positive(),
    })
    .optional(),
  profileId: z.string().min(1).optional(),
  policyHash: z.string().min(1).optional(),
});

interface ModelSpecPayload {
  harness: string;
  model: string;
  effort?: string;
  sessionProfile?: string;
  mode?: "ask" | "auto" | "full";
  vendor?: string;
  options?: Record<string, unknown>;
}

interface DrainedCommand {
  id: string;
  kind: string;
  member: string | null;
  gen: number | null;
  fence: number;
  payload: Record<string, unknown>;
  operationKey: string;
}

interface DrainBatch {
  mission: string;
  epoch: number;
  rev: number;
  journalSeq: number;
  commands: DrainedCommand[];
  terminal: boolean;
  summaryRef?: string | null;
  rotate: boolean;
  more: boolean;
  nextDue?: number | null;
  requests: string[];
}

export default workflow(
  {
    name: "swarm-supervisor",
    description: "Deterministic supervisor for one independent Swarm mission",
    input: SupervisorInput,
    output: z.object({
      mission: z.string(),
      summaryRef: z.string().nullable().optional(),
    }),
    uses: [
      "niwa.records.read",
      "box.harness",
      "session.overview",
      "session.start",
      "session.turn-submit",
      "session.operation.get",
      "session.operation.cancel",
      "session.end",
      "session.interrupt",
      "git.root.resolve",
      "git.worktree.create",
      "git.worktree.get",
      "git.worktree.remove",
      "git.worktree.pin",
      "git.worktree.unpin",
      "git.worktree.cleanup",
      "request.create",
      "request.cancel",
      "swarm.bind",
      "swarm.bind-session",
      "swarm.drain",
      "swarm.ack",
      "swarm.checkpoint",
      "swarm.tick",
      "swarm.status",
      "swarm.snapshot",
      "swarm.read",
      "swarm.post",
      "swarm.wait",
      "swarm.thread",
      "swarm.models",
      "swarm.plan.get",
      "swarm.plan.patch",
      "swarm.work.report",
      "swarm.decision",
      "swarm.artifact.read",
      "swarm.artifact.import",
      "swarm.edit",
      "swarm.add",
      "swarm.model",
      "swarm.kill",
      "swarm.build",
      "swarm.reverse.answer",
      "swarm.land",
      "swarm.finish",
    ],
  },
  async (input, niwa) => {
    const { mission, epoch } = input;

    await niwa.call(
      "swarm.bind",
      {
        mission,
        epoch,
        ...(input.rootPin === undefined ? {} : { rootPin: input.rootPin }),
        ...(input.policyHash === undefined ? {} : { policyHash: input.policyHash }),
      },
      { key: `bind-${epoch}` },
    );

    const resolveStartMode = async (
      spec: ModelSpecPayload,
      key: string,
    ): Promise<"ask" | "auto" | "full" | undefined> => {
      if (spec.mode !== undefined) return spec.mode;
      try {
        const overview = (await niwa.call("session.overview", {}, { key })) as {
          harnesses?: Array<{ name: string; control?: { modes?: string[] } }>;
          profiles?: Array<{ name: string; harness: string }>;
        };
        const targetHarness =
          (spec.sessionProfile && overview.profiles?.find((pr) => pr.name === spec.sessionProfile)?.harness) ||
          spec.harness;
        const harness = overview.harnesses?.find((h) => h.name === targetHarness);
        return harness?.control?.modes?.includes("full") ? "full" : undefined;
      } catch {
        return undefined;
      }
    };

    for (let iter = 0; ; iter += 1) {
      const batch = (await niwa.call(
        "swarm.drain",
        { mission, epoch, limit: 32, batch: `drain-${epoch}-${iter}` },
        { key: `drain-${epoch}-${iter}` },
      )) as DrainBatch;

      if (batch.commands.length > 0) {
        // Bounded parallel scope (max 8 concurrent disjoint short actions; never awaits provider completion!)
        await niwa.parallel(
          batch.commands.map((cmd) => async () => {
            const baseKey = `cmd-${cmd.id}-f${cmd.fence}`;
            let unboundSession: string | undefined;
            try {
              let result: Record<string, unknown> = {};

              if (cmd.kind === "provision") {
                const p = cmd.payload as {
                  memberName: string;
                  role: string;
                  model: ModelSpecPayload;
                  briefText: string;
                  startKey: string;
                  workspaceMode: string;
                  missionWorkspaceMode?: string;
                  reuseWorkspace?: boolean;
                  treeId?: string;
                  oldSession?: string;
                  oldSessionReason?: string;
                  recovered?: boolean;
                  cwd?: string;
                  visibleActions?: string[];
                  holder?: string;
                  repo?: string;
                  base?: string;
                };

                let cwd = p.cwd;
                let treeId: string | undefined = p.treeId;
                if (
                  !p.reuseWorkspace &&
                  (p.workspaceMode === "branch" || p.workspaceMode === "share") &&
                  p.repo !== undefined
                ) {
                  const wt = (await niwa.call(
                    "git.worktree.create",
                    {
                      repo: p.repo,
                      ...(p.base ? { base: p.base } : {}),
                      description: `swarm ${mission} ${p.memberName}`.slice(0, 60),
                      includeSandbox: true,
                      ...(p.holder ? { holder: p.holder } : {}),
                    },
                    { key: `${baseKey}-wt` },
                  )) as { id: string; path: string };
                  cwd = wt.path;
                  treeId = wt.id;
                }

                if (p.oldSession !== undefined) {
                  try {
                    await niwa.call(
                      "session.end",
                      { session: p.oldSession, reason: p.oldSessionReason ?? "zero-turn-session-evicted" },
                      { key: `${baseKey}-end-old` },
                    );
                  } catch {
                    // Dead or already-evicted session cleanup is best-effort.
                  }
                }

                // Idle-open persistent isolated session (prompt: "", context: "isolated", persistent: true)
                // `session.start` forbids combining `profile` with `model`, `effort`, or harness option
                // blocks; use `profile` only when the catalog specifies one without explicit effort or
                // harness options.
                // Boxed Swarm sessions default to `mode: "full"` when supported by the harness while
                // keeping the host OS sandbox strictly active (never disabling `box`).
                const hasOptions = p.model.options !== undefined && Object.keys(p.model.options).length > 0;
                const useProfile = p.model.sessionProfile !== undefined && p.model.effort === undefined && !hasOptions;
                const mode = await resolveStartMode(p.model, `${baseKey}-mode`);
                const started = (await niwa.call(
                  "session.start",
                  {
                    // Harness-kind option blocks come first so they can never override core fields.
                    ...(p.model.options ?? {}),
                    ...(useProfile
                      ? { profile: p.model.sessionProfile }
                      : {
                          harness: p.model.harness,
                          ...(p.model.model === "default" ? {} : { model: p.model.model }),
                          ...(p.model.effort ? { effort: p.model.effort } : {}),
                        }),
                    ...(mode ? { mode } : {}),
                    prompt: "",
                    context: "isolated",
                    persistent: true,
                    ...(cwd ? { cwd } : {}),
                    ...(p.visibleActions ? { visible: { actions: p.visibleActions } } : {}),
                    operation: p.startKey,
                  },
                  { key: `${baseKey}-start` },
                )) as { session: string; ref?: string; mark?: string };

                // No model turn can race ahead of the session principal and generation binding.
                unboundSession = started.session;
                await niwa.call("swarm.bind-session", {
                  mission, epoch, id: cmd.id, fence: cmd.fence, session: started.session,
                  ...(treeId ? { treeId, cwd } : {}),
                }, { key: `${baseKey}-bind-session` });
                unboundSession = undefined;

                const isBranchMission = p.workspaceMode === "branch" || p.missionWorkspaceMode === "branch";
                const branchRules =
                  !isBranchMission
                    ? []
                    : p.role === "coordinator"
                      ? [
                          "Isolated-branch workflow: each worker edits in a dedicated local Git worktree branch and must make a local git commit (never git push or git stash) before review; verifiers inspect submitted branches from this root checkout via git diff, git show, or git archive without reading outside the repository.",
                        ]
                      : p.role === "verifier"
                        ? [
                            "Isolated-branch review rule: inspect worker commits strictly inside this repository using `git diff <base>..<commit>`, `git show <commit>`, or `git archive <commit>` (into a temporary directory inside the repo if needed, and remove it afterward), and never run `git stash`. Do not probe paths outside the repository such as `~/.niwa/worktrees/*`; workers commit locally on their branches before submitting for review.",
                          ]
                        : p.workspaceMode === "branch"
                          ? [
                              "Isolated-branch commit rule: you work in a dedicated local Git worktree branch. NEVER run `git stash` (`refs/stash` is shared across all worktrees). Before submitting for review or posting final results, create a local `git commit` on your branch (NEVER `git push` or publish) so verifiers can inspect your commit from the root checkout, and report your branch name, commit SHA, base commit, and diff digest.",
                            ]
                          : [];

                const memberPrompt = [
                  `[Niwa Swarm] mission=${mission} member=@${p.memberName} role=${p.role}${cwd ? ` cwd=${cwd}` : ""}`,
                  ...(p.role === "coordinator"
                    ? p.recovered
                      ? [
                          "RECOVERY MODE: This mission was resumed from an earlier checkpoint. Do NOT restart from scratch or duplicate existing workers or branches.",
                          "First read swarm.status, swarm.plan.get, and swarm.read to inspect accepted nodes, board history, and surviving stopped workers with retained worktrees.",
                          "Mention any stopped worker (@name) via swarm.post to automatically revive them in their existing worktree; add new workers only if genuinely needed.",
                          "Handle worker reverse requests with swarm.reverse.answer, verify deliverables and independent review, and call swarm.finish when all required goals are satisfied.",
                          "When waiting for replies use swarm.wait and end your turn. The board wakes you on a mention.",
                        ]
                      : [
                          "You are the mission coordinator. Start now. Do not wait for the owner to join or select a team.",
                          "Read swarm.status and swarm.plan.get. Turn the goal into verifiable work in swarm.plan.patch.",
                          "Choose the smallest suitable team. Use swarm.add for workers and independent reviewers, with clear briefs, ownership and acceptance criteria.",
                          "Use swarm.post to coordinate and publish progress, results and blockers. Use swarm.decision for a required owner decision.",
                          "Handle worker reverse requests with swarm.reverse.answer: deny unnecessary out-of-workspace permissions, answer spec/plan questions, keep workers inside owned paths, and use swarm.decision only when owner approval is truly required.",
                          "Verify deliverables, independent review and evidence. Call swarm.finish with the current planRev, concise owner-facing summary, summaryRef and evidence when the goal is satisfied.",
                          "When waiting for replies use swarm.wait and end your turn. The board wakes you on a mention.",
                        ]
                    : [
                        ...(p.recovered
                          ? [
                              "RECOVERY MODE: Your previous session stopped and you are continuing in the same workspace. Inspect git status / git log and read swarm.read before acting; do not redo already committed or accepted work.",
                            ]
                          : []),
                        `Use Niwa MCP \`swarm.post\` (mission="${mission}", unique key, body starting with "@coordinator") to report progress, blockers, and final results (branch name, commit SHA, checks run).`,
                        "Read board updates via swarm.read and park via swarm.wait if waiting on others.",
                      ]),
                  ...branchRules,
                  "",
                  p.briefText,
                ].join("\n");

                // Submit initial brief via non-blocking session.turn-submit (zero Swarm retry logic!)
                const submitted = (await niwa.call(
                  "session.turn-submit",
                  {
                    session: started.session,
                    operation: `${cmd.operationKey}:brief`,
                    message: memberPrompt,
                  },
                  { key: `${baseKey}-submit` },
                )) as { handle: { session: string; operation: string; turn?: number } };

                result = {
                  session: started.session,
                  ...(started.ref ? { ref: started.ref } : {}),
                  ...(started.mark ? { mark: started.mark } : {}),
                  ...(treeId ? { treeId, cwd } : {}),
                  handle: submitted.handle,
                };
              } else if (cmd.kind === "wake" || cmd.kind === "steer") {
                const p = cmd.payload as {
                  session?: string;
                  message?: string;
                  wakeOp?: string;
                  body?: string;
                  seqs?: number[];
                };
                if (p.session !== undefined) {
                  const seqHint =
                    Array.isArray(p.seqs) && p.seqs.length > 0
                      ? ` (${p.seqs.map((s) => `#${s}`).join(", ")})`
                      : "";
                  const submitted = (await niwa.call(
                    "session.turn-submit",
                    {
                      session: p.session,
                      operation: p.wakeOp ?? cmd.operationKey,
                      message: p.message ?? p.body ??
                        `[Niwa Swarm] mission=${mission}: new board messages${seqHint} for you. Read swarm.read now and continue the mission.`,
                    },
                    { key: `${baseKey}-submit` },
                  )) as { handle: { session: string; operation: string; turn?: number } };
                  result = { handle: submitted.handle };
                }
              } else if (cmd.kind === "interrupt") {
                const p = cmd.payload as { session?: string };
                if (p.session !== undefined) {
                  await niwa.call("session.interrupt", { session: p.session }, { key: `${baseKey}-int` });
                  result = { interrupted: true };
                }
              } else if (cmd.kind === "kill") {
                const p = cmd.payload as { session?: string; reason?: string };
                if (p.session !== undefined) {
                  await niwa.call(
                    "session.end",
                    { session: p.session, reason: p.reason ?? "killed" },
                    { key: `${baseKey}-end` },
                  );
                }
                result = { killed: true };
              } else if (cmd.kind === "decision") {
                const p = cmd.payload as {
                  decisionId: string;
                  question: string;
                  choices: Array<{ id: string; label: string; description?: string }>;
                  deadline?: number;
                };
                const created = (await niwa.call(
                  "request.create",
                  {
                    to: { kind: "owner" },
                    answerPolicy: "owner-only",
                    question: `swarm.decision.${p.decisionId}`,
                    input: {
                      kind: "choice",
                      title: p.question,
                      options: p.choices,
                    },
                    ...(p.deadline !== undefined ? { deadline: p.deadline } : {}),
                  },
                  { key: `${baseKey}-req` },
                )) as { id: string };
                result = { request: created.id };
              } else if (cmd.kind === "switch-model") {
                const p = cmd.payload as {
                  oldSession?: string;
                  to: ModelSpecPayload;
                  startKey: string;
                  cwd?: string;
                  visibleActions?: string[];
                };
                const useProfile = p.to.sessionProfile !== undefined && p.to.effort === undefined;
                const mode = await resolveStartMode(p.to, `${baseKey}-mode`);
                const started = (await niwa.call(
                  "session.start",
                  {
                    // Harness-kind option blocks come first so they can never override core fields.
                    ...(p.to.options ?? {}),
                    ...(useProfile
                      ? { profile: p.to.sessionProfile }
                      : {
                          harness: p.to.harness,
                          ...(p.to.model === "default" ? {} : { model: p.to.model }),
                          ...(p.to.effort ? { effort: p.to.effort } : {}),
                        }),
                    ...(mode ? { mode } : {}),
                    prompt: "",
                    context: "isolated",
                    persistent: true,
                    ...(p.cwd ? { cwd: p.cwd } : {}),
                    ...(p.visibleActions ? { visible: { actions: p.visibleActions } } : {}),
                    operation: p.startKey,
                  },
                  { key: `${baseKey}-start` },
                )) as { session: string; ref?: string; mark?: string };
                if (p.oldSession !== undefined) {
                  try {
                    await niwa.call(
                      "session.end",
                      { session: p.oldSession, reason: "generation-switched" },
                      { key: `${baseKey}-end-old` },
                    );
                  } catch {
                    // Already-ended session cleanup is best-effort.
                  }
                }
                result = {
                  session: started.session,
                  ...(started.ref ? { ref: started.ref } : {}),
                  ...(started.mark ? { mark: started.mark } : {}),
                };
              }

              await niwa.call(
                "swarm.ack",
                {
                  mission,
                  epoch,
                  id: cmd.id,
                  fence: cmd.fence,
                  status: "acknowledged",
                  result,
                },
                { key: `${baseKey}-ack` },
              );
            } catch (err) {
              let message = err instanceof Error ? err.message : String(err);
              if (unboundSession) {
                try {
                  await niwa.call("session.end", {
                    session: unboundSession, reason: "Swarm provision binding failed",
                  }, { key: `${baseKey}-end-unbound` });
                } catch (cleanupError) {
                  message += `; closing ${unboundSession} failed: ${String(cleanupError)}`;
                }
              }
              await niwa.call(
                "swarm.ack",
                {
                  mission,
                  epoch,
                  id: cmd.id,
                  fence: cmd.fence,
                  status: "failed",
                  error: message.slice(0, 900),
                },
                { key: `${baseKey}-ack-err` },
              );
            }
          }),
          { concurrency: 8 },
        );
      }

      if (batch.terminal && batch.commands.length === 0) {
        return { mission, summaryRef: batch.summaryRef ?? null };
      }

      if (batch.rotate && batch.commands.length === 0) {
        const next = (await niwa.call(
          "swarm.checkpoint",
          { mission, epoch },
          { key: `checkpoint-${epoch}` },
        )) as {
          mission: string;
          epoch: number;
          rootPin: { id: string; rev: number };
          profileId: string;
          policyHash: string;
        };
        return await niwa.continueAsNew(next, { label: `swarm ${mission} epoch ${next.epoch}` });
      }

      if (batch.more || batch.commands.length > 0) continue;

      const sources: WaitAnySource[] = [
        {
          kind: "event",
          type: "swarm.changed",
          filter: { mission, actionable: true },
          after: batch.journalSeq,
          tag: "changed",
        },
      ];
      if (typeof batch.nextDue === "number") {
        sources.push({ kind: "timer", at: batch.nextDue, tag: "tick" });
      }
      for (const reqId of batch.requests) {
        sources.push({ kind: "request", id: reqId, tag: `req:${reqId}` });
      }

      const winner = await niwa.wait.any(`wait-${epoch}-${iter}`, sources);
      if (winner.tag === "tick" && typeof batch.nextDue === "number") {
        await niwa.call(
          "swarm.tick",
          { mission, epoch, due: batch.nextDue },
          { key: `tick-${epoch}-${iter}` },
        );
      }
    }
  },
);
