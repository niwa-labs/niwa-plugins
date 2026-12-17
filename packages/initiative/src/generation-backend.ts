import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeniedError } from "@niwa-labs/niwa/core";
import {
  AppActivateOutput, AppApproveOutput, AppAudience, AppDetailSchema, AppListOutput, AppPublishOutput,
} from "@niwa-labs/niwa-apps/records";
import { GenerationPlan, type GenerationOptions, type SourceDescription } from "./generator.ts";
import { buildDraft, permissions, project, verifyRelease, type Draft, type ProjectionCursor } from "./generation-bundle.ts";
import type { Basis, Job } from "./generation-state.ts";
import type { DatasetRow, GenerationRequest, Scope } from "./records.ts";

type Source = SourceDescription & { read(scope: Scope): DatasetRow[] | Promise<DatasetRow[]> };
export class GenerationGap extends Error {}
export class Backend {
  readonly catalog: Source[];
  constructor(
    readonly options: GenerationOptions,
    readonly home: () => string,
    readonly now: () => number,
    builtins: Source[],
    readonly evidence: (scope: Scope, basis: Basis) => boolean,
  ) {
    if ([options.authorize, options.generate, options.apps].some((fn) => typeof fn !== "function") ||
        [options.approve, options.audience].some((fn) => fn !== undefined && typeof fn !== "function"))
      throw new Error("Generation requires explicit authorization, a generator and an Apps client");
    this.catalog = [...builtins, ...(options.sources ?? [])];
    if (this.catalog.length > 32 || new Set(this.catalog.map((v) => v.id)).size !== this.catalog.length ||
        this.catalog.some((s) => !s.title.trim() || s.title.length > 300 || typeof s.read !== "function" ||
          !s.fields.length || s.fields.length > 64 ||
          new Set(s.fields).size !== s.fields.length ||
          [s.id,...s.fields].some((f) => !/^[a-zA-Z][a-zA-Z0-9._:-]{0,127}$/.test(f) ||
            ["prototype","constructor","__proto__"].includes(f))))
      throw new Error("Invalid or duplicate generation source");
  }
  async require(scope: Scope, request: GenerationRequest, basis?: Basis) {
    if (await this.options.authorize(scope, structuredClone(request)) !== true || (basis && !this.evidence(scope, basis)))
      throw new DeniedError("Generation authority unavailable");
  }
  async audience(scope: Scope) {
    return AppAudience.parse(this.options.audience ? await this.options.audience(scope) : ["owner"]).sort();
  }
  async authorize(row: Job) {
    await this.require(row.scope, row.request, row.basis);
    if (row.draft && JSON.stringify(await this.audience(row.scope)) !== JSON.stringify(row.draft.audience))
      throw new DeniedError("Generation audience changed");
  }
  async visible(row: Job) {
    try {
      await this.authorize(row);
      return true;
    } catch (error) {
      if (!(error instanceof DeniedError)) console.error("initiative: could not refresh generation access. Check identity and source policy.");
      return false;
    }
  }
  async source(scope: Scope, id: string) {
    const source = this.catalog.find((s) => s.id === id);
    if (!source) throw new GenerationGap("Источник «" + id + "» недоступен. Нужен разрешённый источник с запрошенными полями.");
    let rows: DatasetRow[];
    try {
      rows = await source.read(scope);
      if (!Array.isArray(rows)) throw new Error("Expected source rows");
    } catch {
      console.error("initiative: source unavailable. Check the generation source adapter and viewer grants.");
      throw new GenerationGap("Источник недоступен. Проверьте подключение и разрешение на чтение.");
    }
    return { source, rows };
  }
  async build(row: Job, prior?: Job) {
    await this.authorize(row);
    if (prior) {
      await this.authorize(prior);
      await this.proof(prior);
    }
    const { subject, expected, kind } = row.request;
    const audience = await this.audience(row.scope);
    if (prior && JSON.stringify(audience) !== JSON.stringify(prior.draft!.audience))
      throw new DeniedError("A revision cannot change its audience");
    await this.authorize(row);
    const plan = GenerationPlan.parse(await this.options.generate(row.scope, {
      subject, expected, kind,
      sources: this.catalog.map(({ id, title, fields }) => ({ id, title, fields: [...fields] })),
      ...(prior ? { previous: structuredClone(prior.draft!.plan) } : {}),
    }));
    if ("unavailable" in plan) {
      const need = {
        source: "Нужно подключить подходящий источник данных.",
        field: "Нужно добавить поле в разрешённое представление источника.",
        calculation: "Нужно добавить проверенный способ расчёта.",
        server: "Нужна отдельная задача на разработку серверной части.",
        permission: "Владелец источника должен проверить разрешение на чтение.",
      }[plan.need ?? "source"];
      throw new GenerationGap(plan.unavailable + " " + need);
    }
    await this.authorize(row);
    const { source, rows } = await this.source(row.scope, plan.source);
    const draft = buildDraft(row.item.id, row.request, plan, audience, source, rows, this.now());
    await this.authorize({ ...row, draft });
    return draft;
  }
  async detail(row: Job) {
    const { scope, item, draft } = row;
    await this.authorize(row);
    const detail = AppDetailSchema.parse(await this.options.apps(scope, "app.get", {
      id: item.id, versions: true, versionDigest: draft!.version, detail: "full", includeReports: true, reportLimit: 100,
    }));
    if (detail.id !== item.id || detail.removed || JSON.stringify(detail.audience) !== JSON.stringify(draft!.audience))
      throw new DeniedError("Missing or differently scoped release");
    return detail;
  }
  async proof(row: Job, detail?: Awaited<ReturnType<Backend["detail"]>>, viewer = row.scope, cursor?: ProjectionCursor) {
    const draft = row.draft!;
    await this.authorize(row);
    const { source, rows } = await this.source(viewer, draft.plan.source);
    const page = project(draft.plan, source, rows, this.now(), cursor);
    // A slow source read must not release data or issue a receipt for a head that changed while fetching it.
    const active = await this.detail(row);
    if (detail && active.generation !== detail.generation) throw new Error("Active generation changed during verification");
    verifyRelease(this.options.appsHome ?? this.home(), active, draft);
    await this.authorize(row);
    return page;
  }
  async preflight(row: Job, prior?: Job) {
    // expectedHead:null alone also matches removed and still-pending apps. Refuse both.
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      await this.authorize(row);
      const page = AppListOutput.parse(await this.options.apps(row.scope, "app.list", {
        includeRemoved:true, limit:100, ...(cursor ? { cursor } : {}),
      }));
      const entry = page.apps.find((v) => v.id === row.item.id);
      if (entry) {
        if (!prior || entry.removed || entry.pendingApprovalCount || entry.head !== prior.draft!.version)
          throw new GenerationGap("Версия или очередь публикаций изменилась. Сначала проверьте текущее приложение.");
        await this.proof(prior);
        return;
      }
      if ((page.hasMore && !page.nextCursor) || (page.nextCursor && seen.has(page.nextCursor)))
        throw new GenerationGap("Список приложений неполон. Проверьте подключение к каталогу приложений.");
      cursor = page.nextCursor;
      if (cursor) seen.add(cursor);
    } while (cursor);
    if (prior) throw new GenerationGap("Предыдущее приложение больше недоступно.");
  }
  async stage(row: Job, draft: Draft, current: () => boolean) {
    const { source, rows } = await this.source(row.scope, draft.plan.source);
    const checked = buildDraft(row.item.id, row.request, draft.plan, draft.audience, source, rows, this.now());
    if (draft.digest !== checked.digest || draft.version !== checked.version ||
        JSON.stringify(draft.files) !== JSON.stringify(checked.files)) throw new Error("Draft has changed");
    const dir = mkdtempSync(join(tmpdir(), "initiative-draft-"));
    try {
      writeFileSync(join(dir,"index.html"), checked.files["index.html"]!, { mode: 0o600 });
      if (checked.files["workflows/analyze.ts"]) {
        mkdirSync(join(dir,"workflows"), { mode: 0o700 });
        writeFileSync(join(dir,"workflows","analyze.ts"), checked.files["workflows/analyze.ts"], { mode: 0o600 });
      }
      await this.authorize(row);
      if (!current()) throw new DeniedError("Draft superseded");
      const result = AppPublishOutput.parse(await this.options.apps(row.scope, "app.publish", {
        id: row.item.id, dir, createOnly: !row.request.update, title: checked.plan.title, description: checked.plan.description,
        audience: [...checked.audience], permissions: permissions(row.request), expectedHead: row.request.update?.expectedHead ?? null,
      }));
      if (result.id !== row.item.id || result.version !== draft.version ||
          result.previousVersion !== row.request.update?.expectedHead) throw new Error("Unexpected release");
    } finally {
      rmSync(dir, { recursive:true, force:true });
    }
  }
  async execute(row: Job, prior: Job | undefined, current: () => boolean) {
    const draft = row.draft!;
    await this.authorize(row);
    if (row.effect === "publish") {
      await this.preflight(row, prior);
      await this.stage(row, draft, current);
      return;
    }
    const detail = await this.detail(row);
    const id = row.item.id, version = draft.version;
    if (row.effect === "restore" && prior?.draft) {
      await this.authorize(prior);
      if (detail.head !== version) throw new GenerationGap("Активная версия изменилась. Восстановление остановлено.");
      await this.authorize(row);
      if (!current()) throw new DeniedError("Restore superseded");
      const result = AppActivateOutput.parse(await this.options.apps(row.scope, "app.activate", {
        id, version: prior.draft.version, expectedHead: version,
      }));
      if (result.id !== id || result.version !== prior.draft.version || result.previousVersion !== version)
        throw new Error("Unexpected restore");
      return;
    }
    if (!this.options.approve || (row.effect !== "approve" && row.effect !== "reject") ||
        detail.head !== row.request.update?.expectedHead ||
        !detail.versions?.some((v) => v.version === version && v.approvalStatus === "pendingApproval"))
      throw new GenerationGap("Ожидаемая версия больше не находится на согласовании.");
    await this.authorize(row);
    if (!current()) throw new DeniedError("Approval superseded");
    const result = AppApproveOutput.parse(await this.options.approve(row.scope, {
      id, version, approve: row.effect === "approve", expectedHead: row.request.update?.expectedHead ?? null,
    }));
    if (result.id !== id || result.version !== version) throw new Error("Unexpected approval");
  }
}
