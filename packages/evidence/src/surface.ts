/**
 * Pure-server surface source, glance slice, and UI module manifest for `@niwa-labs/niwa-evidence`.
 *
 * Strictly React-free: imports only `@niwa-labs/niwa/surface/contract` and server-side evidence types.
 * Keyed by `subject`, invalidating only affected subjects on `evidence.attested`.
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
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import { Attested, type Attestation, type Claim } from "./records.ts";

export type EvidenceGateStatus = "failed" | "stale" | "covered" | "pending";

export interface EvidenceVerdictSummary {
  readonly name: string;
  readonly outcome: "pass" | "fail";
  readonly sha: string;
  readonly at: number;
}

export interface EvidencePrCoords {
  readonly repo: string;
  readonly number: number;
}

export interface EvidenceSubjectRow {
  readonly subject: string;
  readonly pr?: EvidencePrCoords;
  readonly total: number;
  readonly latestAt: number;
  readonly latestSeq: number;
  readonly latestSha?: string;
  readonly verdicts: readonly EvidenceVerdictSummary[];
  readonly failedVerdicts: readonly EvidenceVerdictSummary[];
  readonly passedVerdicts: readonly EvidenceVerdictSummary[];
  readonly hasMergeResult: boolean;
  readonly hasHeadOnlyCi: boolean;
  readonly staleCoverage: boolean;
  readonly staleReason?: "head-moved" | "not-merge-result" | "target-moved";
  readonly status: EvidenceGateStatus;
}

export interface EvidenceSurfaceDeps {
  /**
   * Read verified attestations from the evidence store.
   * When `subjects` is provided, only attestations for those exact subjects are queried.
   */
  readonly readVerified: (subjects?: readonly string[]) => readonly Attestation[];
  readonly uiEntry?: string;
}

export interface EvidenceSurfaceBundle {
  readonly gatesSource: Source<string, EvidenceSubjectRow, EvidenceSubjectRow>;
  readonly sources: readonly Source<any, any, any>[];
  readonly slices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
}

/** Match `<host>/<group>/<project...>/pr/<number>` subjects to canonical PR coordinates. */
const PR_SUBJECT_RE = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\/[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+)\/pr\/([1-9][0-9]*)$/;

/** Parse a PR subject string (`<host>/<path>/pr/<n>`) into `{ repo, number }`, or null for other subjects. */
export function parsePrSubject(subject: string): EvidencePrCoords | null {
  const match = PR_SUBJECT_RE.exec(subject);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  const number = Number(match[2]);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { repo: match[1], number };
}

function claimSourceSha(claim: Claim): string {
  return claim.kind === "ci" && claim.at === "merge-result" ? claim.sourceSha : claim.sha;
}

function shortRepoPath(repo: string): string {
  const parts = repo.split("/");
  return parts.at(-1) || repo;
}

