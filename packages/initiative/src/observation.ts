import { Observed, type Fact, type Finding, type Scope } from "./records.ts";
import { forgetObservation, id, list, read, save, type Tx } from "./store.ts";
import { attention } from "./attention.ts";
import type { z } from "zod";

export type Hypothesis = z.infer<typeof Finding> & { last: number; sources: string[] };
export function observe(tx: Tx, s: Scope, f: Fact, seq: number, source: string, notify: boolean): void {
  const token = id(s, "observation", f.topic);
  const old = read<Hypothesis>(tx, token);
  if (old && old.last >= seq) return;
  if (!old) {
    if (f.resolved) return;
    const entries = list<Hypothesis>(tx, s, "observation");
    if (entries.length >= 64 && f.topic !== "initiative:overflow") {
      const oldest = entries.reverse();
      const victim = oldest.find((e) => e.closed) ?? oldest.find((e) => !e.impact);
      if (!victim) {
        if (!f.impact) return;
        // Never displace an open material finding. Escalate overflow as a single scoped incident.
        return observe(
          tx,
          s,
          {
            topic: "initiative:overflow",
            evidence: f.impact,
            impact: "Лимит наблюдений исчерпан. Проверьте новые факты ущерба.",
          },
          seq,
          source,
          notify,
        );
      }
      forgetObservation(tx, s, victim.topic);
    }
  }
  const previous = old?.closed ? undefined : old;
  if (
    previous &&
    !f.resolved &&
    previous.sources.includes(source) &&
    previous.evidence.includes(f.evidence) &&
    (!f.impact || previous.impact === f.impact)
  )
    return;
  const sources = [...new Set([...(previous?.sources ?? []), source])];
  // Retain a bounded sample. Full evidence remains on the original journal records.
  const evidence = [...new Set([...(previous?.evidence ?? []), f.evidence])];
  if (evidence.length > 6) evidence.splice(1, evidence.length - 6);
  const impact = f.resolved ? undefined : (f.impact ?? previous?.impact);
  const totalChars = (previous?.totalChars ?? 0) + f.evidence.length;
  const finding = {
    topic: f.topic,
    evidence,
    impact,
    closed: !!f.resolved,
    totalChars,
    readHint: "Authenticated host journal: initiative.observed, same scope, topic " + f.topic,
  };
  const stored = tx.emit(Observed, { ...s, ...finding });
  save(tx, s, "observation", f.topic, { ...finding, last: seq, sources }, stored.seq);
  if (notify) attention(tx, s, token, impact ?? f.topic, f.evidence, !!previous?.impact, !!impact);
}

// Look only at normalized, current evidence from this partition. A shared
// ticket or release is a lead, never sufficient to assert causality or page.
export function connections(findings: Hypothesis[]) {
  const anchors = new Map<string, { topic: string; evidence: string; sources: string[] }>();
  const pairs = new Map<string, { reference: string; evidence: [string, string] }>();
  for (const f of findings) {
    if (f.closed) continue;
    for (const line of f.evidence) {
      for (const [reference] of line.matchAll(/\b(?:[A-Z][A-Z0-9]{1,14}-[1-9]\d{0,8}|v\d{1,5}\.\d{1,5}\.\d{1,5})\b/g)) {
        const first = anchors.get(reference);
        if (!first) {
          anchors.set(reference, { topic: f.topic, evidence: line, sources: f.sources });
          continue;
        }
        if (first.topic === f.topic || first.evidence === line || !f.sources.some((s) => !first.sources.includes(s)))
          continue;
        const key = JSON.stringify([first.topic, f.topic]);
        if (!pairs.has(key)) pairs.set(key, { reference, evidence: [first.evidence, line] });
        if (pairs.size === 8) return [...pairs.values()];
      }
    }
  }
  return [...pairs.values()];
}
