/**
 * The records entry of the evidence module: an attestation, what it may claim, the requirements it
 * may cover, and the typed references to the actions.
 *
 * An attestation says that something was shown about a subject (a pull request, a plan node) at a
 * precise state of the code. Its author is whoever the transport says called, never a field of the
 * payload. A requirement is covered only by an attestation of the same state: a green merge result
 * covers a merge only for the pair of commits it ran on, so a target branch that moved since, or an
 * ordinary pipeline of the head in place of a merge result, covers nothing.
 *
 * The names of the commits follow those of the forge module's pipelines (`sourceSha`, `targetSha`,
 * `mergeSha`, `pipeline`), so a pipeline record can be attested as it is.
 */

import { Address, actionRef, queryOf, record } from "@niwa-labs/niwa/core";
import type { TypeQuery } from "@niwa-labs/niwa/core";
import { z } from "zod";

/** A full commit id: a SHA-1 (40 hex characters) or a SHA-256 (64) object id. */
export const Sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, "a full commit id");

/** The name of a check (`gates`, `live`), the same for a verdict and for a requirement of one. */
export const VerdictName = z.string().min(1).max(100);

/** What an attestation is about: `gitlab.example.com/acme/billing/pr/7`, `plan/rev-3/node-2`. */
export const Subject = z.string().min(1).max(512);

/** A green pipeline of a merge result or a merge train: the merge of `sourceSha` into `targetSha`. */
export const MergeResultClaim = z.strictObject({
  kind: z.literal("ci"),
  at: z.literal("merge-result"),
  sourceSha: Sha,
  targetSha: Sha,
  mergeSha: Sha,
  pipeline: z.number().int().positive(),
  pipelineKind: z.enum(["merge-result", "train"]),
});

/** A green pipeline of a head, alone. */
export const HeadClaim = z.strictObject({
  kind: z.literal("ci"),
  at: z.literal("head"),
  sha: Sha,
  pipeline: z.number().int().positive(),
});

/** A verdict of a named check (`gates`, `live`) on a commit. */
export const VerdictClaim = z.strictObject({
  kind: z.literal("verdict"),
  name: VerdictName,
  outcome: z.enum(["pass", "fail"]),
  sha: Sha,
});

/** What an attestation claims. */
export const Claim = z.union([MergeResultClaim, HeadClaim, VerdictClaim]);
export type Claim = z.infer<typeof Claim>;

/** Something was attested. The author is the caller's address, as the transport bound it. */
export const Attested = record(
  "evidence.attested",
  z.strictObject({ subject: Subject, claim: Claim, author: Address }),
);
export type AttestedData = z.infer<typeof Attested.schema>;

/**
 * The attestations about one subject, as a script waits for or reads them with their data typed:
 * `await wait(attested(subject), { timeout: "1h" })`.
 */
export function attested(subject: string): TypeQuery<AttestedData> {
  return queryOf(Attested, { subject: Subject.parse(subject) });
}

/** A requirement an attestation may cover. */
export const Requirement = z.union([
  /**
   * A green merge result of exactly this pair of commits. `pipeline` is the pipeline the forge selected
   * for the merge request now: when it is given, only an attestation of that pipeline counts, so an
   * earlier merge result does not cover a merge request whose selected pipeline is an ordinary one.
   */
  z.strictObject({
    kind: z.literal("ci"),
    at: z.literal("merge-result"),
    subject: Subject,
    sourceSha: Sha,
    targetSha: Sha,
    pipeline: z.number().int().positive().optional(),
  }),
  /** A green pipeline of this head. */
  z.strictObject({ kind: z.literal("ci"), at: z.literal("head"), subject: Subject, sha: Sha }),
  /** A passing verdict of this name on this commit, from none of `notBy`. */
  z.strictObject({ kind: z.literal("verdict"), subject: Subject, name: VerdictName, sha: Sha, notBy: z.array(Address).optional() }),
]);
export type Requirement = z.infer<typeof Requirement>;

