import { randomUUID } from "node:crypto";
import { afterEach, expect, test } from "bun:test";

import {
  classifySource,
  computeDistillSchedule,
  resolveProfile,
} from "../src/index.ts";
import type { Config, ConfigView, Job, Source } from "../src/index.ts";
import { closeAllContinuityHosts, createContinuityHost } from "./fixtures/harness.ts";

afterEach(closeAllContinuityHosts);

test("classification matrix covers all kind x origin cases, sticky humanTouched, and fail-closed protection", () => {
  // 1. Explicit interactive owner launch (managed) -> human, protected
  const humanManaged = classifySource({ origin: "managed", interactiveOwnerLaunch: true, initiator: "owner" });
  expect(humanManaged).toMatchObject({ kind: "human", origin: "managed", protected: true, humanTouched: true, classRev: 1 });

  // 2. External session without AI lineage -> human, protected
  const humanExternal = classifySource({ origin: "external" });
  expect(humanExternal).toMatchObject({ kind: "human", origin: "external", protected: true, humanTouched: true });

  // 3. Missing / empty metadata -> unknown, protected (treated as human)
  const missing = classifySource({});
  expect(missing).toMatchObject({ kind: "unknown", origin: "unknown", protected: true });

  // 4. Owner-started workflow step -> workflow (NOT human!), unprotected when managed & audited
  const ownerWorkflow = classifySource({
    origin: "managed",
    initiator: "owner",
    runRef: "run-abc",
    actorAuditTrusted: true,
  });
  expect(ownerWorkflow).toMatchObject({ kind: "workflow", origin: "managed", protected: false, humanTouched: false, runId: "run-abc" });

  // 5. Machine prompt with role=user template does NOT change workflow classification (metadata-only)
  const templateWorkflow = classifySource({ origin: "managed", runRef: "run-xyz", actorAuditTrusted: true });
  expect(templateWorkflow).toMatchObject({ kind: "workflow", protected: false, humanTouched: false });

  // 6. Human session merely attached to agent:rin stays human & protected (attachment never proves AI)
  const attachedHuman = classifySource({
    origin: "managed",
    initiator: "owner",
    attachedToAgent: "agent:rin",
  });
  expect(attachedHuman).toMatchObject({ kind: "human", protected: true });
  expect(attachedHuman.reasons).toContain("attachment:non_decisive");

  // 7. Managed agent session with exclusive AI ownership -> agent, unprotected
  const managedAgent = classifySource({
    origin: "managed",
    initiator: "agent",
    agentRef: "agent:worker",
    exclusiveAiOwned: true,
    actorAuditTrusted: true,
  });
  expect(managedAgent).toMatchObject({ kind: "agent", origin: "managed", protected: false, humanTouched: false });

  // 8. Owner enters mid-lease -> humanTouched becomes sticky=true, protected=true, classRev bumps!
  const intervened = classifySource(
    { origin: "managed", runRef: "run-abc", humanTouched: true, actorAuditTrusted: true },
    ownerWorkflow,
  );
  expect(intervened).toMatchObject({ kind: "workflow", protected: true, humanTouched: true, classRev: 2 });

  // Subsequent update without humanTouched flag preserves sticky humanTouched=true on same incarnation!
  const stillSticky = classifySource(
    { origin: "managed", runRef: "run-abc", actorAuditTrusted: true },
    intervened,
  );
  expect(stillSticky).toMatchObject({ kind: "workflow", protected: true, humanTouched: true, classRev: 2 });

  // 9. External child process -> subagent, preserves parentId, STILL protected because origin=external!
  const externalChild = classifySource({ origin: "external", parentRef: "src-parent-1" });
  expect(externalChild).toMatchObject({ kind: "subagent", origin: "external", protected: true, parentId: "src-parent-1" });

  // 10. Continuity's own internal contour -> ephemeral + skip=true
  const internal = classifySource({ origin: "managed", isContinuityInternal: true });
  expect(internal).toMatchObject({ kind: "ephemeral", skip: true });

  // 11. Conflicting metadata (interactive owner AND exclusive AI) -> unknown, protected
  const conflicting = classifySource({ origin: "managed", interactiveOwnerLaunch: true, exclusiveAiOwned: true, agentRef: "agent:x" });
  expect(conflicting).toMatchObject({ kind: "unknown", protected: true });

  // 12. Untrusted actor audit on managed workflow -> protected=true fail-closed
  const untrustedAudit = classifySource({ origin: "managed", runRef: "run-1", actorAuditTrusted: false });
  expect(untrustedAudit).toMatchObject({ kind: "workflow", protected: true });

  // 13. Isolated context (`context: "isolated"`) hints AI-launched agent unless workflow/subagent lineage wins
  const isolatedAgent = classifySource({ origin: "managed", isolatedContext: true });
  expect(isolatedAgent).toMatchObject({ kind: "agent", origin: "managed", humanTouched: false });
  expect(isolatedAgent.reasons).toContain("launch:isolated_context");

  const isolatedWorkflow = classifySource({ origin: "managed", isolatedContext: true, runRef: "run-iso" });
  expect(isolatedWorkflow).toMatchObject({ kind: "workflow", runId: "run-iso", humanTouched: false });

  const isolatedSubagent = classifySource({ origin: "managed", isolatedContext: true, parentRef: "src-parent" });
  expect(isolatedSubagent).toMatchObject({ kind: "subagent", parentId: "src-parent", humanTouched: false });
});

