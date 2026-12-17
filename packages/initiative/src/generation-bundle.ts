import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppManifestSchema, type AppDetail } from "@niwa-labs/niwa-apps/records";
import { generatedDocument } from "./generated-document.ts";
import { Blueprint, type SourceDescription } from "./generator.ts";
import { DatasetRow, MAX_SOURCE_ROWS, type GenerationRequest, type ProjectionPage } from "./records.ts";

export type Draft = {
  plan: Blueprint;
  audience: string[];
  files: Record<string, string>;
  checks: string[];
  rows: number;
  digest: string;
  version: string;
};
export function permissions(request: GenerationRequest) {
  return { actions: ["initiative.dataset"], sessions: false, requests: false, files: false, workflows: request.kind === "workflow" };
}
export const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

// Mirror Apps' public content address so the expected version is known before crossing the publish boundary.
function versionOf(files: Record<string, string>) {
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    const bytes = Buffer.from(files[path]!);
    hash.update(path).update("\0").update(String(bytes.byteLength)).update("\0").update(bytes).update("\n");
  }
  return hash.digest("hex");
}

function workflowSource(aggregate: Blueprint["aggregate"]) {
  const formula = {
    total: "counts.reduce((sum,n) => sum+n, 0)",
    max: "Math.max(...counts)",
    mean: "counts.reduce((sum,n) => sum+n, 0) / counts.length",
  }[aggregate];
  return `export default workflow({
  description: "Compute the ${aggregate} of supplied group sizes",
  input: z.object({ counts: z.array(z.number().int().min(0).max(${MAX_SOURCE_ROWS})).min(1).max(${MAX_SOURCE_ROWS}) }),
  output: z.object({ groups: z.number(), value: z.number() }),
}, async ({ counts }) => ({ groups: counts.length, value: ${formula} }));
`;
}
function matches(row: DatasetRow, condition: NonNullable<Blueprint["filters"]>[number], now: number) {
  const value = row[condition.field];
  switch (condition.op) {
    case "eq": return value === condition.value;
    case "neq": return value !== condition.value;
    case "contains": return typeof value === "string" && value.toLowerCase().includes(condition.value.toLowerCase());
    case "lt": return typeof value === "number" && value < condition.value;
    case "gt": return typeof value === "number" && value > condition.value;
    case "missing": return value === null;
    case "present": return value != null;
    case "overdue":
    case "lastDays": {
      // Card dates are ISO strings, schedules use Unix milliseconds.
      const time = typeof value === "number" ? value :
        typeof value === "string" && /^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:\d\d))?$/.test(value) ? Date.parse(value) : NaN;
      return condition.op === "lastDays" ? time <= now && time >= now - condition.value * 86_400_000 : time < now;
    }
  }
}
export type ProjectionCursor = { offset?: number; snapshot?: string };
export function project(plan: Blueprint, source: SourceDescription, rows: DatasetRow[], now: number, cursor: ProjectionCursor = {}): ProjectionPage {
  const offset = cursor.offset ?? 0;
  if (rows.length > MAX_SOURCE_ROWS) throw new Error("Source exceeds the safe report size. Narrow the source.");
  if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && !cursor.snapshot))
    throw new Error("Invalid report continuation. Use the snapshot from the first page.");
  const fields = new Set(plan.columns.map((c) => c.field));
  if (source.id !== plan.source || fields.size !== plan.columns.length || !fields.has(plan.groupBy) ||
      !fields.has(plan.sortBy) || [...fields].some((f) => !source.fields.includes(f)) ||
      plan.filters?.some((filter) => !fields.has(filter.field)))
    throw new Error("Unapproved or inconsistent source fields");
  const selected: DatasetRow[] = [];
  for (const row of rows) {
    const pairs = [...fields].map((field) => {
      if (!Object.hasOwn(row, field)) throw new Error("Missing required source field");
      return [field, row[field]];
    });
    const item = DatasetRow.parse(Object.fromEntries(pairs));
    if (plan.filters?.some(condition => !matches(item, condition, now))) continue;
    selected.push(item);
  }
  const direction = plan.order === "asc" ? 1 : -1;
  const collator = new Intl.Collator("ru", { numeric: true });
  selected.sort((a, b) => direction * collator.compare(String(a[plan.sortBy] ?? ""), String(b[plan.sortBy] ?? "")));
  const total = selected.length;
  if (!cursor.snapshot && total <= 500) return { rows: selected, truncated: false };
  // No unrelated source column or excluded record contributes to this token.
  const snapshot = sha256(JSON.stringify(selected));
  if (cursor.snapshot !== undefined && cursor.snapshot !== snapshot)
    throw new Error("Report changed during pagination. Restart at the first page.");
  const page = selected.slice(offset, offset + 500);
  const next = offset + page.length;
  return { rows: page, total, snapshot, truncated: next < total, ...(next < total ? { nextOffset: next } : {}) };
}

