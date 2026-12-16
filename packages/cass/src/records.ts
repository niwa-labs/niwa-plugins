/**
 * Action contracts for `@niwa-labs/niwa-cass`.
 */

import { z } from "zod";

import { actionRef } from "@niwa-labs/niwa/core";

/** One connector reported by `cass diag --json`. */
export const CassConnectorSchema = z.object({
  name: z.string().min(1),
  path: z.string(),
  found: z.boolean(),
  /** Corresponding Niwa storage format when supported cleanly by this plugin. */
  format: z.string().min(1).optional(),
  /** Canonical Niwa storage root expected for this connector, when detected and supported. */
  canonicalRoot: z.string().min(1).optional(),
});
export type CassConnector = z.output<typeof CassConnectorSchema>;

/** Inspect local `cass` CLI availability, index health, and detected connectors. */
export const cassStatus = actionRef("cass.status", {
  description:
    "Check whether the local cass search accelerator is installed, healthy, and ready for supported harnesses.",
  input: z.object({
    refresh: z.boolean().optional().describe("Bypass the in-memory health/diag TTL cache"),
  }),
  output: z.object({
    available: z.boolean(),
    ready: z.boolean(),
    binary: z.string().min(1),
    version: z.string().optional(),
    dataDir: z.string().optional(),
    status: z.string().optional(),
    lastIndexedAt: z.number().int().nonnegative().optional(),
    stale: z.boolean().optional(),
    rebuilding: z.boolean().optional(),
    conversations: z.number().int().nonnegative().optional(),
    messages: z.number().int().nonnegative().optional(),
    documents: z.number().int().nonnegative().optional(),
    connectors: z.array(CassConnectorSchema),
    reason: z.string().optional(),
  }),
});
export type CassStatusOutput = z.output<typeof cassStatus.output>;

/** Trigger a local `cass index` pass and refresh cached health metadata. */
export const cassIndex = actionRef("cass.index", {
  description:
    "Run a local cass index update (incremental by default, or full rebuild with full: true) and refresh accelerator status.",
  input: z.object({
    full: z.boolean().optional().describe("Rebuild the cass index from scratch instead of incremental update"),
  }),
  output: z.object({
    success: z.boolean(),
    elapsedMs: z.number().int().nonnegative().optional(),
    conversations: z.number().int().nonnegative().optional(),
    messages: z.number().int().nonnegative().optional(),
    dataDir: z.string().optional(),
    error: z.string().optional(),
  }),
});
export type CassIndexOutput = z.output<typeof cassIndex.output>;
