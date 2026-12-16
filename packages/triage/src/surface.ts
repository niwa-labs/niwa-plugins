/**
 * Pure-server surface source, glance slice, and UI module manifest for `@niwa-labs/niwa-triage`.
 *
 * Strictly React-free: imports only `@niwa-labs/niwa/surface/contract` and server-side triage types.
 * Keyed by report `id`, invalidating only that report's id on `triage.reported`, and projecting
 * the latest diagnosis per subject with summary redaction for `publicLine`.
 */

import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Batch,
  type Change,
  type Commit,
  type Item,
  type Measure,
  type ReadContext,
  type ReadSnapshot,
  type ResolvedScope,
  type Severity,
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import {
  TriageCategory,
  TriageIdSchema,
  TriageReported,
  TriageTier,
  type TriageId,
  type TriageReport,
} from "./records.ts";

export interface TriageDiagnosisRow {
  readonly report: TriageReport;
  readonly seq: number;
  readonly isLatestForSubject: boolean;
}

export interface TriageSurfaceDeps {
  /**
   * Read triage report rows from the store.
   * When `ids` is provided, only those exact report ids are queried.
   */
  readonly readReports: (ids?: readonly TriageId[]) => readonly TriageDiagnosisRow[];
  readonly uiEntry?: string;
}

export interface TriageSurfaceBundle {
  readonly diagnosesSource: Source<TriageId, TriageDiagnosisRow, TriageDiagnosisRow>;
  readonly sources: readonly Source<any, any, any>[];
  readonly slices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
}

function severityOfCategory(category: TriageCategory): Severity {
  switch (category) {
    case "shielded-cancel":
    case "workflow-error":
    case "box-denied":
    case "auth-or-quota":
      return "urgent";
    case "looping":
    case "silent-stall":
    case "context-limit":
    case "rate-limited":
      return "act";
    case "waiting-human":
    case "transient-error":
    case "unknown":
      return "notice";
    case "recovered":
      return "info";
  }
}

function parseTriageSubject(
  subject: string,
): { readonly kind: "run"; readonly id: string } | { readonly kind: "session"; readonly id: string } {
  if (subject.startsWith("run:")) {
    return { kind: "run", id: subject.slice("run:".length) };
  }
  const id = subject.startsWith("session:") ? subject.slice("session:".length) : subject;
  return { kind: "session", id };
}

function redactForPublicLine(row: TriageDiagnosisRow): TriageDiagnosisRow {
  const { report } = row;
  return {
    seq: row.seq,
    isLatestForSubject: row.isLatestForSubject,
    report: {
      id: report.id,
      subject: report.subject,
      trigger: report.trigger,
      tier: report.tier,
      durationMs: report.durationMs,
      at: report.at,
      verdict: {
        category: report.verdict.category,
        confidence: report.verdict.confidence,
        summary: `Diagnosis: ${report.verdict.category}`,
        recommendedAction: report.verdict.recommendedAction,
        evidence: [],
      },
    },
  };
}

/** Build the pure-server triage surface source, diagnoses slice, and UI module manifest. */
export function createTriageSurface(deps: TriageSurfaceDeps): TriageSurfaceBundle {
  const uiEntry = deps.uiEntry ?? fileURLToPath(new URL("./ui/index.tsx", import.meta.url));

  const diagnosesSource = defineSource<TriageId, TriageDiagnosisRow, TriageDiagnosisRow>({
    id: "triage.diagnoses",
    warmPartitions: ["default"],
    key: (row) => row.report.id,
    affected(commit: Commit): readonly Change<TriageId>[] {
      const ids = new Set<TriageId>();
      for (const rec of commit.records) {
        if (rec.type !== TriageReported.name) continue;
        if (rec.data !== null && typeof rec.data === "object") {
          const parsed = TriageIdSchema.safeParse((rec.data as Record<string, unknown>)["id"]);
          if (parsed.success) ids.add(parsed.data);
        }
      }
      return ids.size === 0 ? [] : [{ kind: "keys", keys: [...ids] }];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<TriageDiagnosisRow> {
      const rows = deps.readReports();
      return { rows, rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys: readonly TriageId[], at: ReadSnapshot): Batch<TriageDiagnosisRow> {
      if (keys.length === 0) {
        return { rows: [], rev: `seq:${String(at.seq)}`, observedAt: at.at };
      }
      const rows = deps.readReports(keys);
      return { rows, rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: TriageDiagnosisRow): TriageDiagnosisRow | null {
      if (!auth.isOwner && !auth.canCall("triage.list") && !auth.canCall("triage.get")) {
        return null;
      }
      return auth.audience === "publicLine" ? redactForPublicLine(row) : row;
    },
    inScope(scope: ResolvedScope): boolean {
      return scope.kind !== "empty";
    },
  });

  const diagnosesSlice = defineSlice<TriageDiagnosisRow>({
    id: "triage.diagnoses",
    source: diagnosesSource,
    title: "Triage Diagnoses",
    more: target.screen("triage.diagnoses"),
    scopeMode: "any",
    select: (row) => row.isLatestForSubject,
    project(row: TriageDiagnosisRow, ctx: SliceContext): Item {
      const { report } = row;
      const parsed = parseTriageSubject(report.subject);
      const isPublic = ctx.audience === "publicLine";

      const measures: Measure[] = [
        { kind: "phase", name: report.verdict.category },
        { kind: "phase", name: `confidence:${report.verdict.confidence}` },
        { kind: "phase", name: `tier:${report.tier}` },
        { kind: "time", at: report.at, meaning: "since", label: "diagnosed" },
      ];

      const subtitle = isPublic
        ? `${report.id} · ${report.verdict.category} · ${report.verdict.confidence} · ${report.tier}`
        : `${report.subject} · ${report.verdict.category} · ${report.verdict.confidence} · ${report.tier}`;

      return {
        id: `triage.diagnosis:${report.id}`,
        subject:
          parsed.kind === "run"
            ? { kind: "run", id: parsed.id }
            : { kind: "session", id: parsed.id },
        decisionKey: `triage:${report.subject}`,
        severity: severityOfCategory(report.verdict.category),
        short: `${report.verdict.category} (${report.verdict.confidence}/${report.tier})`,
        title: isPublic ? `Diagnosis: ${report.verdict.category}` : report.verdict.summary,
        subtitle,
        origin: report.tier === "agent" ? "agent" : "system",
        measures,
        open: target.screen("triage.diagnoses", { id: report.id }),
        commands: ["triage.get", "triage.list", "triage.analyze"],
        slice: "triage.diagnoses",
        ...(parsed.kind === "run" ? { run: parsed.id } : { session: parsed.id }),
        sortAt: report.at,
      };
    },
  });

  const uiModule = defineUiModule({
    id: "triage",
    entry: uiEntry,
    screens: [
      {
        id: "triage.diagnoses",
        title: "Triage Diagnoses",
        description: "Shadow root-cause diagnoses for stuck sessions and paused workflow runs",
        params: z.object({
          id: z.string().optional(),
          subject: z.string().optional(),
          category: TriageCategory.optional(),
          tier: TriageTier.optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: ["triage.list", "triage.get", "triage.analyze"],
      },
    ],
    related: [
      { kind: "session", section: "triage", title: "Triage", screen: "triage.diagnoses" },
      { kind: "run", section: "triage", title: "Triage", screen: "triage.diagnoses" },
    ],
  });

  return {
    diagnosesSource,
    sources: [diagnosesSource],
    slices: [diagnosesSlice],
    uiModule,
  };
}
