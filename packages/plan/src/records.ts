/**
 * The records of the plan plugin, and the typed references of its actions.
 *
 * A plan is what is to be done about something and in which order. Each revision is written whole,
 * so a plan is read at any revision without folding the ones before it.
 */

import { z } from "zod";

import { actionRef, queryOf, record } from "@niwa-labs/niwa/core";
import type { TypeQuery } from "@niwa-labs/niwa/core";

/**
 * Where an item stands. `open` is a decision still ahead: the plan cannot go on past it until
 * somebody decides. The others say what became of work that is already decided.
 */
export const ItemState = z.enum(["open", "planned", "done", "dropped"]);
export type ItemState = z.infer<typeof ItemState>;

/** One step of a plan. */
export const PlanItem = z.object({
  /** Names the item across revisions; unique inside one plan. */
  id: z.string().trim().min(1),
  /** What is to be done, or what is to be decided. */
  text: z.string().trim().min(1),
  state: ItemState,
  /** Why it stands where it does: the decision taken, the reason it was dropped. */
  note: z.string().trim().min(1).optional(),
  /** Optional expected tool calls for prefill estimation on progress views. */
  expectedCalls: z.number().int().positive().optional(),
});
export type PlanItem = z.infer<typeof PlanItem>;

/** The items of a plan: one list, in the order the work goes in, with no id twice. */
export const PlanItems = z.array(PlanItem).superRefine((items, ctx) => {
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    if (seen.has(item.id)) ctx.addIssue({ code: "custom", message: `the item id "${item.id}" is used twice`, path: [index, "id"] });
    seen.add(item.id);
  }
});

/**
 * What a plan is of: a task, a run, a branch, anything the writer names.
 *
 * The text is trimmed and must be well-formed Unicode, so the subject an action works with and the
 * one a grant names (`planTarget`) are the same text, and encoding it cannot fail.
 */
export const PlanSubject = z
  .string()
  .trim()
  .min(1)
  .refine((text) => text.isWellFormed(), { message: "a plan is of text with no unpaired UTF-16 surrogate" });

/** A set observed identical contents at this revision. Replay returns that same result. */
export const PlanUnchanged = record("plan.unchanged", z.object({
  of: PlanSubject,
  basedOn: z.number().int().positive(),
}));

/** A revision of a plan was written: the whole plan as it stands from `rev` on. */
export const PlanRevised = record(
  "plan.revised",
  z.object({
    /** What the plan is of. */
    of: PlanSubject,
    basedOn: z.number().int().nonnegative(),
    /** The number of the revision, from 1, one more than the revision before it. */
    rev: z.number().int().positive(),
    /** What the plan is for, when it says. */
    goal: z.string().trim().min(1).optional(),
    items: PlanItems,
  }),
);
export type PlanRevisedData = z.infer<typeof PlanRevised.schema>;

/**
 * The revisions of the plan of one subject, as a script waits for or reads them with their data
 * typed: `await wait(planRevised(task.id), { timeout: "1h" })`. With `rev`, only that revision.
 */
export function planRevised(of: string, rev?: number): TypeQuery<PlanRevisedData> {
  return queryOf(PlanRevised, { of: PlanSubject.parse(of), ...(rev === undefined ? {} : { rev: z.number().int().positive().parse(rev) }) });
}

/** The record types the plan plugin declares. */
export const PLAN_TYPES = [PlanRevised, PlanUnchanged] as const;

/** One step of a plan as returned by `plan.get`. */
export const PlanViewItem = z.object({
  id: z.string().trim().min(1),
  text: z.string().trim().min(1),
  textTruncated: z.literal(true).optional(),
  state: ItemState,
  note: z.string().trim().min(1).optional(),
  noteTruncated: z.literal(true).optional(),
  expectedCalls: z.number().int().positive().optional(),
});
export type PlanViewItem = z.infer<typeof PlanViewItem>;

/** A plan at one revision, as `plan.get` shows it. */
export const PlanView = z.object({
  of: PlanSubject,
  rev: z.number().int().positive(),
  goal: z.string().optional(),
  items: z.array(PlanViewItem),
  openCount: z.number().int().nonnegative(),
  doneCount: z.number().int().nonnegative(),
  droppedCount: z.number().int().nonnegative(),
  /** How many revisions the plan has had, the latest included. */
  revisions: z.number().int().positive(),
  /** When this revision was written, in milliseconds since the epoch. */
  at: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});
export type PlanView = z.infer<typeof PlanView>;

/** What `plan.list` shows of each plan: where it stands, not its items. */
export const PlanSummary = z.object({
  of: PlanSubject,
  rev: z.number().int().positive(),
  goal: z.string().optional(),
  goalTruncated: z.literal(true).optional(),
  /** How many items the latest revision has, and how many of them are decisions still ahead. */
  items: z.number().int().nonnegative(),
  open: z.number().int().nonnegative(),
});
export type PlanSummary = z.infer<typeof PlanSummary>;

/**
 * What a grant's `@target` names a plan by: one segment, so any text a plan is of stays one place.
 *
 * The subject is read as the actions read it, so a grant built here matches the call it is for.
 */
export function planTarget(of: string): string {
  return encodeURIComponent(PlanSubject.parse(of)).replace(/\*/g, "%2A");
}

export const planSet = actionRef("plan.set", {
  description:
    "Write a numbered revision of a subject's plan goal and full checklist items with optional optimistic revision check.",
  input: z.object({
    of: PlanSubject.describe("Plan subject key (e.g. PR or run subject)"),
    goal: z.string().trim().min(1).optional().describe("High-level goal summary"),
    items: PlanItems.describe("Complete ordered checklist items ([{ id, text, state, note? }])"),
    expect: z.number().int().nonnegative().optional().describe("Expected current revision number for optimistic concurrency"),
  }),
  output: z.object({ of: PlanSubject, rev: z.number().int().positive(), revised: z.boolean() }),
  target: (input) => planTarget(input.of),
});

export const planGet = actionRef("plan.get", {
  description:
    "Read a subject's plan goal and checklist items at the latest or specified revision (default 20 items; filter by state or cursor).",
  input: z.object({
    of: PlanSubject.describe("Plan subject key"),
    rev: z.number().int().positive().optional().describe("Specific revision number (defaults to latest)"),
    state: ItemState.optional().describe("Filter checklist items by item state"),
    detail: z.enum(["summary", "full"]).optional().describe("Item detail level (\"summary\" default or \"full\")"),
    limit: z.number().int().min(1).max(100).optional().describe("Max items per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: PlanView,
  target: (input) => planTarget(input.of),
});

export const planList = actionRef("plan.list", {
  description:
    "List plan summaries with latest revision and open item counts (default limit 20; pass open=true/false to filter).",
  input: z.object({
    open: z.boolean().optional().describe("Filter to plans with open items (true) or none (false)"),
    limit: z.number().int().min(1).max(100).optional().describe("Max plans per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    plans: z.array(PlanSummary),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});
