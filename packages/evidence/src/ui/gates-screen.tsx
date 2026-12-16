/** Trusted `evidence.gates` screen: attestations per subject, standing checks, and interactive coverage verifier. */

import { useCallback, useEffect, useState, type ReactElement } from "react";

import { isPrRef } from "@niwa-labs/niwa/surface/contract";
import {
  defineScreen,
  useAction,
  useLive,
  useNiwa,
  type ScreenComponentProps,
} from "@niwa-labs/niwa/ui";
import { Button, CopyValue, DataValue, EmptyState, PageHeading, PageSection, StateRing } from "@niwa-labs/niwa/ui-kit";

import type { Attestation, ListedAttestation, Requirement, Uncovered } from "../records.ts";
import {
  EMPTY_FORM,
  UNCOVERED_TEXT,
  bySubject,
  claimText,
  prSubject,
  requirementFromForm,
  requirementOf,
  who,
  type RequirementForm,
} from "./coverage.ts";

export interface EvidenceGatesParams extends Record<string, unknown> {
  readonly subject?: string;
  readonly repo?: string;
  readonly number?: number | string;
}

interface EvidenceCoversResult {
  readonly covered: boolean;
  readonly by?: readonly string[];
  readonly byCount?: number;
  readonly hasMore?: true;
  readonly why?: Uncovered;
}

interface EvidenceListResult {
  readonly subject?: string;
  readonly items: readonly ListedAttestation[];
  readonly nextCursor?: string;
}

function withSubjects(items: readonly ListedAttestation[], fallbackSubject?: string): Attestation[] {
  const out: Attestation[] = [];
  for (const item of items) {
    const subject = item.subject ?? fallbackSubject;
    if (subject !== undefined) out.push({ ...item, subject });
  }
  return out;
}

function resolveInitialSubject(
  params: EvidenceGatesParams,
  target?: ScreenComponentProps<EvidenceGatesParams>["target"],
): string | undefined {
  if (typeof params.subject === "string" && params.subject.trim() !== "") return params.subject.trim();
  if (typeof params.repo === "string" && params.number !== undefined) {
    const num = typeof params.number === "number" ? params.number : Number(params.number);
    if (Number.isSafeInteger(num) && num > 0) return prSubject(params.repo, num);
  }
  if (target?.type === "entity" && isPrRef(target.ref)) {
    return prSubject(target.ref.repo, target.ref.number);
  }
  return undefined;
}

function Standing({ attestation }: { readonly attestation: Attestation }): ReactElement {
  const client = useNiwa();
  const [result, setResult] = useState<EvidenceCoversResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const check = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.call<EvidenceCoversResult>("evidence.covers", {
        requirement: requirementOf(attestation),
        includeBy: true,
        limit: 100,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, attestation]);

  useEffect(() => {
    void check();
  }, [check]);

  if (loading) return <span>Checking standing…</span>;
  if (error !== null || result === null) return <span>Failed to check standing</span>;
  if (!result.covered) return <span>{UNCOVERED_TEXT[result.why ?? "none"]}</span>;
  const ids = result.by ?? [];
  return <span>{ids.includes(attestation.id) ? "Covers requirement" : "Superseded by another attestation"}</span>;
}

function AttestationRow({ attestation }: { readonly attestation: Attestation }): ReactElement {
  const failed = attestation.claim.kind === "verdict" && attestation.claim.outcome === "fail";
  return (
    <li
      data-slot="attestation-row"
      data-kind={attestation.claim.kind}
      className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 py-3"
    >
      <StateRing state={failed ? "failed" : "done"} label={failed ? "Check failed" : "Attested"} />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="break-words text-sm font-medium">{claimText(attestation.claim)}</p>
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Author {who(attestation.author)}</span>
          <time dateTime={new Date(attestation.at).toISOString()}>{new Date(attestation.at).toLocaleString()}</time>
          <CopyValue value={attestation.id} />
        </p>
        <p className="text-xs text-muted-foreground">
          <Standing attestation={attestation} />
        </p>
      </div>
    </li>
  );
}

