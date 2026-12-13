import { randomUUID } from "node:crypto";
import { afterEach, expect, test } from "bun:test";

import type { Board, Page, Signal, Trigger, Ws, WsDetail } from "../src/index.ts";
import type { ObservedCommitment } from "../src/index.ts";
import { closeAllContinuityHosts, createContinuityHost } from "./fixtures/harness.ts";

afterEach(closeAllContinuityHosts);

test("workstreams: single chat with two goals splits, two sessions with shared goal merge, same cwd stays distinct, manual unlink exclusion persists", async () => {
  const host = await createContinuityHost({
    continuity: {
      defaultScope: "s-ws",
      defaultConfig: { enabled: true },
    },
  });
  const t0 = host.clock.now();

  // Single chat with TWO distinct goals in the same cwd!
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "chat-multi",
      harness: "claude-code",
      scopeHint: "s-ws",
      cwd: "/work/shared-repo",
      lastMeaningfulAt: t0,
      head: 2,
      terminal: true,
      classification: { origin: "external" },
    },
    [
      { stableId: "m-1", ord: 0, role: "owner", at: t0, text: "GOAL: Migrate billing invoices to Postgres task-bill-1", complete: true },
      { stableId: "m-2", ord: 1, role: "owner", at: t0 + 1000, text: "GOAL: Fix OAuth token refresh timeout task-auth-2", complete: true },
    ],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:chat-multi:inc-1")!.metadata);
  await host.controller.tick();

  const afterSplit = await host.ownerCall<Page<Ws>>("continuity.workstream.list", { scope: "s-ws" });
  expect(afterSplit.items).toHaveLength(2);
  const billingWs = afterSplit.items.find((w) => w.title.toLowerCase().includes("billing"))!;
  const authWs = afterSplit.items.find((w) => w.title.toLowerCase().includes("oauth"))!;
  expect(billingWs).toBeDefined();
  expect(authWs).toBeDefined();
  expect(billingWs.state).toBe("provisional");

  // Second separate session in the same cwd working on `task-bill-1` converges onto billingWs and promotes provisional -> active!
  const t1 = t0 + 60_000;
  host.setClock(t1);
  host.port.putSession(
    {
      installation: "codex",
      nativeId: "chat-bill-2",
      harness: "codex",
      scopeHint: "s-ws",
      cwd: "/work/shared-repo",
      lastMeaningfulAt: t1,
      head: 1,
      terminal: true,
      classification: { origin: "external" },
    },
    [
      { stableId: "b-1", ord: 0, role: "owner", at: t1, text: "Decided: keep dual-write during billing Postgres migration task-bill-1", complete: true },
    ],
  );
  host.controller.ingestSource(host.port.sessions.get("codex:chat-bill-2:inc-1")!.metadata);
  await host.controller.tick();

  const billingDetail = await host.ownerCall<WsDetail>("continuity.workstream.get", { scope: "s-ws", id: billingWs.id });
  expect(billingDetail.state).toBe("active");
  expect(billingDetail.sessionCount).toBe(2);
  expect(billingDetail.decisions.items).toHaveLength(1);

  // Third session in SAME cwd with a DIFFERENT task stays completely separate!
  const t2 = t1 + 60_000;
  host.setClock(t2);
  host.port.putSession(
    {
      installation: "codex",
      nativeId: "chat-docs-3",
      harness: "codex",
      scopeHint: "s-ws",
      cwd: "/work/shared-repo",
      lastMeaningfulAt: t2,
      head: 1,
      terminal: true,
      classification: { origin: "external" },
    },
    [{ stableId: "d-1", ord: 0, role: "owner", at: t2, text: "GOAL: Rewrite CLI documentation guide task-docs-9", complete: true }],
  );
  host.controller.ingestSource(host.port.sessions.get("codex:chat-docs-3:inc-1")!.metadata);
  await host.controller.tick();

  const threeStreams = await host.ownerCall<Page<Ws>>("continuity.workstream.list", { scope: "s-ws" });
  expect(threeStreams.items).toHaveLength(3);

  // Manual unlink persists `excluded` disposition!
  const ptToUnlink = billingDetail.decisions.items[0]!.id;
  const unlinked = await host.ownerCall<Ws>("continuity.workstream.unlink", {
    scope: "s-ws",
    key: randomUUID(),
    id: billingWs.id,
    rev: billingDetail.rev,
    point: ptToUnlink,
  });
  const afterUnlink = await host.ownerCall<WsDetail>("continuity.workstream.get", { scope: "s-ws", id: billingWs.id });
  expect(afterUnlink.decisions.items.map((p) => p.id)).not.toContain(ptToUnlink);

  // Verify excluded disposition row exists in SQLite.
  const exclRow = host.controller.db.sqlite
    .query<{ disposition: string }, [string, string]>(
      "SELECT disposition FROM continuity_workstream_links WHERE stream_id = ? AND ref = ?",
    )
    .get(billingWs.id, ptToUnlink);
  expect(exclRow?.disposition).toBe("excluded");

  // Mark stream done -> new facts do NOT auto-reopen it!
  const doneWs = await host.ownerCall<Ws>("continuity.workstream.update", {
    scope: "s-ws",
    key: randomUUID(),
    id: billingWs.id,
    rev: unlinked.rev,
    state: "done",
  });
  expect(doneWs.state).toBe("done");

  // Portable cursor check + tampered cursor rejection (`CURSOR_STALE`)!
  const board = await host.ownerCall<Board>("continuity.overview", { scope: "s-ws", limit: 1 });
  expect(board.streams.items).toHaveLength(1);
  expect(board.streams.nextCursor).not.toBeNull();
  const page2 = await host.ownerCall<Page<Ws>>("continuity.workstream.list", {
    scope: "s-ws",
    current: true,
    limit: 1,
    cursor: board.streams.nextCursor!,
  });
  expect(page2.items).toHaveLength(1);
  expect(page2.items[0]!.id).not.toBe(board.streams.items[0]!.id);
  expect(page2.at).toBe(board.at);

  await expect(
    host.ownerCall("continuity.workstream.list", {
      scope: "s-ws",
      current: true,
      limit: 1,
      cursor: `${board.streams.nextCursor!}tampered`,
    }),
  ).rejects.toThrow(/CURSOR_STALE/);

  // Idempotency key replay & mismatch conflict (`IDEMPOTENCY`) + 64 KiB body limit (`LIMIT`)!
  const idemKey = randomUUID();
  const created1 = await host.ownerCall<Ws>("continuity.workstream.create", {
    scope: "s-ws",
    key: idemKey,
    title: "Manual stream",
    goal: "Track release checklist",
  });
  const created2 = await host.ownerCall<Ws>("continuity.workstream.create", {
    scope: "s-ws",
    key: idemKey,
    title: "Manual stream",
    goal: "Track release checklist",
  });
  expect(created2).toEqual(created1);
  await expect(
    host.ownerCall("continuity.workstream.create", {
      scope: "s-ws",
      key: idemKey,
      title: "Different title",
      goal: "Track release checklist",
    }),
  ).rejects.toThrow(/IDEMPOTENCY/);
});