/**
 * Why a requirement is not covered: nothing was attested; the merge result ran on another target
 * commit (the target branch moved); only an ordinary pipeline of the head ran; the verdict failed;
 * every passing verdict is by an author the requirement excludes.
 */
export const Uncovered = z.enum(["none", "target-moved", "not-merge-result", "failed", "excluded-author"]);
export type Uncovered = z.infer<typeof Uncovered>;

/** One attestation, as stored and passed to coverage helpers. */
export const Attestation = z.strictObject({ id: z.string(), seq: z.number().int().nonnegative(), subject: Subject, claim: Claim, author: Address, at: z.number() });
export type Attestation = z.infer<typeof Attestation>;

/** One attestation row returned by `evidence.list` (`subject` is hoisted to root when filtering by exact subject). */
export const ListedAttestation = z.strictObject({
  id: z.string(),
  seq: z.number().int().nonnegative(),
  subject: Subject.optional(),
  claim: Claim,
  author: Address,
  at: z.number(),
});
export type ListedAttestation = z.infer<typeof ListedAttestation>;

export const evidenceAttest = actionRef("evidence.attest", {
  description: "Record a caller-attributed attestation (green merge result, head pipeline, or check verdict) for a subject.",
  input: z.strictObject({
    subject: Subject.describe("Subject identifier (e.g. \"<host>/<path>/pr/<n>\")"),
    claim: Claim.describe("Typed claim (merge-result, head-pipeline, or named check verdict)"),
  }),
  output: z.strictObject({ id: z.string(), author: Address }),
});

export const evidenceCovers = actionRef("evidence.covers", {
  description:
    "Check whether a merge-result, pipeline, or named check requirement is satisfied by recorded attestations. Pass includeBy for matching ids.",
  input: z.strictObject({
    requirement: Requirement.describe("Required merge-result, head-pipeline, or check state (with optional notBy)"),
    includeBy: z.boolean().optional().describe("Include page of covering attestation entries"),
    limit: z.number().int().min(1).max(100).optional().describe("Max covering attestation ids per page when includeBy is true (default 10, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor when includeBy is true"),
  }),
  output: z.strictObject({
    covered: z.boolean(),
    by: z.array(z.string()).optional(),
    byCount: z.number().int().nonnegative().optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
    why: Uncovered.optional(),
  }),
});

export const evidenceList = actionRef("evidence.list", {
  description:
    "List recorded code and pipeline attestations. Defaults to newest 20; pass after or order=\"asc\" for chronological cursor replay.",
  input: z
    .strictObject({
      subject: Subject.optional().describe("Filter by subject identifier"),
      kind: z.enum(["ci", "verdict"]).optional().describe("Filter by claim kind"),
      name: VerdictName.optional().describe("Filter check claims by check name"),
      sha: Sha.optional().describe("Filter by commit SHA"),
      author: Address.optional().describe("Filter by attesting author address"),
      order: z.enum(["asc", "desc"]).optional().describe("Sort order (\"desc\" default without after, \"asc\" with after)"),
      after: z.number().int().nonnegative().optional().describe("Read chronologically after this seq (implies order=\"asc\")"),
      limit: z.number().int().min(1).max(500).optional().describe("Max attestations per page (default 20, max 500)"),
      cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor for descending pages"),
    })
    .superRefine((value, ctx) => {
      if (value.after !== undefined && value.order === "desc") {
        ctx.addIssue({
          code: "custom",
          message: "cannot combine after with order=\"desc\": omit order or use order=\"asc\" with after",
          path: ["order"],
        });
      }
      if (value.after !== undefined && value.cursor !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: "cannot combine after with cursor: use after for chronological replay or cursor for descending pages",
          path: ["cursor"],
        });
      }
    }),
  output: z.strictObject({
    subject: Subject.optional(),
    items: z.array(ListedAttestation),
    next: z.number().int().nonnegative().optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

/** Every record type of the evidence module. */
export const EVIDENCE_TYPES = [Attested] as const;