export function buildDraft(
  id: string, request: GenerationRequest, blueprint: Blueprint, audience: string[], source: SourceDescription, rows: DatasetRow[],
  now: number,
): Draft {
  const plan = Blueprint.parse(blueprint);
  const projected = project(plan, source, rows, now);
  const workflow = request.kind === "workflow" ? workflowSource(plan.aggregate) : undefined;
  // Include all reviewed bytes and permissions. Replace the digest placeholder only after sealing the template.
  const digest = sha256(JSON.stringify([id,request,plan,audience,permissions(request),generatedDocument(id, "", plan),workflow]));
  const html = generatedDocument(id, digest, plan);
  const script = /<script>([\s\S]+?)<\/script>/.exec(html)?.[1];
  if (!script || html.split("<script>").length !== 2) throw new Error("Missing generated entry");
  new Bun.Transpiler({ loader: "js", target: "browser" }).transformSync(script);
  const files: Record<string,string> = { "index.html": html };
  const checks = [
    "Проверены доступные поля источника, группировка и сортировка.",
    projected.rows.length ? "Проверено чтение записей без сохранения их в приложении." : "Подходящих записей пока нет. Примерные данные не подставлялись.",
    "Сценарий страницы скомпилирован для браузера. На странице доступны только выбранные поля.",
  ];
  if (projected.truncated) checks.push("Проверена вся выборка. Данные выдаются по 500 строк с проверкой версии.");
  if (plan.filters?.length) checks.push("Условия отбора — " + JSON.stringify(plan.filters));
  if (workflow) {
    new Bun.Transpiler({ loader: "ts" }).transformSync(workflow);
    files["workflows/analyze.ts"] = workflow;
    checks.push("Скомпилирован расчёт по числам. Нет автозапуска, вызовов других действий и данных пользователя.");
  }
  return { plan, audience, files, checks, rows: projected.total ?? projected.rows.length, digest, version: versionOf(files) };
}

export function verifyRelease(home: string, detail: AppDetail, draft: Draft) {
  const { id, head, policy } = detail;
  if (detail.removed || head !== draft.version || detail.version !== head ||
      !detail.versions?.some((v) => v.version === head && v.approvalStatus === "approved" && v.active) ||
      policy.approvalStatus !== "approved" || !policy.approvedActions.includes("initiative.dataset") ||
      detail.entry !== "index.html" || detail.triggers.length || policy.external.length ||
      detail.reports?.some((r) => r.version === head && r.kind !== "custom"))
    throw new Error("The generated release is not healthy");
  const directory = join(home, "apps", id);
  const manifest = AppManifestSchema.parse(JSON.parse(readFileSync(join(directory, head + ".json"), "utf8")));
  const script = /<script>([\s\S]+?)<\/script>/.exec(draft.files["index.html"]!)?.[1];
  if (!script || manifest.scriptHashes?.length !== 1 ||
      manifest.scriptHashes[0] !== "'sha256-" + createHash("sha256").update(script, "utf8").digest("base64") + "'")
    throw new Error("The generated entry is not allowed by its content security policy");
  if (manifest.id !== id || manifest.version !== head || manifest.entry !== "index.html" ||
      manifest.builtEntry !== "_built/document.html" || manifest.title !== draft.plan.title ||
      manifest.permissions?.actions?.join() !== "initiative.dataset" || manifest.permissions.plugins?.length ||
      manifest.permissions.sessions || manifest.permissions.files || manifest.permissions.workflows !== !!draft.files["workflows/analyze.ts"] ||
      manifest.permissions.requests || manifest.permissions.external?.length || manifest.external?.length ||
      Object.keys(manifest.files).length !== Object.keys(draft.files).length ||
      readFileSync(join(directory, head, manifest.builtEntry), "utf8") !== draft.files["index.html"])
    throw new Error("Published bundle differs from its reviewed draft");
  for (const [file, text] of Object.entries(draft.files)) {
    const hash = sha256(text);
    if (manifest.files[file] !== hash || detail.bundleFiles?.[file] !== hash ||
        sha256(readFileSync(join(directory, head, file))) !== hash)
      throw new Error("Installed source digest mismatch");
  }
  const hasWorkflow = !!draft.files["workflows/analyze.ts"];
  if (policy.capabilities.workflows !== hasWorkflow || Object.keys(detail.workflowBindings).length !== Number(hasWorkflow) ||
      (hasWorkflow && (!detail.workflowBindings.analyze?.workflowId || !detail.workflowBindings.analyze.workflowVersion)))
    throw new Error("Missing immutable workflow binding");
}
