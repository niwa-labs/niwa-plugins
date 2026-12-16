/**
 * The records entry of commitments: the records the plugin writes and the typed references of its
 * actions; no factory and nothing that runs.
 *
 * A commitment is a promise with an author, an agent whose inbox it is delivered to, and maybe a
 * deadline. At the deadline it is delivered as a fact; when it is still not done after the grace
 * period, it is missed. The one who made it, or the owner, says it is done; either may cancel it.
 *
 * An agent's own promise is its to make. A promise on the owner's behalf, or one that sets him a
 * deadline, comes only from his own words: he makes it himself, an agent quotes a record of his
 * that says it, or he confirms what an agent proposed. A deadline cannot be read out of his words,
 * so a promise that carries one, or that rewords what he said, is put to him as it stands.
 */

import { Address, actionRef, queryOf, record } from "@niwa-labs/niwa/core";
import type { TypeQuery } from "@niwa-labs/niwa/core";
import { QuestionName, RequestId } from "@niwa-labs/niwa/requests/records";
import { z } from "zod";

import {
  AgentName,
  CommitmentBasis,
  CommitmentEntity,
  CommitmentId,
  CommitmentParty,
  CommitmentStatus,
  CommitmentTerms,
  ENDED,
  MAX_MOMENT,
  Moment,
  commitmentCancel,
  commitmentDone,
  commitmentGet,
  commitmentList,
  commitmentMake,
} from "./actions.ts";
export {
  CommitmentBasis,
  CommitmentEntity,
  CommitmentId,
  CommitmentParty,
  CommitmentStatus,
  ENDED,
  MAX_MOMENT,
  Moment,
  commitmentCancel,
  commitmentDone,
  commitmentGet,
  commitmentList,
  commitmentMake,
};

const Terms = CommitmentTerms;

/** A commitment was made: it stands from now on. */
export const CommitmentMade = record("commitment.made", z.object({ ...Terms, basis: CommitmentBasis }));

/** An agent proposed a commitment for the owner: it stands only when he confirms it. */
export const CommitmentProposed = record("commitment.proposed", z.object(Terms));

/** The owner did not confirm a proposed commitment. */
export const CommitmentDeclined = record("commitment.declined", z.object({ id: CommitmentId, request: RequestId.optional() }));

/** A commitment came due and was delivered to its agent's inbox. */
export const CommitmentDelivered = record("commitment.delivered", z.object({ id: CommitmentId, due: Moment, at: Moment }));

/** A commitment was done. */
export const CommitmentKept = record(
  "commitment.kept",
  z.object({ id: CommitmentId, basedOn: z.enum(["open", "due", "missed"]), by: Address.optional(), note: z.string().min(1).optional() }),
);

/** A commitment was not done by its deadline and the grace after it. */
export const CommitmentMissed = record("commitment.missed", z.object({ id: CommitmentId, due: Moment, at: Moment }));

/** A commitment was cancelled: it is no longer promised. */
export const CommitmentCancelled = record(
  "commitment.cancelled",
  z.object({ id: CommitmentId, basedOn: z.enum(["open", "due", "proposed"]), by: Address.optional(), reason: z.string().min(1).optional() }),
);

/**
 * The records of one commitment, as a script waits for or reads them with their data typed:
 * `await wait(commitmentKept(id), { timeout: "2h" })`. A text that is not the id of a commitment is
 * refused here.
 */
export function commitmentMade(id: string): TypeQuery<z.output<typeof CommitmentMade.schema>> {
  return queryOf(CommitmentMade, { id: CommitmentId.parse(id) });
}

/** A proposal of one commitment. */
export function commitmentProposed(id: string): TypeQuery<z.output<typeof CommitmentProposed.schema>> {
  return queryOf(CommitmentProposed, { id: CommitmentId.parse(id) });
}

/** The owner did not confirm one proposed commitment. */
export function commitmentDeclined(id: string): TypeQuery<z.output<typeof CommitmentDeclined.schema>> {
  return queryOf(CommitmentDeclined, { id: CommitmentId.parse(id) });
}

/** One commitment came due and was delivered to its agent's inbox. */
export function commitmentDelivered(id: string): TypeQuery<z.output<typeof CommitmentDelivered.schema>> {
  return queryOf(CommitmentDelivered, { id: CommitmentId.parse(id) });
}

/** One commitment was done. */
export function commitmentKept(id: string): TypeQuery<z.output<typeof CommitmentKept.schema>> {
  return queryOf(CommitmentKept, { id: CommitmentId.parse(id) });
}

/** One commitment was not done by its deadline and the grace after it. */
export function commitmentMissed(id: string): TypeQuery<z.output<typeof CommitmentMissed.schema>> {
  return queryOf(CommitmentMissed, { id: CommitmentId.parse(id) });
}

/** One commitment was cancelled. */
export function commitmentCancelled(id: string): TypeQuery<z.output<typeof CommitmentCancelled.schema>> {
  return queryOf(CommitmentCancelled, { id: CommitmentId.parse(id) });
}

/** The record types the plugin declares. */
export const COMMITMENT_TYPES = [
  CommitmentProposed,
  CommitmentMade,
  CommitmentDeclined,
  CommitmentDelivered,
  CommitmentKept,
  CommitmentMissed,
  CommitmentCancelled,
] as const;

/** The name of the question that asks the owner to confirm a proposed commitment. */
export const CONFIRM_QUESTION: QuestionName = QuestionName.parse("commitment.confirm");

/** The section of an agent's briefing: the commitments delivered to it or made by it that have not ended. */
export const commitmentBriefing = actionRef("commitment.briefing", {
  description: "Build an agent's briefing section of overdue and upcoming open commitments.",
  input: z.object({
    agent: AgentName.describe("Agent name"),
    budget: z
      .number()
      .int()
      .min(256)
      .max(8_000)
      .optional()
      .describe("Max briefing budget in tokens (default 2000, max 8000)"),
    limit: z.number().int().min(1).max(20).optional().describe("Max commitments to include (default 5, max 20)"),
  }),
  output: z.object({
    text: z.string(),
    truncated: z.literal(true).optional(),
    omitted: z.number().int().positive().optional(),
    total: z.number().int().nonnegative().optional(),
  }),
});
