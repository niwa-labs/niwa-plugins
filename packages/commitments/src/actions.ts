/**
 * Pure browser-safe Zod schemas and typed action references of the commitments module.
 */

import { Address, EntityDescription, IdText, actionRef, getRef, idSchema, listRef } from "@niwa-labs/core";
import type { Id } from "@niwa-labs/core";
import { RequestId } from "@niwa-labs/requests/records";
import { z } from "zod";

const AgentName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "an agent's name is lowercase letters, digits, '.', '_' or '-', at most 64");

/** The id of a commitment, `com-3fa9c2`. */
export const CommitmentId = idSchema("commitment");
export type CommitmentId = Id<"commitment">;

/** Who a promise binds: the one who makes it, or the owner. */
export const CommitmentParty = z.enum(["self", "owner"]);
export type CommitmentParty = z.infer<typeof CommitmentParty>;

/** The last moment a date can hold, in milliseconds since the epoch. */
export const MAX_MOMENT = 8_640_000_000_000_000;

/** A moment in milliseconds since the epoch, one a date can hold. */
export const Moment = z.number().int().nonnegative().max(MAX_MOMENT);

/** Why a commitment stands: whose word made it. */
export const CommitmentBasis = z.discriminatedUnion("kind", [
  /** The one who made it promised it for itself. */
  z.strictObject({ kind: z.literal("own") }),
  /** The owner made it himself. */
  z.strictObject({ kind: z.literal("owner") }),
  /** An agent made it from a record of the owner's words: a message or a turn he wrote, which holds the promise as worded. */
  z.strictObject({ kind: z.literal("owner-words"), record: z.string().min(1) }),
  /** The owner confirmed what an agent proposed, by answering this request. */
  z.strictObject({ kind: z.literal("owner-confirmed"), request: RequestId }),
]);
export type CommitmentBasis = z.infer<typeof CommitmentBasis>;

/** What every commitment says about itself, proposed or made. */
export const CommitmentTerms = {
  id: CommitmentId,
  /** What is promised. */
  text: z.string().min(1),
  /** A few words a person reads in a list. */
  description: EntityDescription,
  /** Who made it. */
  by: Address,
  /** The agent whose inbox it is delivered to when it comes due. */
  to: AgentName,
  party: CommitmentParty,
  /** The deadline. A commitment without one is open until it is done or cancelled. */
  due: Moment.optional(),
};

/**
 * Where a commitment stands: proposed to the owner, open, due (delivered and waiting to be done),
 * or how it ended.
 */
export const CommitmentStatus = z.enum(["proposed", "open", "due", "kept", "kept-late", "missed", "cancelled", "declined"]);
export type CommitmentStatus = z.infer<typeof CommitmentStatus>;

/** Commitments in these states have left the active list. A missed one can still be kept late. */
export const ENDED: readonly CommitmentStatus[] = ["kept", "kept-late", "missed", "cancelled", "declined"];

export const commitmentMake = actionRef("commitment.make", {
  description:
    "Makes a commitment: what is promised, the agent whose inbox it is delivered to at its deadline, and the deadline if it has one, in milliseconds since the epoch. Your own promise (party self) stands at once. A promise on the owner's behalf or one that sets him a deadline (party owner) stands only from his words: cite a record he wrote that holds the promise as you word it, with no deadline of your own (basis owner-words). Otherwise, including any promise with a deadline, it is proposed to him and stands once he confirms it himself. Every commitment is listed with a way to cancel it.",
  input: z.strictObject({
    text: z.string().min(1),
    description: EntityDescription.optional(),
    to: AgentName,
    party: CommitmentParty.default("self"),
    due: Moment.optional(),
    /** The record of the owner's words a promise for him is made from. */
    basis: z.strictObject({ kind: z.literal("owner-words"), record: z.string().min(1) }).optional(),
  }),
  output: z.object({ id: CommitmentId, status: z.enum(["open", "proposed"]) }),
});

export const commitmentDone = actionRef("commitment.done", {
  description: "Says a commitment is done. Only the one who made it, or the owner, may.",
  input: z.strictObject({ id: IdText, note: z.string().min(1).optional() }),
  output: z.object({ id: CommitmentId, status: CommitmentStatus }),
});

export const commitmentCancel = actionRef("commitment.cancel", {
  description:
    "Cancels a commitment that has not ended. The owner may cancel any; the one who made it may cancel its own promise, not one made for the owner.",
  input: z.strictObject({ id: IdText, reason: z.string().min(1).optional() }),
  output: z.object({ id: CommitmentId, status: CommitmentStatus }),
});

export const commitmentList = listRef("commitment.list", {
  kind: "commitment",
  noun: "commitment",
  detail: "Oldest first; the filters narrow by where it stands and by the agent it is delivered to.",
  filter: { status: CommitmentStatus.optional(), to: AgentName.optional() },
  item: { by: Address, canCancel: z.boolean(), status: CommitmentStatus, party: CommitmentParty, to: AgentName, due: Moment.optional() },
});

/** One commitment as listed by `commitment.list`. */
export type CommitmentItem = z.infer<typeof commitmentList.output>["items"][number];

/** One commitment, whole. */
export const CommitmentEntity = z.object({
  ...CommitmentTerms,
  status: CommitmentStatus,
  /** Whose word it stands on; absent while it is proposed. */
  basis: CommitmentBasis.optional(),
  /** Who ended it, when it was done or cancelled by an address. */
  endedBy: Address.optional(),
  /** What was said when it ended: the note of a done one, the reason of a cancelled one. */
  note: z.string().optional(),
});
export type CommitmentEntity = z.infer<typeof CommitmentEntity>;

export const commitmentGet = getRef("commitment.get", {
  kind: "commitment",
  noun: "commitment",
  detail: "It carries what was promised, who made it, whose word it stands on and where it stands.",
  entity: CommitmentEntity,
});