/** Fold a subject's chronological verified attestations into a gate status summary row. */
export function summarizeSubjectAttestations(
  subject: string,
  attestations: readonly Attestation[],
): EvidenceSubjectRow | null {
  if (attestations.length === 0) return null;
  const sorted = [...attestations].sort((a, b) => a.seq - b.seq || a.at - b.at);
  const newest = sorted.at(-1)!;
  const latestSha = claimSourceSha(newest.claim);
  const latestAt = Math.max(...sorted.map((a) => a.at));
  const latestSeq = newest.seq;

  // Latest verdict per check name across the subject, and whether any verdict belongs to an older SHA.
  const latestByName = new Map<string, EvidenceVerdictSummary>();
  let hasMergeResultAtLatest = false;
  let hasHeadCiAtLatest = false;
  let hasAnyMergeResult = false;
  let latestMergeResultTargetSha: string | undefined;
  let sawOlderMergeResultSha = false;

  for (const one of sorted) {
    const claim = one.claim;
    if (claim.kind === "verdict") {
      latestByName.set(claim.name, {
        name: claim.name,
        outcome: claim.outcome,
        sha: claim.sha,
        at: one.at,
      });
    } else if (claim.at === "merge-result") {
      hasAnyMergeResult = true;
      if (claim.sourceSha === latestSha) {
        hasMergeResultAtLatest = true;
        if (latestMergeResultTargetSha !== undefined && latestMergeResultTargetSha !== claim.targetSha) {
          // Newer target SHA attested on same sourceSha; keep latest targetSha.
        }
        latestMergeResultTargetSha = claim.targetSha;
      } else {
        sawOlderMergeResultSha = true;
      }
    } else if (claim.at === "head") {
      if (claim.sha === latestSha) {
        hasHeadCiAtLatest = true;
      }
    }
  }

  const verdicts = [...latestByName.values()];
  const failedVerdicts = verdicts.filter((v) => v.outcome === "fail");
  const passedVerdicts = verdicts.filter((v) => v.outcome === "pass");

  const hasStaleVerdict = verdicts.some((v) => v.sha !== latestSha);
  const hasHeadOnlyCi = hasHeadCiAtLatest && !hasMergeResultAtLatest;
  let staleReason: EvidenceSubjectRow["staleReason"];
  if (hasStaleVerdict || (sawOlderMergeResultSha && !hasMergeResultAtLatest)) {
    staleReason = "head-moved";
  } else if (hasHeadOnlyCi && (hasAnyMergeResult || verdicts.length > 0)) {
    staleReason = "not-merge-result";
  }
  const staleCoverage = staleReason !== undefined;

  let status: EvidenceGateStatus;
  if (failedVerdicts.length > 0) {
    status = "failed";
  } else if (staleCoverage) {
    status = "stale";
  } else if (hasMergeResultAtLatest || passedVerdicts.length > 0 || hasHeadCiAtLatest) {
    status = "covered";
  } else {
    status = "pending";
  }

  const pr = parsePrSubject(subject);
  return {
    subject,
    ...(pr === null ? {} : { pr }),
    total: sorted.length,
    latestAt,
    latestSeq,
    latestSha,
    verdicts,
    failedVerdicts,
    passedVerdicts,
    hasMergeResult: hasMergeResultAtLatest,
    hasHeadOnlyCi,
    staleCoverage,
    ...(staleReason === undefined ? {} : { staleReason }),
    status,
  };
}

function groupBySubject(items: readonly Attestation[]): EvidenceSubjectRow[] {
  const bySubject = new Map<string, Attestation[]>();
  for (const item of items) {
    const bucket = bySubject.get(item.subject);
    if (bucket === undefined) bySubject.set(item.subject, [item]);
    else bucket.push(item);
  }
  const rows: EvidenceSubjectRow[] = [];
  for (const [subject, list] of bySubject) {
    const summary = summarizeSubjectAttestations(subject, list);
    if (summary !== null) rows.push(summary);
  }
  return rows.sort((a, b) => b.latestSeq - a.latestSeq || (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0));
}

function redactForPublicLine(row: EvidenceSubjectRow): EvidenceSubjectRow {
  return {
    subject: row.subject,
    ...(row.pr === undefined ? {} : { pr: row.pr }),
    total: row.total,
    latestAt: row.latestAt,
    latestSeq: row.latestSeq,
    ...(row.latestSha === undefined ? {} : { latestSha: row.latestSha }),
    verdicts: row.verdicts.map((v, idx) => ({ ...v, name: `check-${String(idx + 1)}` })),
    failedVerdicts: row.failedVerdicts.map((v, idx) => ({ ...v, name: `check-${String(idx + 1)}` })),
    passedVerdicts: row.passedVerdicts.map((v, idx) => ({ ...v, name: `check-${String(idx + 1)}` })),
    hasMergeResult: row.hasMergeResult,
    hasHeadOnlyCi: row.hasHeadOnlyCi,
    staleCoverage: row.staleCoverage,
    ...(row.staleReason === undefined ? {} : { staleReason: row.staleReason }),
    status: row.status,
  };
}