test("warmHuman=false (default) zero-write spy: human and mid-lease humanTouched sessions use observer only with zero mutations", async () => {
  const host = await createContinuityHost({
    continuity: {
      defaultScope: "s-prot",
      defaultConfig: { enabled: true, warmHuman: false, warmAi: true },
    },
  });
  host.port.enableWarmHandoff = true;
  host.port.enableHumanWarmHandoff = true;
  const t0 = host.clock.now();

  // Protected external human session.
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "human-1",
      harness: "claude-code",
      provider: "p5",
      scopeHint: "s-prot",
      lastMeaningfulAt: t0,
      cacheAnchorAt: t0,
      clockQuality: "observed",
      head: 1,
      classification: { origin: "external" },
    },
    [{ stableId: "m-1", ord: 0, role: "owner", at: t0, text: "Decided: keep strict zero-write boundary.", complete: true }],
  );
  const h = host.controller.ingestSource(host.port.sessions.get("claude:human-1:inc-1")!.metadata);

  // Managed workflow that becomes humanTouched BEFORE tick executes!
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "wf-intervened",
      harness: "claude-code",
      provider: "p5",
      scopeHint: "s-prot",
      lastMeaningfulAt: t0,
      cacheAnchorAt: t0,
      clockQuality: "observed",
      head: 1,
      classification: { origin: "managed", runRef: "run-1", actorAuditTrusted: true },
    },
    [{ stableId: "m-w1", ord: 0, role: "assistant", at: t0, text: "FACT[svc/status@prod]=ok (verified)", complete: true }],
  );
  const w = host.controller.ingestSource(host.port.sessions.get("claude:wf-intervened:inc-1")!.metadata);

  // Configure 5-min TTL profile so warm would normally qualify if unprotected.
  const cfg = await host.ownerCall<ConfigView>("continuity.distill.config", { scope: "@host" });
  const nextCfg: Config = {
    ...cfg.config,
    enabled: true,
    warmAi: true,
    overrides: [{ provider: "p5", profile: { ttlMs: 300_000, afterMs: 240_000, leadMs: 60_000 } }],
  };
  await host.ownerCall("continuity.distill.configure", { scope: "@host", key: randomUUID(), rev: cfg.rev, config: nextCfg });

  // Owner intervenes in the workflow session BEFORE due time -> flips to protected=true!
  host.controller.ingestSource({
    ...host.port.sessions.get("claude:wf-intervened:inc-1")!.metadata,
    classification: { origin: "managed", runRef: "run-1", humanTouched: true, actorAuditTrusted: true },
  });
  const clsW = await host.ownerCall<Source>("continuity.distill.classify", { scope: "s-prot", source: w.sourceId });
  expect(clsW.protected).toBe(true);
  expect(clsW.humanTouched).toBe(true);

  host.clock.advance(240_000);
  await host.controller.tick();

  // Both distilled via observer, ZERO warm handoff calls, ZERO send/turn/resume/compact calls!
  const caps = await host.ownerCall<{ items: Array<{ path: string }> }>("continuity.capsule.list", { scope: "s-prot" });
  expect(caps.items.length).toBe(2);
  expect(caps.items.every((c) => c.path === "observer")).toBe(true);
  expect(host.port.spies.handoffCalls).toHaveLength(0);
  expect(host.port.spies.warmHandoffCalls).toHaveLength(0);
  expect(host.port.spies.sendCalls).toHaveLength(0);
  expect(host.port.spies.turnCalls).toHaveLength(0);
  expect(host.port.spies.resumeCalls).toHaveLength(0);
  expect(host.port.spies.compactCalls).toHaveLength(0);
  expect(host.port.transcriptUnchanged("claude", "human-1", "inc-1")).toBe(true);
  expect(host.port.transcriptUnchanged("claude", "wf-intervened", "inc-1")).toBe(true);

  const clsH = await host.ownerCall<Source>("continuity.distill.classify", { scope: "s-prot", source: h.sourceId });
  expect(clsH.protected).toBe(true);
});