function Field({
  label,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}): ReactElement {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      {label}
      <input
        className="h-8 rounded-md border bg-background px-2 font-mono text-sm text-foreground"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function CoverageCheck({ defaultSubject }: { readonly defaultSubject?: string }): ReactElement {
  const [form, setForm] = useState<RequirementForm>({
    ...EMPTY_FORM,
    subject: defaultSubject ?? "",
  });
  const covers = useAction<{ requirement: Requirement; includeBy: true }, EvidenceCoversResult>("evidence.covers");
  const parsed = requirementFromForm(form);

  useEffect(() => {
    if (defaultSubject !== undefined) {
      setForm((prev) => (prev.subject === "" ? { ...prev, subject: defaultSubject } : prev));
    }
  }, [defaultSubject]);

  const set = (change: Partial<RequirementForm>): void => setForm((prev) => ({ ...prev, ...change }));

  return (
    <PageSection title="Verify coverage requirement">
      <div data-slot="coverage-check" className="flex flex-col gap-3 rounded-lg border bg-card p-3">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Requirement kind
          <select
            className="h-8 rounded-md border bg-background px-2 text-sm text-foreground"
            value={form.kind}
            onChange={(event) => set({ kind: event.target.value as RequirementForm["kind"] })}
          >
            <option value="merge-result">Green merge-result pipeline</option>
            <option value="head">Green head pipeline</option>
            <option value="verdict">Passing check verdict</option>
          </select>
        </label>
        <Field label="Subject" value={form.subject} onChange={(subject) => set({ subject })} />
        <Field
          label={form.kind === "merge-result" ? "Source commit SHA" : "Commit SHA"}
          value={form.sha}
          onChange={(sha) => set({ sha })}
        />
        {form.kind === "merge-result" ? (
          <Field label="Target commit SHA" value={form.targetSha} onChange={(targetSha) => set({ targetSha })} />
        ) : null}
        {form.kind === "verdict" ? (
          <Field label="Check name" value={form.name} onChange={(name) => set({ name })} />
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            size="sm"
            disabled={"problem" in parsed || covers.pending}
            onClick={() => {
              if ("requirement" in parsed) {
                void covers.call({ requirement: parsed.requirement, includeBy: true });
              }
            }}
          >
            {covers.pending ? "Checking…" : "Verify coverage"}
          </Button>
          {"problem" in parsed ? <span className="text-xs text-muted-foreground">{parsed.problem}</span> : null}
        </div>
        {covers.error !== null ? (
          <p role="alert" className="text-xs text-destructive">
            {covers.error.message}
          </p>
        ) : null}
        {covers.data === null ? null : covers.data.covered ? (
          <p role="status" className="flex flex-wrap items-center gap-2 text-sm">
            Covered by {(covers.data.by ?? []).map((id) => <CopyValue key={id} value={id} />)}
            {covers.data.hasMore && covers.data.byCount !== undefined ? (
              <span>(total {covers.data.byCount})</span>
            ) : null}
          </p>
        ) : (
          <p role="status" className="text-sm text-destructive">
            Requirement not covered. {UNCOVERED_TEXT[covers.data.why ?? "none"]}
          </p>
        )}
      </div>
    </PageSection>
  );
}

export function EvidenceGatesView({ params, layout, target }: ScreenComponentProps<EvidenceGatesParams>): ReactElement {
  const client = useNiwa();
  const scopedSubject = resolveInitialSubject(params, target);
  const [items, setItems] = useState<Attestation[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await client.call<EvidenceListResult>("evidence.list", {
        ...(scopedSubject === undefined ? {} : { subject: scopedSubject }),
        limit: 100,
      });
      setItems(withSubjects(page.items, page.subject ?? scopedSubject));
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, scopedSubject]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("evidence", {
    onEvent: () => {
      void load();
    },
  });

  const loadMore = async (): Promise<void> => {
    if (nextCursor === undefined || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await client.call<EvidenceListResult>("evidence.list", {
        ...(scopedSubject === undefined ? {} : { subject: scopedSubject }),
        limit: 100,
        cursor: nextCursor,
      });
      const more = withSubjects(page.items, page.subject ?? scopedSubject);
      setItems((prev) => {
        const seen = new Set(prev.map((one) => one.id));
        return [...prev, ...more.filter((one) => !seen.has(one.id))];
      });
      setNextCursor(page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  };

  const compact = layout === "card";

  return (
    <div className="flex min-w-0 flex-col gap-5" data-screen="evidence.gates" data-layout={layout}>
      {!compact ? (
        <PageHeading
          title="Evidence Gates"
          meta={scopedSubject ? `Attestations for ${scopedSubject}` : "Recorded code and pipeline attestations"}
        />
      ) : null}

      <PageSection title="Attestations">
        {loading ? (
          <p className="text-sm text-muted-foreground">Loading attestations…</p>
        ) : error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            Failed to load attestations: {error}
          </p>
        ) : items.length === 0 ? (
          <EmptyState title="No attestations recorded">
            <p>Pipeline and verdict attestations will appear here as checks complete.</p>
          </EmptyState>
        ) : (
          <>
            {bySubject(items).map((group) => (
              <section key={group.subject} data-slot="subject" className="flex min-w-0 flex-col gap-1">
                <h4 className="text-xs font-semibold text-muted-foreground">
                  <DataValue value={group.subject} />
                </h4>
                <ul className="divide-y rounded-lg border bg-card px-3 text-card-foreground">
                  {group.attestations.map((attestation) => (
                    <AttestationRow key={attestation.id} attestation={attestation} />
                  ))}
                </ul>
              </section>
            ))}
            {nextCursor !== undefined && !compact ? (
              <div>
                <Button variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
                  {loadingMore ? "Loading…" : "Load more"}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </PageSection>

      {!compact ? <CoverageCheck defaultSubject={scopedSubject} /> : null}
    </div>
  );
}

export const evidenceGatesScreen = defineScreen<EvidenceGatesParams>({
  id: "evidence.gates",
  title: "Evidence Gates",
  layouts: ["full", "pane", "card"],
  component: EvidenceGatesView,
});