/** Build the pure-server evidence surface source, glance slice, and UI module manifest. */
export function createEvidenceSurface(deps: EvidenceSurfaceDeps): EvidenceSurfaceBundle {
  const uiEntry = deps.uiEntry ?? fileURLToPath(new URL("./ui/index.tsx", import.meta.url));

  const gatesSource = defineSource<string, EvidenceSubjectRow, EvidenceSubjectRow>({
    id: "evidence.gates",
    warmPartitions: ["default"],
    key: (row) => row.subject,
    affected(commit: Commit): readonly Change<string>[] {
      const subjects = new Set<string>();
      for (const rec of commit.records) {
        if (rec.type !== Attested.name) continue;
        if (rec.data !== null && typeof rec.data === "object") {
          const subject = (rec.data as Record<string, unknown>)["subject"];
          if (typeof subject === "string" && subject.length > 0) {
            subjects.add(subject);
          }
        }
      }
      return subjects.size === 0 ? [] : [{ kind: "keys", keys: [...subjects] }];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<EvidenceSubjectRow> {
      const items = deps.readVerified();
      const rows = groupBySubject(items);
      return { rows, rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    lookup(keys: readonly string[], at: ReadSnapshot): Batch<EvidenceSubjectRow> {
      if (keys.length === 0) {
        return { rows: [], rev: `seq:${String(at.seq)}`, observedAt: at.at };
      }
      const items = deps.readVerified(keys);
      const rows = groupBySubject(items);
      return { rows, rev: `seq:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: EvidenceSubjectRow): EvidenceSubjectRow | null {
      if (!auth.isOwner && !auth.canCall("evidence.list") && !auth.canCall("evidence.covers")) {
        return null;
      }
      return auth.audience === "publicLine" ? redactForPublicLine(row) : row;
    },
    inScope(scope: ResolvedScope): boolean {
      return scope.kind !== "empty";
    },
  });

  const gatesSlice = defineSlice<EvidenceSubjectRow>({
    id: "evidence.gates",
    source: gatesSource,
    title: "Evidence Gates",
    more: target.screen("evidence.gates"),
    scopeMode: "any",
    project(row: EvidenceSubjectRow, ctx: SliceContext): Item {
      const subjectLabel =
        row.pr !== undefined
          ? `${shortRepoPath(row.pr.repo)}!${String(row.pr.number)}`
          : ctx.audience === "publicLine"
            ? "evidence subject"
            : row.subject;

      const measures: Measure[] = [
        { kind: "phase", name: row.status },
        { kind: "count", value: row.total, label: "attestations" },
        { kind: "time", at: row.latestAt, meaning: "since", label: "last attested" },
      ];
      if (row.failedVerdicts.length > 0) {
        measures.push({ kind: "count", value: row.failedVerdicts.length, label: "failed" });
      }
      if (row.latestSha !== undefined) {
        measures.push({ kind: "phase", name: `sha:${row.latestSha.slice(0, 8)}` });
      }

      const title =
        row.status === "failed"
          ? ctx.audience === "publicLine"
            ? `${subjectLabel} · ${String(row.failedVerdicts.length)} failed gate(s)`
            : `${subjectLabel} · failed: ${row.failedVerdicts.map((v) => v.name).join(", ")}`
          : row.status === "stale"
            ? `${subjectLabel} · stale coverage (${row.staleReason ?? "stale"})`
            : `${subjectLabel} · evidence covered`;

      const subtitleParts: string[] = [
        `${String(row.total)} attestation(s)`,
        ...(row.hasMergeResult ? ["merge-result CI"] : row.hasHeadOnlyCi ? ["head-only CI"] : []),
        ...(row.passedVerdicts.length > 0 ? [`${String(row.passedVerdicts.length)} pass`] : []),
        ...(row.failedVerdicts.length > 0 ? [`${String(row.failedVerdicts.length)} fail`] : []),
        ...(row.latestSha === undefined ? [] : [row.latestSha.slice(0, 8)]),
      ];

      const openTarget =
        row.pr !== undefined
          ? target.pr(row.pr.repo, row.pr.number, { section: "evidence" })
          : target.screen("evidence.gates", { subject: row.subject });

      return {
        id: `evidence.gate:${row.subject}`,
        subject:
          row.pr !== undefined
            ? { kind: "pr", repo: row.pr.repo, number: row.pr.number }
            : { kind: "evidence", id: row.subject },
        severity: row.status === "failed" ? "act" : row.status === "stale" ? "notice" : "info",
        short: `${subjectLabel} · ${row.status}`,
        title,
        subtitle: subtitleParts.join(" · "),
        origin: "system",
        measures,
        open: openTarget,
        commands: ["evidence.list", "evidence.covers", "evidence.attest"],
        slice: "evidence.gates",
        sortAt: row.latestAt,
      };
    },
  });

  const uiModule = defineUiModule({
    id: "evidence",
    entry: uiEntry,
    screens: [
      {
        id: "evidence.gates",
        title: "Evidence Gates",
        description: "Attestations per subject, standing verification, and coverage checker",
        params: z.object({
          subject: z.string().optional(),
          repo: z.string().optional(),
          number: z.coerce.number().int().positive().optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: ["evidence.list", "evidence.covers", "evidence.attest"],
      },
    ],
    related: [
      {
        kind: "pr",
        section: "evidence",
        title: "Evidence",
        screen: "evidence.gates",
      },
    ],
  });

  return {
    gatesSource,
    sources: [gatesSource],
    slices: [gatesSlice],
    uiModule,
  };
}