test("3-valued conditional triggers (all/any, pre-existing truth, retraction clearing, snooze+restart, manual semantic UNAVAILABLE) and all 4 detectors", async () => {
  const commitments: ObservedCommitment[] = [];
  const startMs = Date.UTC(2026, 11, 5, 9, 0, 0);
  const host = await createContinuityHost({
    startMs,
    continuity: {
      defaultScope: "s-tr",
      defaultConfig: { enabled: true },
      commitmentsProvider: () => commitments,
    },
  });

  const ws = await host.ownerCall<Ws>("continuity.workstream.create", {
    scope: "s-tr",
    key: randomUUID(),
    title: "Ncode ACP Integration",
    goal: "Revisit Ncode ACP integration when transport passes local smoke",
  });

  // 1. Manual `semantic` trigger is rejected with UNAVAILABLE (Section 12.2).
  await expect(
    host.ownerCall("continuity.trigger.create", {
      scope: "s-tr",
      key: randomUUID(),
      stream: ws.id,
      intent: "When someone talks positively about ACP",
      condition: { all: [{ kind: "semantic", query: "ACP", criterion: "ACP is ready" }] },
    }),
  ).rejects.toThrow(/UNAVAILABLE/);

  // 2. Auto-extracted ambiguous condition stays `candidate` (never fires automatically!).
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "ambig-1",
      harness: "claude-code",
      scopeHint: "s-tr",
      lastMeaningfulAt: startMs,
      head: 1,
      terminal: true,
      classification: { origin: "external" },
    },
    [{ stableId: "a-1", ord: 0, role: "owner", at: startMs, text: "Когда у Ncode появится нужная версия ACP, вернёмся к интеграции", complete: true }],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:ambig-1:inc-1")!.metadata);
  await host.controller.tick();

  const candTriggers = await host.ownerCall<Page<Trigger>>("continuity.trigger.list", { scope: "s-tr", state: "candidate" });
  expect(candTriggers.items.length).toBeGreaterThanOrEqual(1);
  expect(candTriggers.items[0]!.needsConfirmation).toBe(true);
  expect(candTriggers.items[0]!.truth).toBe("unknown");

  // 3. Compound `all` typed trigger: requires BOTH verified fact AND passed artifact.
  const trigger = await host.ownerCall<Trigger>("continuity.trigger.create", {
    scope: "s-tr",
    key: randomUUID(),
    stream: ws.id,
    intent: "Revisit ACP integration on local/stable",
    condition: {
      all: [
        { kind: "fact", subject: "ncode", key: "acp.available", context: "local/stable", value: true, proof: "verified" },
        { kind: "artifact", ref: "acp-smoke:local/stable", state: "passed" },
      ],
    },
  });
  expect(trigger.state).toBe("armed");
  expect(trigger.truth).toBe("unknown");

  // Reported (non-verified) claim does NOT satisfy `proof: "verified"`!
  const t1 = startMs + 10_000;
  host.setClock(t1);
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "reported-1",
      harness: "claude-code",
      scopeHint: "s-tr",
      lastMeaningfulAt: t1,
      head: 1,
      terminal: true,
      classification: { origin: "external" },
    },
    [{ stableId: "r-1", ord: 0, role: "assistant", at: t1, text: "FACT[ncode/acp.available@local/stable]=true (reported)", complete: true }],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:reported-1:inc-1")!.metadata);
  await host.controller.tick();
  expect((await host.ownerCall<Trigger>("continuity.trigger.get", { scope: "s-tr", id: trigger.id })).state).toBe("armed");

  // Evidence on ANOTHER context/branch (`canary`) does NOT satisfy `local/stable`!
  const t2 = t1 + 10_000;
  host.setClock(t2);
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "wrong-branch",
      harness: "claude-code",
      scopeHint: "s-tr",
      lastMeaningfulAt: t2,
      head: 2,
      terminal: true,
      classification: { origin: "external" },
    },
    [
      { stableId: "wb-1", ord: 0, role: "tool", at: t2, text: "FACT[ncode/acp.available@canary]=true (verified)", complete: true },
      { stableId: "wb-2", ord: 1, role: "tool", at: t2 + 1, text: "ARTIFACT[acp-smoke:canary]=passed", complete: true },
    ],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:wrong-branch:inc-1")!.metadata);
  await host.controller.tick();
  expect((await host.ownerCall<Trigger>("continuity.trigger.get", { scope: "s-tr", id: trigger.id })).state).toBe("armed");

  // Now BOTH verified fact AND passed artifact arrive on exact `local/stable` -> trigger fires & return card appears!
  const t3 = t2 + 10_000;
  host.setClock(t3);
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "proof-session",
      harness: "claude-code",
      scopeHint: "s-tr",
      lastMeaningfulAt: t3,
      head: 2,
      terminal: true,
      classification: { origin: "external" },
    },
    [
      { stableId: "p-1", ord: 0, role: "tool", at: t3, text: "FACT[ncode/acp.available@local/stable]=true (verified)", complete: true },
      { stableId: "p-2", ord: 1, role: "tool", at: t3 + 1, text: "ARTIFACT[acp-smoke:local/stable]=passed", complete: true },
    ],
  );
  const proofSrc = host.controller.ingestSource(host.port.sessions.get("claude:proof-session:inc-1")!.metadata);
  await host.controller.tick();

  const firedTr = await host.ownerCall<Trigger>("continuity.trigger.get", { scope: "s-tr", id: trigger.id });
  expect(firedTr.state).toBe("fired");
  expect(firedTr.truth).toBe("true");
  expect(firedTr.matchRefs.length).toBeGreaterThanOrEqual(2);

  const visibleSignals = await host.ownerCall<Page<Signal>>("continuity.signal.list", { scope: "s-tr", state: "visible" });
  const returnSig = visibleSignals.items.find((s) => s.detector === "return" && s.trigger === trigger.id)!;
  expect(returnSig).toBeDefined();

  // Pre-existing truth at trigger creation fires immediately once!
  const preSatisfied = await host.ownerCall<Trigger>("continuity.trigger.create", {
    scope: "s-tr",
    key: randomUUID(),
    stream: ws.id,
    intent: "Pre-existing smoke check",
    condition: { any: [{ kind: "artifact", ref: "acp-smoke:local/stable", state: "passed" }] },
  });
  expect(preSatisfied.state).toBe("fired");
  expect(preSatisfied.why).toContain("Already satisfied");

  // Snooze the return signal, restart host, advance past snooze -> resurfaces!
  const snoozeUntil = t3 + 3_600_000;
  const snoozed = await host.ownerCall<Signal>("continuity.signal.snooze", {
    scope: "s-tr",
    key: randomUUID(),
    id: returnSig.id,
    rev: returnSig.rev,
    until: snoozeUntil,
  });
  expect(snoozed.state).toBe("snoozed");
  expect(snoozed.until).toBe(snoozeUntil);

  const savedHome = await host.leave();
  const restarted = await createContinuityHost({
    home: savedHome,
    startMs: snoozeUntil + 1000,
    port: host.port,
    continuity: {
      defaultScope: "s-tr",
      defaultConfig: { enabled: true },
      commitmentsProvider: () => commitments,
    },
  });
  await restarted.controller.tick();
  const wokenSig = await restarted.ownerCall<Signal>("continuity.signal.get", { scope: "s-tr", id: returnSig.id });
  expect(wokenSig.state).toBe("visible");

  // Retraction (revoking proof source) transitions trigger fired -> armed AND clears return signal!
  restarted.port.revoke("claude", "proof-session", "inc-1");
  restarted.controller.revokeSource("s-tr", proofSrc.sourceId);

  const retractedTr = await restarted.ownerCall<Trigger>("continuity.trigger.get", { scope: "s-tr", id: trigger.id });
  expect(retractedTr.state).toBe("armed");
  expect(retractedTr.truth).toBe("unknown");
  const clearedSig = await restarted.ownerCall<Signal>("continuity.signal.get", { scope: "s-tr", id: returnSig.id });
  expect(clearedSig.state).toBe("cleared");

  // 4. Contradiction detector: two incompatible values on same key & context -> BOTH primary citations & disputed=true!
  const t4 = snoozeUntil + 10_000;
  restarted.setClock(t4);
  restarted.port.putSession(
    {
      installation: "claude",
      nativeId: "contra-1",
      harness: "claude-code",
      scopeHint: "s-tr",
      lastMeaningfulAt: t4,
      head: 2,
      terminal: true,
      classification: { origin: "external" },
    },
    [
      { stableId: "c-1", ord: 0, role: "owner", at: t4, text: "FACT[deploy/freeze@prod]=true (owner)", complete: true },
      { stableId: "c-2", ord: 1, role: "tool", at: t4 + 1, text: "FACT[deploy/freeze@prod]=false (verified)", complete: true },
    ],
  );
  restarted.controller.ingestSource(restarted.port.sessions.get("claude:contra-1:inc-1")!.metadata);
  await restarted.controller.tick();

  const sigsAfterContra = await restarted.ownerCall<Page<Signal>>("continuity.signal.list", { scope: "s-tr", state: "visible" });
  const contraSig = sigsAfterContra.items.find((s) => s.detector === "contradiction")!;
  expect(contraSig).toBeDefined();
  expect(contraSig.refs.length).toBeGreaterThanOrEqual(2); // BOTH primary citations present!

  // 5. Promise detector: overdue commitment fires signal; marking it kept clears signal!
  commitments.push({
    id: "com-demo-1",
    scope: "s-tr",
    streamId: ws.id,
    text: "Send release notes before Friday",
    dueAt: t4 - 1000,
    status: "due",
  });
  await restarted.controller.tick();
  const promiseSig = (await restarted.ownerCall<Page<Signal>>("continuity.signal.list", { scope: "s-tr", state: "visible" }))
    .items.find((s) => s.detector === "promise")!;
  expect(promiseSig).toBeDefined();

  commitments[0] = { ...commitments[0]!, status: "kept" };
  await restarted.controller.tick();
  expect((await restarted.ownerCall<Signal>("continuity.signal.get", { scope: "s-tr", id: promiseSig.id })).state).toBe("cleared");

  // 6. Unverified detector: claiming "готово" while criterion is still unmet surfaces `unverified` signal!
  const t5 = t4 + 10_000;
  restarted.setClock(t5);
  restarted.port.putSession(
    {
      installation: "claude",
      nativeId: "claim-ready",
      harness: "claude-code",
      scopeHint: "s-tr",
      lastMeaningfulAt: t5,
      head: 1,
      terminal: true,
      classification: { origin: "external" },
    },
    [{ stableId: "cr-1", ord: 0, role: "assistant", at: t5, text: "Ncode ACP integration готово", complete: true }],
  );
  restarted.controller.ingestSource(restarted.port.sessions.get("claude:claim-ready:inc-1")!.metadata);
  await restarted.controller.tick();

  const unvSig = (await restarted.ownerCall<Page<Signal>>("continuity.signal.list", { scope: "s-tr", state: "visible" }))
    .items.find((s) => s.detector === "unverified")!;
  expect(unvSig).toBeDefined();
});

