import { action, DeniedError, type ActionDb, type Caller } from "@niwa-labs/niwa/core";
import type { PluginApi } from "@niwa-labs/niwa/plugin";
import { Backend } from "./generation-backend.ts";
import { permissions, project } from "./generation-bundle.ts";
import { installRunner } from "./generation-runner.ts";
import { change, enqueue, keyFor, lookup, release, type Basis, type Job } from "./generation-state.ts";
import type { GenerationOptions } from "./generator.ts";
import {
  initiativeApprove, initiativeDataset, initiativeGenerate, initiativeGeneration, initiativePreview, initiativeRestore,
  initiativeReport, initiativeReview, type Generation, type GenerationRequest, type Scope,
} from "./records.ts";
import { list, read, type Tx } from "./store.ts";

export function installGeneration(
  api: PluginApi,
  options: GenerationOptions,
  resolve: (caller: Caller, name: string, input: unknown) => Scope,
  notify: boolean,
  builtins: NonNullable<GenerationOptions["sources"]>[number][],
  evidence: (scope: Scope, basis: Basis) => boolean,
) {
  let now: () => number = Date.now;
  api.service((ctx) => {
    now = () => ctx.now();
    return () => { now = Date.now };
  });
  const backend = new Backend(options, () => api.home(), () => now(), builtins, evidence);
  installRunner(api, backend, notify);
  const write = { recovery: "repeat" as const, effect: "record" as const, world: "niwa" as const };
  const query = { ...write, effect: "read" as const, snapshotRead: true as const };
  async function access(db: ActionDb, scope: Scope, key: string) {
    const row = lookup(db.client, scope, key);
    await backend.authorize(row);
    return row;
  }
  async function decide(
    db: ActionDb, scope: Scope, key: string, decision: "publish" | "decline" | "approve" | "reject" | "restore", pin: string,
  ) {
    const row = await access(db, scope, key);
    return db.transaction((tx) => {
      const live = lookup(tx, scope, key);
      const review = decision === "publish" || decision === "decline";
      if (!live.draft || (review ? live.draft.digest : live.draft.version) !== pin)
        throw new DeniedError("Draft or release does not match");
      if (live.item.phase === "publishing" && live.effect === decision) return live.item;
      if (decision === "decline" && live.item.phase === "declined") return live.item;
      if (live.seq !== row.seq || live.item.phase !== (review ? "draft" : decision === "restore" ? "active" : "approval"))
        throw new Error("Generation decision is stale");
      if (decision === "restore" && (!live.item.previousVersion || !live.item.current))
        throw new DeniedError("No current generated revision to restore");
      if (decision === "decline") return change(tx, live, notify, "declined", "Выпуск черновика отклонён.");
      live.effect = decision;
      delete live.claimed;
      return change(tx, live, notify, "publishing");
    });
  }

  api.action(action(initiativeGenerate, {
    ...write,
    run: async (request, ctx) => {
      const scope = resolve(ctx.caller, initiativeGenerate.name, request);
      await backend.require(scope, request);
      const existing = read<Job>(ctx.db.client, keyFor(scope, request.key));
      if (existing) await backend.authorize(existing);
      return ctx.db.transaction((tx) => enqueue(tx, scope, request, notify));
    },
  }));
  api.action(action(initiativeGeneration, {
    ...query,
    run: async (input, ctx) => (await access(ctx.db, resolve(ctx.caller, initiativeGeneration.name, input), input.key)).item,
  }));
  api.action(action(initiativePreview, {
    ...query,
    run: async (input, ctx) => {
      const row = await access(ctx.db, resolve(ctx.caller, initiativePreview.name, input), input.key);
      const draft = row.draft;
      if (!draft) throw new Error("Draft not ready");
      return {
        generation: row.item, files: draft.files, checks: draft.checks, permissions: [...permissions(row.request).actions, ...(row.request.kind === "workflow" ? ["workflows"] : [])],
        source: draft.plan.source, audience: draft.audience, rows: draft.rows,
      };
    },
  }));
  api.action(action(initiativeReview, {
    ...write,
    run: (input, ctx) => decide(ctx.db, resolve(ctx.caller, initiativeReview.name, input), input.key,
      input.allow ? "publish" : "decline", input.digest),
  }));
  if (options.approve) api.action(action(initiativeApprove, {
    ...write,
    run: (input, ctx) => decide(ctx.db, resolve(ctx.caller, initiativeApprove.name, input), input.key,
      input.allow ? "approve" : "reject", input.version),
  }));
  api.action(action(initiativeRestore, {
    ...write,
    run: (input, ctx) => decide(ctx.db, resolve(ctx.caller, initiativeRestore.name, input), input.key, "restore", input.version),
  }));
  api.action(action(initiativeReport, {
    ...query,
    run: async (input, ctx) => {
      const scope = resolve(ctx.caller, initiativeReport.name, input);
      const row = await access(ctx.db, scope, input.key);
      if (row.request.kind !== "report" || row.item.phase !== "draft" || row.draft?.digest !== input.digest)
        throw new DeniedError("Private report unavailable");
      const { plan } = row.draft;
      const { source, rows } = await backend.source(scope, plan.source);
      const page = project(plan, source, rows, backend.now(), input);
      await backend.authorize(row);
      if (lookup(ctx.db.client, scope, input.key).seq !== row.seq) throw new DeniedError("Report superseded");
      return page;
    },
  }));
  api.action(action(initiativeDataset, {
    ...query,
    run: async (input, ctx) => {
      const viewer = resolve(ctx.caller, initiativeDataset.name, input);
      const row = release(ctx.db.client, input.id, input.digest);
      if (!row?.draft || row.item.id !== input.id || row.draft.digest !== input.digest ||
          row.item.phase !== "active" || !row.item.current || row.scope.namespace !== viewer.namespace ||
          (row.scope.user !== viewer.user && !row.draft.audience.includes(viewer.user)))
        throw new DeniedError("Dataset unavailable");
      await backend.require(viewer, row.request);
      const result = await backend.proof(row, undefined, viewer, input);
      await backend.require(viewer, row.request);
      const live = release(ctx.db.client, input.id, input.digest);
      if (live?.seq !== row.seq || !live.item.current) throw new DeniedError("Dataset superseded");
      return result;
    },
  }));
  return {
    fromProposal(tx: Tx, scope: Scope, request: GenerationRequest, basis: Basis) {
      enqueue(tx, scope, request, notify, basis);
    },
    async view(db: ActionDb, scope: Scope) {
      const jobs = list<Job>(db.client, scope, "generation");
      const visible: Generation[] = [];
      for (const row of jobs) if (await backend.visible(row)) visible.push(row.item);
      return visible;
    },
  };
}
