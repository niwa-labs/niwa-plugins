/**
 * Pure browser-safe Zod schemas and typed action references of the commitments module.
 */

import { Address, EntityDescription, IdText, actionRef, idSchema } from "@niwa-labs/niwa/core";
import type { Id } from "@niwa-labs/niwa/core";
import { RequestId } from "@niwa-labs/niwa/requests/records";
import { z } from "zod";

export const AgentName = z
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
    "Record a self-promise or propose/cite an owner commitment with recipient agent and optional epoch-ms deadline.",
  input: z.strictObject({
    text: z.string().min(1).describe("Full promise statement"),
    description: EntityDescription.optional().describe("Short one-line summary (3-60 chars)"),
    to: AgentName.describe("Agent name notified when commitment falls due"),
    party: CommitmentParty.default("self").describe("Promising party (\"self\" default or \"owner\")"),
    due: Moment.optional().describe("Deadline timestamp in epoch ms"),
    /** The record of the owner's words a promise for him is made from. */
    basis: z
      .strictObject({ kind: z.literal("owner-words"), record: z.string().min(1) })
      .optional()
      .describe("Owner-word citation ({ kind: \"owner-words\", record }) when party=\"owner\""),
  }),
  output: z.object({ id: CommitmentId, status: z.enum(["open", "proposed"]) }),
});

export const commitmentDone = actionRef("commitment.done", {
  description: "Mark an open commitment as fulfilled with an optional completion note.",
  input: z.strictObject({
    id: IdText.describe("Commitment id (com-...) from commitment.list"),
    note: z.string().min(1).optional().describe("Optional completion note"),
  }),
  output: z.object({ id: CommitmentId, status: CommitmentStatus }),
});

export const commitmentCancel = actionRef("commitment.cancel", {
  description: "Cancel an active commitment (owner may cancel any; an agent may cancel only its own).",
  input: z.strictObject({
    id: IdText.describe("Commitment id (com-...) to cancel"),
    reason: z.string().min(1).optional().describe("Optional cancellation reason"),
  }),
  output: z.object({ id: CommitmentId, status: CommitmentStatus }),
});

export const CommitmentListItemSchema = z.object({
  id: CommitmentId,
  description: EntityDescription,
  by: Address,
  canCancel: z.boolean().optional(),
  status: CommitmentStatus,
  party: CommitmentParty,
  to: AgentName,
  due: Moment.optional(),
});

export const commitmentList = actionRef("commitment.list", {
  description:
    "List commitments, newest first. Defaults to active commitments (limit 20); pass status or activeOnly=false for history, and commitment.get for detail.",
  input: z
    .object({
      status: CommitmentStatus.optional().describe(
        "Exact status (\"proposed\", \"open\", \"due\", \"kept\", \"kept-late\", \"missed\", \"cancelled\", \"declined\")",
      ),
      activeOnly: z
        .boolean()
        .optional()
        .describe("Only active proposed/open/due items (default true; conflicts with ended status)"),
      to: AgentName.optional().describe("Filter by recipient agent name"),
      limit: z.number().int().min(1).max(100).optional().describe("Max commitments per page (default 20, max 100)"),
      cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
    })
    .superRefine((value, ctx) => {
      if (value.activeOnly === true && value.status !== undefined && ENDED.includes(value.status)) {
        ctx.addIssue({
          code: "custom",
          message: `cannot combine activeOnly: true with ended status "${value.status}"`,
          path: ["activeOnly"],
        });
      }
    }),
  output: z.object({
    items: z.array(CommitmentListItemSchema),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

/** One commitment as listed by `commitment.list`. */
export type CommitmentItem = z.infer<typeof CommitmentListItemSchema>;

/** One commitment, whole or summary. */
export const CommitmentEntity = z.object({
  ...CommitmentTerms,
  truncated: z.literal(true).optional(),
  status: CommitmentStatus,
  /** Whose word it stands on; present in `detail: "full"` once no longer proposed. */
  basis: CommitmentBasis.optional(),
  /** Who ended it, when it was done or cancelled by an address (`detail: "full"`). */
  endedBy: Address.optional(),
  /** What was said when it ended: the note of a done one, the reason of a cancelled one (`detail: "full"`). */
  note: z.string().optional(),
});
export type CommitmentEntity = z.infer<typeof CommitmentEntity>;

export const commitmentGet = actionRef("commitment.get", {
  description:
    "Read a commitment's promise text, parties, deadline, and status by id or fragment. Pass detail for full basis and ending metadata.",
  input: z.object({
    id: IdText.describe("Commitment id (com-...) or unique fragment"),
    detail: z.enum(["summary", "full"]).optional().describe("Include full untruncated text, basis, endedBy, and note"),
  }),
  output: CommitmentEntity,
});