test("workstream sanitization strips JSON/XML/paths/tool-noise and suppresses standalone AI/subagent workstreams while linking matching anchors", async () => {
  const t0 = Date.UTC(2026, 11, 12, 10, 0, 0);
  const host = await createContinuityHost({
    startMs: t0,
    continuity: {
      defaultScope: "demo",
      defaultConfig: { enabled: true },
    },
  });

  // 1. Dirty human transcript containing raw tool-call JSON, <task-notification>, <SYSTEM_MESSAGE>,
  // <CONTEXT_SUMMARY>, <USER_REQUEST>, markdown formatting, and local home paths!
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "dirty-human-1",
      harness: "claude-code",
      label: "Очистка пайплайна Continuity",
      cwd: "/Users/alice/projects/demo",
      lastMeaningfulAt: t0,
      head: 6,
      terminal: true,
      classification: { origin: "external" },
    },
    [
      {
        stableId: "d-0",
        ord: 0,
        role: "tool",
        at: t0,
        text: '{"kind":"tool-call","at":1700000000000,"name":"run_command","input":{"CommandLine":"bun test"}}',
        complete: true,
      },
      {
        stableId: "d-1",
        ord: 1,
        role: "owner",
        at: t0 + 100,
        text: "<task-notification><task-id>bg-1</task-id></task-notification>",
        complete: true,
      },
      {
        stableId: "d-2",
        ord: 2,
        role: "owner",
        at: t0 + 200,
        text: "<SYSTEM_MESSAGE>internal note</SYSTEM_MESSAGE>\n<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>\n<USER_REQUEST>\n## **Убрать JSON и XML** из /Users/alice/projects/demo/src/sources.ts для task-clean-7\n</USER_REQUEST>",
        complete: true,
      },
      {
        stableId: "d-3",
        ord: 3,
        role: "tool",
        at: t0 + 300,
        text: "tool: edit_file sources.ts",
        complete: true,
      },
      {
        stableId: "d-4",
        ord: 4,
        role: "assistant",
        at: t0 + 400,
        text: "**Готово:** очистили извлечение текста и убрали домашние пути из `scope` для task-clean-7.",
        complete: true,
      },
      {
        stableId: "d-5",
        ord: 5,
        role: "owner",
        at: t0 + 500,
        text: "[Request interrupted by user]",
        complete: true,
      },
    ],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:dirty-human-1:inc-1")!.metadata);

  // 2. Standalone AI/Niwa subagent, ephemeral, and receipt-only agent/workflow sessions -> MUST NOT create top-level workstreams!
  host.port.putSession(
    {
      installation: "agy",
      nativeId: "550e8400-e29b-41d4-a716-446655440099",
      harness: "agy",
      cwd: "/Users/alice/projects/demo",
      lastMeaningfulAt: t0 + 1000,
      head: 1,
      terminal: true,
      classification: { origin: "external", delegated: true },
    },
    [{ stableId: "sub-1", ord: 0, role: "assistant", at: t0 + 1000, text: "GOAL: Internal subagent search task-sub-noise", complete: true }],
  );
  host.controller.ingestSource(host.port.sessions.get("agy:550e8400-e29b-41d4-a716-446655440099:inc-1")!.metadata);

  host.port.putSession(
    {
      installation: "ncode",
      nativeId: "iso-agent-99",
      harness: "ncode",
      cwd: "/Users/alice/projects/demo",
      lastMeaningfulAt: t0 + 1100,
      head: 1,
      terminal: true,
      classification: { origin: "managed", isolatedContext: true },
    },
    [{ stableId: "ag-1", ord: 0, role: "assistant", at: t0 + 1100, text: "GOAL: Standalone isolated agent task-iso-noise", complete: true }],
  );
  host.controller.ingestSource(host.port.sessions.get("ncode:iso-agent-99:inc-1")!.metadata);

  host.port.putSession(
    {
      installation: "claude",
      nativeId: "eph-1",
      harness: "claude-code",
      cwd: "/Users/alice/projects/demo",
      lastMeaningfulAt: t0 + 1200,
      head: 1,
      terminal: true,
      classification: { origin: "managed", lifetime: "ephemeral" },
    },
    [{ stableId: "ep-1", ord: 0, role: "assistant", at: t0 + 1200, text: "GOAL: Disposable helper check", complete: true }],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:eph-1:inc-1")!.metadata);

  await host.controller.tick();

  // Verify ONLY the 1 clean human workstream exists on the board under normalized scope `demo`!
  const board = await host.ownerCall<Board>("continuity.overview", { scope: "demo", limit: 10 });
  expect(board.streams.items).toHaveLength(1);
  const ws = board.streams.items[0]!;
  expect(ws.scope).toBe("demo");
  expect(ws.title).toBe("Очистка пайплайна Continuity");
  expect(ws.title.length).toBeLessThanOrEqual(76);
  expect(ws.title).not.toContain("{");
  expect(ws.title).not.toContain("<");
  expect(ws.title).not.toContain("/Users/");
  expect(ws.delta).not.toBeNull();
  expect(ws.delta!.text.length).toBeLessThanOrEqual(160);
  expect(ws.delta!.text).not.toContain("{");
  expect(ws.delta!.text).not.toContain("<");
  expect(ws.delta!.text).not.toContain("**");
  expect(ws.delta!.text).not.toContain("/Users/");
  expect(ws.delta!.text).not.toContain("tool:");

  // 3. AI workflow session sharing explicit anchor `task-clean-7` attaches to the existing human workstream (without creating a new one!).
  const t1 = t0 + 5000;
  host.setClock(t1);
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "wf-linked-1",
      harness: "claude-code",
      cwd: "/Users/alice/projects/demo",
      lastMeaningfulAt: t1,
      head: 1,
      terminal: true,
      classification: { origin: "managed", runRef: "run-clean-7", actorAuditTrusted: true },
    },
    [{ stableId: "wl-1", ord: 0, role: "assistant", at: t1, text: "Decided: verified all unit suites pass for task-clean-7", complete: true }],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:wf-linked-1:inc-1")!.metadata);
  await host.controller.tick();

  const boardAfterLink = await host.ownerCall<Board>("continuity.overview", { scope: "demo", limit: 10 });
  expect(boardAfterLink.streams.items).toHaveLength(1);
  expect(boardAfterLink.streams.items[0]!.id).toBe(ws.id);
  expect(boardAfterLink.streams.items[0]!.sessionCount).toBe(2);
});
