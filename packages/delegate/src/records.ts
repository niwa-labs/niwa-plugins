/**
 * The records entry of delegate: the records it writes, the typed references of its actions, and the
 * request for context a data owner serves. No factory and nothing that runs.
 *
 * Delegate answers for the owner the requests put to one agent. It recalls what the owner decided
 * about the same question in the same area; it lets the agent, or a judge of the area, decide within
 * bounds; and what nobody may decide it forwards to the owner, whose answer becomes his decision.
 */

import { Address, AnswerSchema, EntityDescription, IdText, QuestionSchema, actionRef, idSchema, record } from "@niwa-labs/niwa/core";
import type { Id } from "@niwa-labs/niwa/core";
import { QuestionName, RequestId } from "@niwa-labs/niwa/requests/records";
import { z } from "zod";

import { JournalPosition } from "./context.ts";

export { ContextAnswer, ContextItem, ContextRequest, JournalPosition, SourceRef, contextSource } from "./context.ts";

/** The id of a decision, `dec-3fa9c2`. */
export const DecisionId = idSchema("decision");
export type DecisionId = Id<"decision">;

/** Who decided: the owner, the agent within its bounds, or the judge of the area. */
export const DecisionKind = z.enum(["owner", "agent", "judge"]);
export type DecisionKind = z.infer<typeof DecisionKind>;

/**
 * A question was decided in an area.
 *
 * The key of a question is its name and what was asked, without the area: the area is the scope of
 * the decision, not part of the question. The owner's decisions are what is recalled.
 */
export const DecisionMade = record(
  "delegate.decided",
  z.object({
    id: DecisionId,
    /** A few words a person reads in a list: the title of the question. */
    description: EntityDescription,
    /** The key of the question. */
    question: z.string().min(1),
    area: z.string().min(1),
    kind: DecisionKind,
    answer: AnswerSchema,
    /** The request the decision answered. */
    request: RequestId,
    /** The records it stands on: the answer of the owner or the judge, the sources an agent read. */
    grounds: z.array(z.string().min(1)),
    /** Who decided, when it speaks as an address. */
    by: Address.optional(),
  }),
);

/** A decision was revoked: it is no longer recalled. */
export const DecisionRevoked = record(
  "delegate.revoked",
  z.object({ decision: DecisionId, by: Address.optional(), reason: z.string().min(1).optional() }),
);

/** A request put to the agent was passed on: to the judge of its area or to the owner. */
export const RequestForwarded = record(
  "delegate.forwarded",
  z.object({ request: RequestId, to: Address }),
);

/** One handler owns forwarding and resolving this request throughout its lifetime. */
export const HandlingStarted = record("delegate.handling.started", z.object({ request: RequestId }));

/** The record types delegate declares. */
export const DELEGATE_TYPES = [HandlingStarted, DecisionMade, DecisionRevoked, RequestForwarded] as const;

export const delegateRecall = actionRef("delegate.recall", {
  description:
    "Look up a standing policy decision matching a question name and input, optionally as of journal position asOf.",
  input: z.strictObject({
    question: QuestionName.describe("Question identifier"),
    input: QuestionSchema.describe("Question payload carrying policy area"),
    asOf: JournalPosition.optional().describe("Read decisions as of this journal sequence"),
  }),
  output: z.union([
    z.object({ found: z.literal(false) }),
    z.object({ found: z.literal(true), answer: AnswerSchema, area: z.string(), decision: DecisionId }),
  ]),
});

export const delegateDecide = actionRef("delegate.decide", {
  description: "Settle an open request within a granted policy area and record the reusable decision.",
  input: z.strictObject({
    request: IdText.describe("Open request id (req-...) to decide"),
    area: z.string().min(1).describe("Policy area matching request input.area and grant"),
    answer: AnswerSchema.describe("Decision payload ({ids}, {text}, {form}, or {cancelled})"),
    grounds: z.array(z.string().min(1)).default([]).describe("Supporting note or rule references (default [])"),
  }),
  output: z.object({ decision: DecisionId }),
  target: (input) => input.area,
});

export const delegateRevoke = actionRef("delegate.revoke", {
  description: "Revoke a recorded policy decision so future requests no longer recall it (owner only).",
  input: z.strictObject({
    decision: IdText.describe("Decision id from delegate.decision.list"),
    reason: z.string().min(1).optional().describe("Optional revocation reason"),
  }),
  output: z.object({ decision: DecisionId }),
});

export const DecisionListItem = z.object({
  id: DecisionId,
  description: EntityDescription,
  area: z.string(),
  kind: DecisionKind,
  request: RequestId,
  revoked: z.literal(true).optional(),
  question: z.string().optional(),
  answer: AnswerSchema.optional(),
  grounds: z.array(z.string().min(1)).optional(),
  by: Address.optional(),
  madeSeq: z.number().int().nonnegative().optional(),
  revokedSeq: z.number().int().nonnegative().optional(),
  revokedBy: Address.optional(),
  revokedReason: z.string().optional(),
});
export type DecisionListItem = z.output<typeof DecisionListItem>;

export const delegateDecisionList = actionRef("delegate.decision.list", {
  description:
    "List recorded policy decisions, newest first. Excludes revoked decisions by default (limit 20); pass includeRevoked or id for details.",
  input: z.object({
    area: z.string().min(1).optional().describe("Filter by policy area"),
    kind: DecisionKind.optional().describe('Filter by decider kind ("owner", "agent", or "judge")'),
    includeRevoked: z.boolean().optional().describe("Include revoked decisions (default false)"),
    id: IdText.optional().describe("Read one specific decision by id"),
    limit: z.number().int().min(1).max(100).optional().describe("Max decisions per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    items: z.array(DecisionListItem),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});
