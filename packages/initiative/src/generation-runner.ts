import { DeniedError, type ActionDb } from "@niwa-labs/niwa/core";
import { AppApproved } from "@niwa-labs/niwa-apps/records";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { TimerSlept, timerSleepRequest } from "@niwa-labs/niwa/timer/records";
import { z } from "zod";
import { GenerationGap, type Backend } from "./generation-backend.ts";
import { GenerationChanged } from "./records.ts";
import { change, keyFor, persist, predecessor, release, type Job } from "./generation-state.ts";
import { read, type Tx } from "./store.ts";

const missing = "Не удалось подтвердить публикацию. Сверьте текущую версию в приложениях. Повторно запрос не отправлялся.";
const approval = "Проверка прав ждёт решения владельца. Попросите его сверить разрешения и подтвердить эту версию.";
const revoked = "Разрешение отозвано. Проверьте доступ к источникам и приложению.";
const failed = "Сборка не прошла проверку. Проверьте выбранные поля и доступность генератора.";
function reason(error: unknown, fallback: string) {
  if (error instanceof DeniedError) return revoked;
  if (error instanceof GenerationGap) return error.message;
  console.error("initiative: " + fallback);
  return fallback;
}

export function installRunner(api: PluginApi, backend: Backend, notify: boolean) {
  const poll = z.int().min(1000).max(86_400_000).parse(backend.options.pollMs ?? 60_000);
  api.declare(GenerationChanged);
  function firstCheck(row: Job) {
    const { phase, updatedAt, dueAt } = row.item;
    if (phase === "building") return Math.min(updatedAt + 600_000, dueAt ?? Infinity);
    return updatedAt + (phase === "publishing" ? 120_000 : poll);
  }
  function mutate(db: ActionDb, row: Job, apply: (tx: Tx, live: Job) => void) {
    db.transaction((tx) => {
      const live = read<Job>(tx, keyFor(row.scope, row.request.key));
      if (live?.seq === row.seq) apply(tx, live);
    });
  }
  async function check(db: ActionDb, row: Job) {
    if (!row.draft) return;
    const draft = row.draft;
    try {
      const restore = row.effect === "restore";
      const target = restore ? db.transaction((tx) => predecessor(tx, row.scope, row.request)) : row;
      if (!target?.draft) throw new Error("Missing predecessor");
      await backend.authorize(row);
      const detail = await backend.detail(target);
      const exact = detail.versions?.find((v) => v.version === target.draft!.version);
      if (!restore && exact?.approvalStatus === "rejected") {
        mutate(db, row, (tx, live) => change(tx, live, notify, "declined", "Владелец отклонил публикацию."));
        return;
      }
      if (!restore && exact?.approvalStatus === "pendingApproval" && detail.head === row.request.update?.expectedHead) {
        mutate(db, row, (tx, live) => {
          live.item.version = draft.version;
          delete live.claimed;
          delete live.effect;
          if (live.item.phase !== "approval") change(tx, live, notify, "approval", approval);
        });
        return;
      }
      await backend.proof(target, detail);
      await backend.authorize(row);
      mutate(db, row, (tx, live) => {
        const previous = predecessor(tx, live.scope, live.request);
        if (previous) {
          previous.item.current = restore;
          persist(tx, previous);
        }
        live.item.version = draft.version;
        live.item.current = !restore;
        live.item.receipt = (restore ? "Восстановлено" : "Проверено") + " · " + detail.url + " · " + detail.head +
          " · версия " + detail.generation + (detail.workflowBindings.analyze ?
            " · workflow " + detail.workflowBindings.analyze.workflowId : "");
        delete live.claimed;
        delete live.effect;
        change(tx, live, notify, restore ? "restored" : "active");
      });
    } catch (error) {
      const message = reason(error, missing);
      if (row.item.phase !== "blocked" || row.item.reason !== message)
        mutate(db, row, (tx, live) => {
          // An approval may have happened outside Initiative. Recheck a missing proof without repeating approval.
          if (row.item.phase === "approval" && !(error instanceof DeniedError)) live.claimed = true;
          change(tx, live, notify, "blocked", message);
        });
    }
  }

  api.on(GenerationChanged, { id: "generate", concurrency: { by: (stage) => stage.token } }, async ({ token, phase }, ctx, event) => {
    if (phase !== "queued" && phase !== "publishing") return;
    const db = ctx.db;
    const work = db.transaction((tx) => {
      const row = read<Job>(tx, token);
      if (!row || row.seq !== event.seq) return;
      // Claim the non-repeatable boundary before reaching a model or Apps. Recovery is lookup-only.
      if (row.claimed) return { row, recover: true };
      row.claimed = true;
      if (phase === "queued") change(tx, row, notify, "building");
      else persist(tx, row);
      return { row, recover: false };
    });
    if (!work) return;
    const { row } = work;
    if (work.recover) return check(db, row);
    if (phase === "queued") {
      try {
        const prior = db.transaction((tx) => predecessor(tx, row.scope, row.request));
        const draft = await backend.build(row, prior);
        mutate(db, row, (tx, live) => {
          live.draft = draft;
          live.item.digest = draft.digest;
          if (prior) live.item.previousVersion = prior.draft!.version;
          delete live.claimed;
          change(tx, live, notify, "draft", live.request.kind === "report"
            ? "Личный отчёт готов к просмотру. Публикация не требуется."
            : "Проверьте исходники, источник и аудиторию. Публикация ещё не разрешена.");
        });
      } catch (error) {
        const message = reason(error, failed);
        mutate(db, row, (tx, live) => {
          delete live.claimed;
          change(tx, live, notify, "blocked", message);
        });
      }
      return;
    }
    const current = () => db.transaction((tx) => read<Job>(tx, token)?.seq === row.seq);
    try {
      const previous = db.transaction((tx) => predecessor(tx, row.scope, row.request));
      await backend.execute(row, previous, current);
    } catch (error) {
      // Another authorized reviewer may have applied the same exact decision first.
      if (error instanceof GenerationGap && row.effect !== "publish") return check(db, row);
      if (error instanceof GenerationGap || error instanceof DeniedError) {
        mutate(db, row, (tx, live) => {
          delete live.claimed;
          change(tx, live, notify, "blocked", reason(error, missing));
        });
        return;
      }
      // The response can be lost after the host commits. Never retry a write on this path.
      console.error("initiative: Apps did not acknowledge a change. Checking its exact installed version.");
    }
    await check(db, row);
  });

  // Independent durable watchdogs survive a killed generation session or a lost publication response.
  api.on(GenerationChanged, { id: "watch-generation" }, async ({ token, phase }, ctx, event) => {
    if (!["building", "publishing", "approval", "blocked"].includes(phase)) return;
    const row = ctx.db.transaction((tx) => read<Job>(tx, token));
    if (row?.seq !== event.seq || (phase === "blocked" && (!row.draft || !row.claimed))) return;
    await ctx.call(timerSleepRequest, { key: "generation/" + token + "/" + event.seq + "/0", at: firstCheck(row) });
  });
  api.on(TimerSlept, { id: "reconcile-generation" }, async ({ key }, ctx) => {
    const match = /^generation\/(initiative:[a-f0-9]{64})\/(\d+)\/(\d+)$/.exec(key);
    if (!match) return;
    const token = match[1]!, seq = Number(match[2]), attempt = Number(match[3]);
    const row = ctx.db.transaction((tx) => read<Job>(tx, token));
    if (!row || row.seq !== seq || !Number.isSafeInteger(attempt) || ctx.now() < firstCheck(row)) return;
    if (row.item.phase === "building") {
      mutate(ctx.db, row, (tx, live) => {
        delete live.claimed;
        change(tx, live, notify, "blocked", "Генератор не подтвердил результат в срок. Повторного запуска не было.");
      });
      return;
    }
    if (!row.draft || !["approval","blocked","publishing"].includes(row.item.phase)) return;
    await check(ctx.db, row);
    const live = ctx.db.transaction((tx) => read<Job>(tx, token));
    if (live?.seq !== seq || !await backend.visible(live)) return;
    const delay = live.item.phase === "blocked" ? Math.min(86_400_000, poll * 2 ** (attempt + 1)) : poll;
    await ctx.call(timerSleepRequest, { key: "generation/" + token + "/" + seq + "/" + (attempt + 1), at: ctx.now() + delay });
  });
  if (api.recordType(AppApproved.name)) api.on(AppApproved, { id: "generation-approval", from: "now" }, async (e, ctx) => {
    const row = ctx.db.transaction((tx) => release(tx, e.id, e.version));
    if (row && ["approval","blocked"].includes(row.item.phase)) await check(ctx.db, row);
  });
}
