// Deterministic built-in Swarm supervisor workflow (`swarm-supervisor`).
//
// Owns command ordering, bounded parallel dispatch across disjoint members, persistent isolated
// session lifecycle (`prompt: ""`, `context: "isolated"`), non-blocking `session.turn-submit`
// (zero Swarm-owned retry or quota logic!), and clean `continueAsNew` rotation every 512 commands
// or 2 MiB of replay input.

import type { ScriptApi, WaitAnySource } from "@niwa-labs/niwa/script";

import { escapeUntrustedTags } from "../untrusted.ts";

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
      "swarm.channel",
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

    // Verifier, monitor, narrator, and survey (read-only audit scout) roles run in a read-only box
    // and, when the selected harness supports it, with mutating harness tools disabled.
    const READ_ONLY_ROLES = new Set(["verifier", "monitor", "narrator", "survey"]);
    const READ_ONLY_HARNESS_TOOLS = [
      "Bash",
      "bash",
      "shell",
      "Edit",
      "edit",
      "Write",
      "write",
      "MultiEdit",
      "NotebookEdit",
      "apply_patch",
      "Task",
      "TodoWrite",
    ];
    const disabledToolsForHarness = (
      kind: string | undefined,
      name: string | undefined,
    ): string[] | undefined => {
      // A present kind is authoritative; the installation id is only a fallback for old hosts.
      const target = (kind !== undefined && kind.trim() !== "" ? kind : name)?.trim().toLowerCase();
      if (target === undefined || target === "") return undefined;
      const is = (...prefixes: string[]): boolean =>
        prefixes.some((prefix) => target === prefix || target.startsWith(`${prefix}-`) || target.startsWith(`${prefix}_`));
      if (is("codex")) return ["shell", "web_search"];
      if (is("zcode", "claude-code", "claude-sdk", "claude", "pi")) return [...READ_ONLY_HARNESS_TOOLS];
      return undefined;
    };
    const resolveLaunchSupport = async (
      spec: ModelSpecPayload,
      key: string,
      readOnly: boolean,
    ): Promise<{ mode?: "ask" | "auto" | "full"; disabledTools?: string[] }> => {
      if (!readOnly && spec.mode !== undefined) return { mode: spec.mode };
      try {
        const overview = (await niwa.call("session.overview", {}, { key })) as {
          harnesses?: Array<{
            name: string;
            kind?: string;
            control?: { modes?: string[]; disabledTools?: boolean };
          }>;
          profiles?: Array<{ name: string; harness: string }>;
        };
        const targetHarness =
          (spec.sessionProfile && overview.profiles?.find((pr) => pr.name === spec.sessionProfile)?.harness) ||
          spec.harness;
        const harness = overview.harnesses?.find((h) => h.name === targetHarness);
        const mode = spec.mode ?? (harness?.control?.modes?.includes("full") ? "full" as const : undefined);
        if (!readOnly) return { ...(mode ? { mode } : {}) };
        const advertised = (harness?.control as { disabledTools?: boolean } | undefined)?.disabledTools;
        const specific = disabledToolsForHarness(harness?.kind, targetHarness);
        const disabledTools =
          advertised === false
            ? undefined
            : specific ?? (advertised === true ? [...READ_ONLY_HARNESS_TOOLS] : undefined);
        return {
          ...(mode ? { mode } : {}),
          ...(disabledTools ? { disabledTools } : {}),
        };
      } catch {
        const fallback = readOnly ? disabledToolsForHarness(undefined, spec.harness) : undefined;
        return {
          ...(spec.mode ? { mode: spec.mode } : {}),
          ...(fallback ? { disabledTools: fallback } : {}),
        };
      }
    };

    const loadWarmContext = async (
      bundleRef: string | null | undefined,
      key: string,
    ): Promise<string> => {
      if (!bundleRef) return "";
      try {
        const chunk = (await niwa.call(
          "swarm.artifact.read",
          { mission, ref: bundleRef, maxBytes: 24 * 1024 },
          { key },
        )) as { text?: string; nextOffset?: number };
        if (typeof chunk.text !== "string" || chunk.text.trim().length === 0) return "";
        let parsed: Record<string, unknown> | undefined;
        try {
          const raw = JSON.parse(chunk.text) as unknown;
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            parsed = raw as Record<string, unknown>;
          }
        } catch {
          // Plain-text or truncated payload fallback below.
        }
        if (!parsed) {
          return escapeUntrustedTags(`[Warm Context Handoff] ref=${bundleRef}\n${chunk.text.slice(0, 2000).trim()}`);
        }

        const lines: string[] = [];
        const srcMember = typeof parsed.sourceMember === "string" ? parsed.sourceMember : "unknown";
        const srcGen = typeof parsed.sourceGeneration === "number" ? ` g${parsed.sourceGeneration}` : "";
        const srcRole = typeof parsed.sourceRole === "string" ? ` (${parsed.sourceRole})` : "";
        const srcModelObj = parsed.sourceModel as { harness?: unknown; model?: unknown } | undefined;
        const srcModel =
          srcModelObj && typeof srcModelObj.harness === "string" && typeof srcModelObj.model === "string"
            ? ` model=${srcModelObj.harness}/${srcModelObj.model}`
            : "";
        const mode = parsed.forFork === true ? "fork" : "model-switch";
        lines.push(`[Warm Context Handoff] (${mode}) from @${srcMember}${srcGen}${srcRole}${srcModel} ref=${bundleRef}`);

        const ownedPaths = Array.isArray(parsed.ownedPaths)
          ? parsed.ownedPaths.filter((x): x is string => typeof x === "string")
          : [];
        if (ownedPaths.length > 0) {
          lines.push(`Owned paths: ${ownedPaths.slice(0, 16).join(", ")}`);
        }

        const assignedNodes = Array.isArray(parsed.assignedNodes)
          ? (parsed.assignedNodes as Array<{ id?: string; title?: string; state?: string }>)
          : [];
        if (assignedNodes.length > 0) {
          lines.push(
            `Assigned nodes: ${assignedNodes
              .slice(0, 12)
              .map((n) => `${n.id ?? "?"} [${n.state ?? "?"}] ${(n.title ?? "").slice(0, 80)}`)
              .join("; ")}`,
          );
        }

        const workSummary = Array.isArray(parsed.workSummary)
          ? (parsed.workSummary as Array<{ id?: string; state?: string; owner?: string | null }>)
          : [];
        if (workSummary.length > 0) {
          lines.push(
            `Work state: ${workSummary
              .slice(0, 12)
              .map((n) => `${n.id ?? "?"}=${n.state ?? "?"}${n.owner ? `(@${n.owner})` : ""}`)
              .join(", ")}`,
          );
        }

        const decisions = Array.isArray(parsed.decisions)
          ? (parsed.decisions as Array<{ id?: string; state?: string; question?: string; answer?: string }>)
          : [];
        if (decisions.length > 0) {
          lines.push(
            `Decisions: ${decisions
              .slice(0, 8)
              .map(
                (d) =>
                  `${d.id ?? "?"} [${d.state ?? "?"}] ${(d.question ?? "").slice(0, 80)}${
                    d.answer ? ` -> ${d.answer.slice(0, 60)}` : ""
                  }`,
              )
              .join("; ")}`,
          );
        }

        const history = Array.isArray(parsed.visibleHistory)
          ? (parsed.visibleHistory as Array<{ seq?: number; channel?: string; author?: string; preview?: string }>)
          : [];
        if (history.length > 0) {
          lines.push("Recent board posts:");
          for (const h of history.slice(-12)) {
            const ch = h.channel && h.channel !== "main" ? `#${h.channel} ` : "";
            const preview = (h.preview ?? "").replace(/\s+/g, " ").slice(0, 140);
            lines.push(`- #${h.seq ?? "?"} ${ch}${h.author ?? "?"}: ${preview}`);
          }
        }

        if (chunk.nextOffset !== undefined) {
          lines.push(`(truncated; use swarm.artifact.read ref=${bundleRef} offset=${chunk.nextOffset})`);
        }
        return escapeUntrustedTags(lines.join("\n")).slice(0, 4000);
      } catch {
        return "";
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
            let alreadyAcked = false;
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
                  bundleRef?: string | null;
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
                const readOnly = READ_ONLY_ROLES.has(p.role) || input.profileId === "review-audit";
                const support = await resolveLaunchSupport(p.model, `${baseKey}-mode`, readOnly);
                const mode = support.mode;
                const visiblePayload =
                  p.visibleActions !== undefined || support.disabledTools !== undefined
                    ? {
                        ...(p.visibleActions ? { actions: p.visibleActions } : {}),
                        ...(support.disabledTools ? { disabledTools: support.disabledTools } : {}),
                      }
                    : undefined;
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
                    ...(readOnly ? { box: { only: [{ read: "." }] } } : {}),
                    prompt: "",
                    context: "isolated",
                    persistent: true,
                    ...(cwd ? { cwd } : {}),
                    ...(visiblePayload ? { visible: visiblePayload } : {}),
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

                const warmContext = await loadWarmContext(p.bundleRef, `${baseKey}-bundle`);
                const recoveryNote = p.recovered
                  ? p.role === "coordinator"
                    ? "RECOVERY MODE: Resumed from checkpoint. Check swarm.status, swarm.plan.get, and swarm.read before acting; mention stopped workers to revive them."
                    : "RECOVERY MODE: Resumed in the same workspace. Check git status/log and swarm.read before acting; do not redo committed work."
                  : "";
                const memberPrompt = escapeUntrustedTags([
                  `[Niwa Swarm] mission=${mission} member=@${p.memberName} role=${p.role}${cwd ? ` cwd=${cwd}` : ""}`,
                  ...(recoveryNote ? [recoveryNote] : []),
                  ...(warmContext ? ["", warmContext] : []),
                  "",
                  p.briefText,
                ].join("\n"));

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
                  const wakeMessage = p.message ?? p.body ??
                    `[Niwa Swarm] mission=${mission}: new board messages${seqHint} for you. Read swarm.read now and continue the mission.`;
                  const submitted = (await niwa.call(
                    "session.turn-submit",
                    {
                      session: p.session,
                      operation: p.wakeOp ?? cmd.operationKey,
                      message: escapeUntrustedTags(wakeMessage),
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
                      title: escapeUntrustedTags(p.question),
                      options: p.choices.map((choice) => ({
                        ...choice,
                        label: escapeUntrustedTags(choice.label),
                        ...(choice.description === undefined ? {} : { description: escapeUntrustedTags(choice.description) }),
                      })),
                    },
                    ...(p.deadline !== undefined ? { deadline: p.deadline } : {}),
                  },
                  { key: `${baseKey}-req` },
                )) as { id: string };
                result = { request: created.id };
              } else if (cmd.kind === "switch-model") {
                const p = cmd.payload as {
                  memberName?: string;
                  role?: string;
                  toGen?: number;
                  oldSession?: string;
                  to: ModelSpecPayload;
                  startKey: string;
                  cwd?: string;
                  visibleActions?: string[];
                  bundleRef?: string | null;
                };
                const useProfile = p.to.sessionProfile !== undefined && p.to.effort === undefined;
                const readOnly =
                  (p.role !== undefined && READ_ONLY_ROLES.has(p.role)) || input.profileId === "review-audit";
                const support = await resolveLaunchSupport(p.to, `${baseKey}-mode`, readOnly);
                const mode = support.mode;
                const visiblePayload =
                  p.visibleActions !== undefined || support.disabledTools !== undefined
                    ? {
                        ...(p.visibleActions ? { actions: p.visibleActions } : {}),
                        ...(support.disabledTools ? { disabledTools: support.disabledTools } : {}),
                      }
                    : undefined;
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
                    ...(readOnly ? { box: { only: [{ read: "." }] } } : {}),
                    prompt: "",
                    context: "isolated",
                    persistent: true,
                    ...(p.cwd ? { cwd: p.cwd } : {}),
                    ...(visiblePayload ? { visible: visiblePayload } : {}),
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
                // Acknowledge BEFORE submitting the warm-context handoff turn so
                // `commitGenerationSwitchInTx` binds the new session to `toGen` first.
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
                alreadyAcked = true;
                if (p.bundleRef) {
                  try {
                    const warmContext = await loadWarmContext(p.bundleRef, `${baseKey}-bundle`);
                    if (warmContext) {
                      const handoffMessage = escapeUntrustedTags([
                        `[Niwa Swarm] mission=${mission}${p.memberName ? ` member=@${p.memberName}` : ""}${p.toGen ? ` gen=${p.toGen}` : ""} model-switch complete.`,
                        "",
                        warmContext,
                      ].join("\n"));
                      await niwa.call(
                        "session.turn-submit",
                        {
                          session: started.session,
                          operation: `${cmd.operationKey}:handoff`,
                          message: handoffMessage,
                        },
                        { key: `${baseKey}-handoff-submit` },
                      );
                    }
                  } catch {
                    // Best-effort warm-context delivery must not fail an already-committed generation switch.
                  }
                }
              }

              if (!alreadyAcked) {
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
              }
            } catch (err) {
              if (alreadyAcked) return;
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