test("owner-directed warmHuman policy: warm idle human gets pre-expiry handoff without looping, cold/running/failed human falls back to observer, AI workflow uses observer while subagents stay receipt", async () => {
  const host = await createContinuityHost({
    continuity: {
      defaultScope: "s-warm-human",
      defaultConfig: {
        enabled: true,
        warmHuman: true,
        warmAi: false,
        overrides: [{ provider: "p5", profile: { ttlMs: 300_000, afterMs: 240_000, leadMs: 60_000 } }],
      },
    },
  });
  host.port.enableHumanWarmHandoff = true;
  const t0 = host.clock.now();

  // Simulate realistic warm handoff appending the service prompt + reply into the human transcript!
  host.port.warmHandoffHandler = async (req, rec) => {
    if (req.nativeId === "human-fail-warm") {
      throw new Error("session_resume_unavailable");
    }
    const replyJson = JSON.stringify({
      title: "Исправление тёплого хэндоффа",
      goal: "Собрать чистый хэндофф до протухания кэша",
      delta: "Зафиксировали решения и обновили политику хэндоффа",
      handoff: {
        goal: "Собрать чистый хэндофф до протухания кэша",
        state: "Зафиксировали решения и обновили политику хэндоффа",
        verified: ["Кэш был тёплым в момент опроса"],
        limits: [],
        remaining: [],
        next: "Дождаться следующего сообщения владельца",
      },
      points: [
        {
          kind: "decision",
          text: "Включаем тёплый хэндофф для idle-сессий владельца",
          actor: "owner",
          status: "current",
          evidenceIdx: 0,
        },
      ],
    });
    const completedAt = host.clock.now();
    if (rec) {
      host.port.appendEntries(req.installation, req.nativeId, req.incarnation, [
        { stableId: `ho-q-${completedAt}`, ord: rec.entries.length, role: "owner", at: completedAt, text: req.prompt, complete: true },
        { stableId: `ho-a-${completedAt}`, ord: rec.entries.length + 1, role: "assistant", at: completedAt, text: replyJson, complete: true },
      ]);
    }
    return {
      text: replyJson,
      completedAt,
      postHandoffHead: rec?.entries.length,
      usage: { inputTokens: 160, outputTokens: 90, cachedReadTokens: 140 },
    };
  };

  // 1. Warm idle human session on p5 (should get warm handoff at t0 + 240_000!).
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "human-warm",
      harness: "claude-code",
      provider: "p5",
      scopeHint: "s-warm-human",
      lastMeaningfulAt: t0,
      head: 1,
      running: false,
      classification: { origin: "external" },
    },
    [{ stableId: "hw-1", ord: 0, role: "owner", at: t0, text: "Решили собирать хэндофф прямо в человеческой сессии пока кэш тёплый", complete: true }],
  );
  const warmSrc = host.controller.ingestSource(host.port.sessions.get("claude:human-warm:inc-1")!.metadata);

  // 2. Running human session on p5 (must NOT receive warm handoff while running!).
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "human-running",
      harness: "claude-code",
      provider: "p5",
      scopeHint: "s-warm-human",
      lastMeaningfulAt: t0,
      head: 1,
      running: true,
      classification: { origin: "external" },
    },
    [{ stableId: "hr-1", ord: 0, role: "owner", at: t0, text: "Активно работаю над миграцией базы данных", complete: true }],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:human-running:inc-1")!.metadata);

  // 3. Human session whose warmHandoff fails (session.resume unsupported) -> falls back seamlessly to observer!
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "human-fail-warm",
      harness: "claude-code",
      provider: "p5",
      scopeHint: "s-warm-human",
      lastMeaningfulAt: t0,
      head: 1,
      running: false,
      classification: { origin: "external" },
    },
    [{ stableId: "hf-1", ord: 0, role: "owner", at: t0, text: "Проверить fallback на observer если resume недоступен", complete: true }],
  );
  const failSrc = host.controller.ingestSource(host.port.sessions.get("claude:human-fail-warm:inc-1")!.metadata);

  // 4. AI workflow -> read-only observer (never forced receipt-only); subagent -> lightweight `receipt`!
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "ai-wf-default",
      harness: "claude-code",
      provider: "p5",
      scopeHint: "s-warm-human",
      lastMeaningfulAt: t0,
      cacheAnchorAt: t0,
      clockQuality: "observed",
      head: 1,
      classification: { origin: "managed", runRef: "run-ai-1", actorAuditTrusted: true },
    },
    [{ stableId: "aw-1", ord: 0, role: "assistant", at: t0, text: "Workflow step finished checks", complete: true }],
  );
  const aiWfSrc = host.controller.ingestSource(host.port.sessions.get("claude:ai-wf-default:inc-1")!.metadata);

  host.port.putSession(
    {
      installation: "agy",
      nativeId: "ai-sub-default",
      harness: "agy",
      provider: "p5",
      scopeHint: "s-warm-human",
      lastMeaningfulAt: t0,
      head: 1,
      classification: { origin: "external", delegated: true },
    },
    [{ stableId: "as-1", ord: 0, role: "assistant", at: t0, text: "Subagent finished lookup", complete: true }],
  );
  const aiSubSrc = host.controller.ingestSource(host.port.sessions.get("agy:ai-sub-default:inc-1")!.metadata);

  // Fire at t0 + 240_000 (inside warm window before expiry at t0 + 300_000!).
  host.setClock(t0 + 240_000);
  await host.controller.tick();
  expect(host.port.spies.warmHandoffCalls.map((c) => c.nativeId).sort()).toEqual(["human-fail-warm", "human-warm"]);

  const caps1 = await host.ownerCall<{ items: Array<{ source: string; path: string; headline: string }> }>(
    "continuity.capsule.list",
    { scope: "s-warm-human", limit: 20 },
  );
  const bySrc = new Map(caps1.items.map((c) => [c.source, c]));
  expect(bySrc.get(warmSrc.sourceId)?.path).toBe("warm");
  expect(bySrc.get(warmSrc.sourceId)?.headline).toBe("Исправление тёплого хэндоффа");
  expect(bySrc.get(failSrc.sourceId)?.path).toBe("observer"); // graceful immediate fallback!
  expect(bySrc.get(aiWfSrc.sourceId)?.path).toBe("observer"); // AI workflow is eligible for observer!
  expect(bySrc.get(aiSubSrc.sourceId)?.path).toBe("receipt"); // AI subagent uses receipt!
  // Running human session was NOT warmly resumed!
  expect(host.port.spies.warmHandoffCalls.map((c) => c.nativeId)).not.toContain("human-running");
  expect(host.port.spies.warmHandoffCalls.map((c) => c.nativeId)).not.toContain("ai-wf-default");

  // Loop prevention: re-ingesting `human-warm` with the handoff turn appended MUST NOT schedule another distill cycle!
  const callsBeforeEcho = host.port.spies.warmHandoffCalls.length;
  host.controller.ingestSource(host.port.sessions.get("claude:human-warm:inc-1")!.metadata);
  host.clock.advance(240_000);
  const tickEcho = await host.controller.tick();
  expect(tickEcho.processedJobs).toBe(0);
  expect(host.port.spies.warmHandoffCalls.length).toBe(callsBeforeEcho);

  // Real new user activity arrives AFTER handoff -> DOES trigger a fresh warm handoff!
  const tNewUser = host.clock.now() + 10_000;
  host.setClock(tNewUser);
  host.port.appendEntries("claude", "human-warm", "inc-1", [
    { stableId: "hw-2", ord: 3, role: "owner", at: tNewUser, text: "Теперь добавим проверку таймаута observer", complete: true },
  ]);
  host.controller.ingestSource(host.port.sessions.get("claude:human-warm:inc-1")!.metadata);
  host.setClock(tNewUser + 240_000);
  await host.controller.tick();
  expect(host.port.spies.warmHandoffCalls.length).toBe(callsBeforeEcho + 1);
  const warmCapsAfterUser = await host.ownerCall<{ items: Array<{ path: string }> }>("continuity.capsule.list", {
    scope: "s-warm-human",
    source: warmSrc.sourceId,
  });
  expect(warmCapsAfterUser.items).toHaveLength(2);
  expect(warmCapsAfterUser.items.every((c) => c.path === "warm")).toBe(true);

  // Expired/cold human session (last activity already past 300_000 TTL) -> MUST use observer, NEVER warm handoff!
  const tCold = host.clock.now();
  const coldLastAt = tCold - 350_000;
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "human-cold",
      harness: "claude-code",
      provider: "p5",
      scopeHint: "s-warm-human",
      lastMeaningfulAt: coldLastAt,
      head: 1,
      running: false,
      classification: { origin: "external" },
    },
    [{ stableId: "hc-1", ord: 0, role: "owner", at: coldLastAt, text: "Старая холодная сессия с истекшим кэшем", complete: true }],
  );
  const callsBeforeCold = host.port.spies.warmHandoffCalls.length;
  const coldSrc = host.controller.ingestSource(host.port.sessions.get("claude:human-cold:inc-1")!.metadata);
  await host.controller.tick();
  expect(host.port.spies.warmHandoffCalls.length).toBe(callsBeforeCold);
  const coldCaps = await host.ownerCall<{ items: Array<{ path: string }> }>("continuity.capsule.list", {
    scope: "s-warm-human",
    source: coldSrc.sourceId,
  });
  expect(coldCaps.items[0]?.path).toBe("observer");
});

test("fake-clock idle timing: 239999/240000 (p5), 2999999/3000000 (p60), profile switch, minQuietMs, mtime, overdue recovery, and warm eligibility", async () => {
  const host = await createContinuityHost({
    continuity: {
      defaultScope: "s-time",
      defaultConfig: { enabled: true, warmAi: true },
    },
  });
  host.port.enableWarmHandoff = true;
  const t0 = host.clock.now();

  // Pure schedule math checks (Section 3.3 & 12.1):
  const p5 = { ttlMs: 300_000, afterMs: 240_000, leadMs: 60_000 };
  const p60 = { ttlMs: 3_600_000, afterMs: 3_000_000, leadMs: 600_000 };
  const pUnknown = { ttlMs: null, afterMs: 240_000, leadMs: 0 };

  expect(computeDistillSchedule({ lastMeaningfulAt: t0, lastRequestAt: null, cacheAnchorAt: t0, profile: p5, minQuietMs: 15_000, terminal: false, now: t0 })).toEqual({
    dueAt: t0 + 240_000,
    expiresAt: t0 + 300_000,
  });
  expect(computeDistillSchedule({ lastMeaningfulAt: t0, lastRequestAt: null, cacheAnchorAt: t0, profile: p60, minQuietMs: 15_000, terminal: false, now: t0 })).toEqual({
    dueAt: t0 + 3_000_000,
    expiresAt: t0 + 3_600_000,
  });
  // Active turn running until 4m55s (t0 + 295_000) -> minQuietMs pushes due to 5m10s (t0 + 310_000), past expiresAt (t0 + 300_000)!
  expect(computeDistillSchedule({ lastMeaningfulAt: t0 + 295_000, lastRequestAt: t0, cacheAnchorAt: t0, profile: p5, minQuietMs: 15_000, terminal: false, now: t0 + 295_000 })).toEqual({
    dueAt: t0 + 310_000,
    expiresAt: t0 + 300_000,
  });
  // Unknown TTL uses lastMeaningfulAt + afterMs with null expiresAt.
  expect(computeDistillSchedule({ lastMeaningfulAt: t0, lastRequestAt: null, cacheAnchorAt: null, profile: pUnknown, minQuietMs: 15_000, terminal: false, now: t0 })).toEqual({
    dueAt: t0 + 240_000,
    expiresAt: null,
  });

  // Configure @host with both p5 and pair(claude-code, p60) profiles!
  const hostCfg = await host.ownerCall<ConfigView>("continuity.distill.config", { scope: "@host" });
  const configured = await host.ownerCall<ConfigView>("continuity.distill.configure", {
    scope: "@host",
    key: randomUUID(),
    rev: hostCfg.rev,
    config: {
      enabled: true,
      warmAi: true,
      global: pUnknown,
      overrides: [
        { provider: "p5", profile: p5 },
        { harness: "claude-code", provider: "p60", profile: p60 },
      ],
      minQuietMs: 15_000,
      maxConcurrent: 2,
      maxObserverTokensDay: 200_000,
      maxWarmCallsDay: 10,
      maxColdInputTokens: 32_000,
    },
  });
  expect(resolveProfile(configured.config, "claude-code", "p60")).toEqual(p60);
  expect(resolveProfile(configured.config, "codex", "p5")).toEqual(p5);
  expect(resolveProfile(configured.config, "codex", "other")).toEqual(pUnknown);

  // Source 1: managed AI workflow on p5 (should fire at exactly t0 + 240_000 via warm path!).
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "s-p5",
      harness: "claude-code",
      provider: "p5",
      scopeHint: "s-time",
      lastMeaningfulAt: t0,
      cacheAnchorAt: t0,
      clockQuality: "observed",
      head: 1,
      classification: { origin: "managed", runRef: "run-p5", actorAuditTrusted: true },
    },
    [{ stableId: "e-p5-1", ord: 0, role: "assistant", at: t0, text: "FACT[build/p5@ci]=passed (verified)", complete: true }],
  );
  const srcP5 = host.controller.ingestSource(host.port.sessions.get("claude:s-p5:inc-1")!.metadata);

  // Source 2: external human on claude-code + p60 (should fire at exactly t0 + 3_000_000 via observer!).
  host.port.putSession(
    {
      installation: "claude",
      nativeId: "s-p60",
      harness: "claude-code",
      provider: "p60",
      scopeHint: "s-time",
      lastMeaningfulAt: t0,
      cacheAnchorAt: t0,
      clockQuality: "observed",
      head: 1,
      classification: { origin: "external" },
    },
    [{ stableId: "e-p60-1", ord: 0, role: "owner", at: t0, text: "Decided: use 1h cache profile for long sessions.", complete: true }],
  );
  host.controller.ingestSource(host.port.sessions.get("claude:s-p60:inc-1")!.metadata);

  // Touching mtime without new meaningful entry does NOT reset idle clock!
  host.controller.ingestSource({
    ...host.port.sessions.get("claude:s-p5:inc-1")!.metadata,
    mtimeAt: t0 + 100_000,
  });

  // At 239_999 ms: NOTHING is due yet!
  host.setClock(t0 + 239_999);
  const beforeP5 = await host.controller.tick();
  expect(beforeP5.processedJobs).toBe(0);

  // At 240_000 ms: p5 fires via warm path (managed AI, observed anchor, lead time ok, warmAi=true)!
  host.setClock(t0 + 240_000);
  await host.controller.tick();
  expect(host.port.spies.handoffCalls).toHaveLength(1);
  expect(host.port.spies.handoffCalls[0]!.nativeId).toBe("s-p5");
  const capsAfterP5 = await host.ownerCall<{ items: Array<{ source: string; path: string }> }>("continuity.capsule.list", { scope: "s-time" });
  expect(capsAfterP5.items).toHaveLength(1);
  expect(capsAfterP5.items[0]!.path).toBe("warm");

  // At 2_999_999 ms: p60 is still NOT due!
  host.setClock(t0 + 2_999_999);
  await host.controller.tick();
  const capsBeforeP60 = await host.ownerCall<{ items: Array<{ source: string }> }>("continuity.capsule.list", { scope: "s-time" });
  expect(capsBeforeP60.items).toHaveLength(1);

  // At 3_000_000 ms: p60 fires via observer (protected human)!
  host.setClock(t0 + 3_000_000);
  await host.controller.tick();
  const capsAfterP60 = await host.ownerCall<{ items: Array<{ source: string; path: string }> }>("continuity.capsule.list", { scope: "s-time" });
  expect(capsAfterP60.items).toHaveLength(2);
  expect(host.port.spies.handoffCalls).toHaveLength(1); // No warm handoff for protected p60!

  // Scope override inherits @host rev until first configure, then stores independent copy and recomputes due times!
  const scopeCfg = await host.ownerCall<ConfigView>("continuity.distill.config", { scope: "s-time" });
  expect(scopeCfg.rev).toBe(configured.rev); // inherited @host rev
  await expect(
    host.ownerCall("continuity.distill.configure", {
      scope: "s-time",
      key: randomUUID(),
      rev: 999,
      config: scopeCfg.config,
    }),
  ).rejects.toThrow(/REVISION/);

  // Budget exhaustion (maxObserverTokensDay = 0) produces `limited` receipt!
  const zeroBudgetCfg: Config = { ...scopeCfg.config, maxObserverTokensDay: 0, warmAi: false };
  await host.ownerCall("continuity.distill.configure", {
    scope: "s-time",
    key: randomUUID(),
    rev: scopeCfg.rev,
    config: zeroBudgetCfg,
  });

  // Append an open unpaired tool call (must stay open!) plus a completed entry before it.
  const tLater = host.clock.now() + 10_000;
  host.setClock(tLater);
  host.port.appendEntries("claude", "s-p5", "inc-1", [
    { stableId: "e-p5-2", ord: 1, role: "assistant", at: tLater, text: "Completed step before tool call.", complete: true },
    { stableId: "e-p5-3", ord: 2, role: "tool", at: tLater + 1, text: "Running tool...", complete: true, toolCallId: "tc-99" },
  ]);
  host.controller.ingestSource(host.port.sessions.get("claude:s-p5:inc-1")!.metadata);

  // Manual run triggers immediately, falls back to receipt (`limited`), and covers only [1, 2) leaving tc-99 open!
  const job = await host.ownerCall<Job>("continuity.distill.run", {
    scope: "s-time",
    key: randomUUID(),
    source: srcP5.sourceId,
    mode: "observer",
  });
  await host.controller.tick();
  const doneJob = await host.ownerCall<Job>("continuity.distill.status", { scope: "s-time", id: job.id });
  expect(doneJob.state).toBe("limited");
  expect(doneJob.path).toBe("receipt");
  const cap = await host.ownerCall<{ lo: number; hi: number; quality: string }>("continuity.capsule.get", {
    scope: "s-time",
    id: doneJob.capsule!,
  });
  expect(cap.lo).toBe(1);
  expect(cap.hi).toBe(2); // unpaired toolCallId tc-99 stayed open!
  expect(cap.quality).toBe("limited");
});
