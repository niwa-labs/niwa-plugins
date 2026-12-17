/**
 * Public contracts of `@niwa-labs/niwa-apps`: domain identifiers, manifest/policy/schema/trigger types,
 * journal record types, query helpers, and typed action references.
 */

import { z } from "zod";

import { actionRef, queryOf, record } from "@niwa-labs/niwa/core";
import type { TypeQuery } from "@niwa-labs/niwa/core";

/** Lowercase identifier for a Niwa App (`todo`, `pr-review`, `git.forge`). */
export const APP_ID_PATTERN = /^[a-z0-9][a-z0-9.-]*$/;

export const AppId = z
  .string()
  .min(1)
  .max(64)
  .regex(
    APP_ID_PATTERN,
    "an app id must start with a lowercase letter or digit and contain only lowercase letters, digits, '.' or '-'",
  )
  .refine((value) => value !== "_" && !value.includes("..") && !value.endsWith(".") && !value.endsWith("-"), {
    message: 'an app id must not be "_", contain "..", or end with "." or "-"',
  })
  .brand<"AppId">();
export type AppId = z.infer<typeof AppId>;

/** Parse and validate an `AppId`. */
export function appId(value: string): AppId {
  return AppId.parse(value);
}

/** Content-addressed bundle version digest: 64-character lowercase hex sha256. */
export const APP_VERSION_PATTERN = /^[0-9a-f]{64}$/;

export const AppVersion = z
  .string()
  .regex(APP_VERSION_PATTERN, "an app version must be a 64-character lowercase hex sha256 digest")
  .brand<"AppVersion">();
export type AppVersion = z.infer<typeof AppVersion>;

/** Opaque viewer identities are assigned by the authenticated embedding service. */
const ViewerId = z.string().min(1).max(256).regex(/^\S+$/);
export const AppAudience = z.array(ViewerId).min(1).max(256)
  .refine(ids => new Set(ids).size === ids.length, "Duplicate app viewer");

/** Parse and validate an `AppVersion`. */
export function appVersion(value: string): AppVersion {
  return AppVersion.parse(value);
}

/** Runtime report severity/source category emitted by the sandbox bootstrap or app code. */
export const AppReportKind = z.enum(["error", "unhandledrejection", "custom"]);
export type AppReportKind = z.infer<typeof AppReportKind>;

/** Release approval state under Owner Override #1 (`fullAccessPlugins` vs explicit approval). */
export const AppApprovalStatus = z.enum(["approved", "pendingApproval", "rejected"]);
export type AppApprovalStatus = z.infer<typeof AppApprovalStatus>;

/** Explicit missed-schedule policy for periodic/scheduled triggers after downtime. */
export const AppMissedPolicy = z.enum(["once", "skip"]);
export type AppMissedPolicy = z.infer<typeof AppMissedPolicy>;

/** Declarative event or schedule trigger binding inside optional `app.json`. */
export const AppTriggerSpec = z
  .object({
    id: z.string().trim().min(1).max(64).optional(),
    workflow: z.string().trim().min(1),
    on: z.array(z.string().trim().min(1)).min(1).optional(),
    filter: z.record(z.string(), z.unknown()).optional(),
    every: z.number().int().positive().optional(),
    missedPolicy: AppMissedPolicy.optional(),
  })
  .superRefine((spec, ctx) => {
    const hasEvent = spec.on !== undefined && spec.on.length > 0;
    const hasSchedule = spec.every !== undefined;
    if (!hasEvent && !hasSchedule) {
      ctx.addIssue({
        code: "custom",
        message: 'trigger must specify either "on" record types or "every" interval ms',
        path: ["on"],
      });
    }
    if (hasEvent && hasSchedule) {
      ctx.addIssue({
        code: "custom",
        message: 'trigger cannot combine both "on" and "every"; declare separate triggers',
        path: ["every"],
      });
    }
  });
export type AppTriggerSpec = z.infer<typeof AppTriggerSpec>;

/** Optional permissions requested by an app release in `app.json` or `app.publish`. */
export const AppPermissionsSchema = z.object({
  plugins: z.array(z.string().trim().min(1)).optional(),
  actions: z.array(z.string().trim().min(1)).optional(),
  files: z.boolean().optional(),
  sessions: z.boolean().optional(),
  workflows: z.boolean().optional(),
  requests: z.boolean().optional(),
  external: z.array(z.string().trim().min(1)).optional(),
});
export type AppPermissions = z.infer<typeof AppPermissionsSchema>;

/** Optional KV data schema version pinned to each release for safe rollback validation. */
export const AppDataSchemaSchema = z.object({
  version: z.number().int().min(1),
  compatibleWith: z.array(z.number().int().min(1)).optional(),
  fields: z.record(z.string().min(1), z.string().min(1)).optional(),
});
export type AppDataSchema = z.infer<typeof AppDataSchemaSchema>;

/** Exact immutable workflow binding pinned in a release generation. */
export const AppWorkflowBindingSchema = z.object({
  workflowId: z.string().min(1),
  workflowVersion: z.string().min(1).optional(),
  relPath: z.string().min(1).optional(),
  scriptHash: z.string().min(1).optional(),
});
export type AppWorkflowBinding = z.infer<typeof AppWorkflowBindingSchema>;

/** Authoritative effective policy returned by `app.get` for `@niwa-labs/niwa/web`'s AppBroker. */
export const AppEffectivePolicySchema = z.object({
  fullAccessPlugins: z.array(z.string()),
  approvedActions: z.array(z.string()),
  capabilities: z.object({
    state: z.boolean(),
    files: z.boolean(),
    workflows: z.boolean(),
    sessions: z.boolean(),
    requests: z.boolean(),
  }),
  workflowBindings: z.record(z.string(), AppWorkflowBindingSchema),
  approvalStatus: AppApprovalStatus,
  external: z.array(z.string()),
});
export type AppEffectivePolicy = z.infer<typeof AppEffectivePolicySchema>;

/** Optional `app.json` configuration file inside a directory bundle. */
export const AppConfigSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().min(1).max(500).optional(),
  entry: z.string().trim().min(1).max(256).optional(),
  icon: z.string().trim().min(1).max(64).optional(),
  external: z.array(z.string().trim().min(1)).optional(),
  pinned: z.boolean().optional(),
  triggers: z.array(AppTriggerSpec).optional(),
  permissions: AppPermissionsSchema.optional(),
  dataSchema: AppDataSchemaSchema.optional(),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;

/**
 * Immutable version manifest written atomically to `<home>/apps/<id>/<version>.json`
 * as the final step of storing a release. Read by `@niwa-labs/niwa/web` when serving `/a/<id>/`.
 */
export const AppManifestSchema = z.object({
  id: AppId,
  version: AppVersion,
  sdkVersion: z.string().min(1).optional(),
  entry: z.string().min(1),
  builtEntry: z.string().min(1).optional(),
  scriptHashes: z.array(z.string()).optional(),
  title: z.string().min(1),
  description: z.string().optional(),
  icon: z.string().optional(),
  external: z.array(z.string()).optional(),
  author: z.string().min(1).optional(),
  workflows: z.record(z.string(), z.string()),
  workflowBindings: z.record(z.string(), AppWorkflowBindingSchema).optional(),
  triggers: z.array(AppTriggerSpec).optional(),
  dataSchema: AppDataSchemaSchema.optional(),
  permissions: AppPermissionsSchema.optional(),
  files: z.record(z.string(), z.string()),
  createdAt: z.number().int().nonnegative(),
});
export type AppManifest = z.infer<typeof AppManifestSchema>;

/** Persistent user file stored under `<home>/apps/<id>/files/` and served via `/api/apps/<id>/files/<name>`. */
export const AppStoredFileSchema = z.object({
  name: z.string().min(1),
  size: z.number().int().nonnegative(),
  contentType: z.string().min(1),
  updatedAt: z.number().int().nonnegative(),
  url: z.string().min(1),
});
export type AppStoredFile = z.infer<typeof AppStoredFileSchema>;

// -----------------------------------------------------------------------------
// Journal Record Types (all providerOnly: "apps")

/** A version of an app was published (either immediately activated or stored as `pendingApproval`). */
export const AppPublished = record(
  "app.published",
  z.object({
    id: AppId,
    version: AppVersion,
    previousVersion: AppVersion.optional(),
    generation: z.number().int().nonnegative().optional(),
    status: z.enum(["active", "pendingApproval"]).optional(),
    title: z.string().min(1),
    description: z.string().optional(),
    author: z.string().min(1).optional(),
    note: z.string().optional(),
    workflows: z.record(z.string(), z.string()),
    entry: z.string().min(1),
    external: z.array(z.string()).optional(),
    pinned: z.boolean().optional(),
  }),
  { providerOnly: "apps" },
);
export type AppPublishedData = z.infer<typeof AppPublished.schema>;

/** The active generation pointer of an app moved to an existing approved release (rollback/roll-forward). */
export const AppActivated = record(
  "app.activated",
  z.object({
    id: AppId,
    version: AppVersion,
    previousVersion: AppVersion.optional(),
    generation: z.number().int().positive().optional(),
  }),
  { providerOnly: "apps" },
);
export type AppActivatedData = z.infer<typeof AppActivated.schema>;

/** The owner approved or rejected a `pendingApproval` release's extra permissions. */
export const AppApproved = record(
  "app.approved",
  z.object({
    id: AppId,
    version: AppVersion,
    approved: z.boolean(),
    generation: z.number().int().positive().optional(),
  }),
  { providerOnly: "apps" },
);
export type AppApprovedData = z.infer<typeof AppApproved.schema>;

/** An app was soft-removed (head cleared) or purged (files and `app:<id>` KV namespace deleted). */
export const AppRemoved = record(
  "app.removed",
  z.object({
    id: AppId,
    purge: z.boolean().optional(),
  }),
  { providerOnly: "apps" },
);
export type AppRemovedData = z.infer<typeof AppRemoved.schema>;

/** An agent or caller requested that Cockpit navigate to this app. */
export const AppOpened = record(
  "app.opened",
  z.object({
    id: AppId,
    path: z.string().optional(),
  }),
  { providerOnly: "apps" },
);
export type AppOpenedData = z.infer<typeof AppOpened.schema>;

/** A sanitized runtime error, unhandled rejection, or custom diagnostic was reported by a sandboxed app. */
export const AppReported = record(
  "app.reported",
  z.object({
    id: AppId,
    version: AppVersion,
    kind: AppReportKind,
    code: z.string().optional(),
    message: z.string().min(1),
    stack: z.string().optional(),
    source: z.string().optional(),
    line: z.number().int().nonnegative().optional(),
    col: z.number().int().nonnegative().optional(),
    occurrences: z.number().int().positive().optional(),
  }),
  { providerOnly: "apps" },
);
export type AppReportedData = z.infer<typeof AppReported.schema>;

/** Only Apps may attest to a run. Labels and workflow ids are never evidence of a launch. */
export const AppWorkflowRequested = record(
  "app.workflow.requested",
  z.strictObject({ requestKey: AppVersion, fingerprint: AppVersion, workflowId: z.string().min(1) }),
  { providerOnly: "apps" },
);

export const AppWorkflowStarted = record(
  "app.workflow.started",
  z.object({
    run: z.string().min(1),
    appId: AppId,
    digest: AppVersion,
    generation: z.number().int().positive(),
    workflow: z.string().min(1),
    workflowId: z.string().min(1),
    workflowVersion: z.string().min(1),
    viewerId: ViewerId.optional(),
    requestKey: AppVersion.optional(),
  }),
  { providerOnly: "apps" },
);
export type AppWorkflowStartedData = z.infer<typeof AppWorkflowStarted.schema>;

/** All record types declared by `@niwa-labs/niwa-apps`. */
export const APP_TYPES = [AppPublished, AppActivated, AppApproved, AppRemoved, AppOpened, AppReported,
  AppWorkflowRequested, AppWorkflowStarted] as const;

export function appPublished(id?: string): TypeQuery<AppPublishedData> {
  return queryOf(AppPublished, id === undefined ? undefined : { id: AppId.parse(id) });
}

export function appActivated(id?: string): TypeQuery<AppActivatedData> {
  return queryOf(AppActivated, id === undefined ? undefined : { id: AppId.parse(id) });
}

export function appOpened(id?: string): TypeQuery<AppOpenedData> {
  return queryOf(AppOpened, id === undefined ? undefined : { id: AppId.parse(id) });
}

export function appReported(id?: string): TypeQuery<AppReportedData> {
  return queryOf(AppReported, id === undefined ? undefined : { id: AppId.parse(id) });
}

// -----------------------------------------------------------------------------
// Grant target helper & KV namespace helper

export function appTarget(id: string): string {
  return AppId.parse(id);
}

export function appKvNamespace(id: AppId | string): string {
  return `app:${AppId.parse(id)}`;
}

// -----------------------------------------------------------------------------
// Action Schemas & Action Refs

const CursorField = z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor");

export const AppSummarySchema = z.object({
  id: AppId,
  title: z.string().min(1),
  description: z.string().optional(),
  descriptionTruncated: z.literal(true).optional(),
  descriptionTotalChars: z.number().int().nonnegative().optional(),
  icon: z.string().optional(),
  entry: z.string().min(1),
  version: AppVersion.optional(),
  head: AppVersion.optional(),
  generation: z.number().int().nonnegative(),
  url: z.string().min(1),
  cockpitPath: z.string().min(1),
  author: z.string().min(1).optional(),
  pinned: z.boolean(),
  removed: z.boolean(),
  removedAt: z.number().int().nonnegative().optional(),
  workflowsCount: z.number().int().nonnegative(),
  versionsCount: z.number().int().nonnegative(),
  reportsCount: z.number().int().nonnegative(),
  pendingApprovalCount: z.number().int().nonnegative().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type AppSummary = z.infer<typeof AppSummarySchema>;

export const AppVersionSummarySchema = z.object({
  version: AppVersion,
  pendingPermissions: z.array(z.string()).optional(),
  capabilities: AppEffectivePolicySchema.shape.capabilities.optional()
    .describe("Owner only. Capabilities this release would have after approval."),
  title: z.string().min(1),
  description: z.string().optional(),
  icon: z.string().optional(),
  entry: z.string().min(1),
  note: z.string().optional(),
  author: z.string().min(1).optional(),
  workflows: z.record(z.string(), z.string()),
  workflowBindings: z.record(z.string(), AppWorkflowBindingSchema).optional(),
  triggers: z.array(AppTriggerSpec).optional(),
  dataSchema: AppDataSchemaSchema.optional(),
  approvalStatus: AppApprovalStatus,
  external: z.array(z.string()).optional(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  active: z.boolean(),
});
export type AppVersionSummary = z.infer<typeof AppVersionSummarySchema>;

export const AppWorkflowEntrySchema = z.object({
  name: z.string().min(1),
  workflowId: z.string().min(1),
  workflowVersion: z.string().min(1).optional(),
  installationId: z.string().min(1).optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type AppWorkflowEntry = z.infer<typeof AppWorkflowEntrySchema>;

export const AppReportEntrySchema = z.object({
  id: z.number().int().positive(),
  appId: AppId,
  version: AppVersion,
  kind: AppReportKind,
  code: z.string().optional(),
  message: z.string().min(1),
  stack: z.string().optional(),
  stackTruncated: z.literal(true).optional(),
  stackTotalChars: z.number().int().nonnegative().optional(),
  stackTotalBytes: z.number().int().nonnegative().optional(),
  readHint: z.string().optional(),
  source: z.string().optional(),
  line: z.number().int().nonnegative().optional(),
  col: z.number().int().nonnegative().optional(),
  occurrences: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative(),
});
export type AppReportEntry = z.infer<typeof AppReportEntrySchema>;

export const AppDetailSchema = z.object({
  id: AppId,
  ownerOnly: z.literal(true).optional(),
  audience: AppAudience.optional(),
  version: AppVersion.optional(),
  head: AppVersion.optional(),
  generation: z.number().int().nonnegative(),
  title: z.string().min(1),
  description: z.string().optional(),
  icon: z.string().optional(),
  entry: z.string().min(1),
  url: z.string().min(1),
  versionUrl: z.string().min(1).optional(),
  cockpitPath: z.string().min(1),
  author: z.string().min(1).optional(),
  external: z.array(z.string()).optional(),
  pinned: z.boolean(),
  removed: z.boolean(),
  removedAt: z.number().int().nonnegative().optional(),
  dataSchema: AppDataSchemaSchema.optional(),
  policy: AppEffectivePolicySchema,
  workflows: z.record(z.string(), z.string()),
  workflowBindings: z.record(z.string(), AppWorkflowBindingSchema),
  workflowEntries: z.array(AppWorkflowEntrySchema),
  triggers: z.array(AppTriggerSpec),
  files: z.array(AppStoredFileSchema),
  filesTotal: z.number().int().nonnegative(),
  filesTruncated: z.literal(true).optional(),
  filesReadHint: z.string().optional(),
  bundleFiles: z.record(z.string(), z.string()).optional(),
  versionsCount: z.number().int().nonnegative(),
  versions: z.array(AppVersionSummarySchema).optional(),
  versionsTruncated: z.literal(true).optional(),
  versionsReadHint: z.string().optional(),
  reportsCount: z.number().int().nonnegative(),
  reports: z.array(AppReportEntrySchema).optional(),
  reportsTruncated: z.literal(true).optional(),
  reportsReadHint: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type AppDetail = z.infer<typeof AppDetailSchema>;

export const AppPublishInput = z
  .object({
    createOnly: z.boolean().optional().describe("Require an unused id, including pending and removed apps"),
    viewerId: ViewerId.optional(),
    id: AppId.describe("Lowercase app identifier (e.g. 'todo', 'pr-review')"),
    dir: z.string().trim().min(1).optional().describe("Local directory path containing the app bundle"),
    file: z.string().trim().min(1).optional().describe("Single HTML, TS, or TSX file path to publish"),
    html: z.string().min(1).optional().describe("Inline HTML document string to publish as index.html"),
    expectedHead: AppVersion.nullable()
      .optional()
      .describe("Compare-and-swap active digest guard (null = create only, 64-hex = require current head, omit = unconditional)"),
    title: z.string().trim().min(1).max(120).optional().describe("Display title"),
    description: z.string().trim().min(1).max(500).optional().describe("Short description of the app"),
    icon: z.string().trim().min(1).max(64).optional().describe("Optional icon identifier or emoji"),
    entry: z.string().trim().min(1).max(256).optional().describe("Relative entry file inside the bundle"),
    external: z.array(z.string().trim().min(1)).optional().describe("Requested external http(s) origins"),
    permissions: AppPermissionsSchema.optional().describe("Additional plugin/action permissions requested by this release"),
    dataSchema: AppDataSchemaSchema.optional().describe("Optional KV data schema version pinned to this release"),
    allowIncompatibleSchema: z.boolean().optional().describe("Explicitly permit switching across incompatible data schemas"),
    pinned: z.boolean().optional().describe("Pin the app in Cockpit gallery/navigation"),
    ownerOnly: z.boolean().optional().describe("Set owner-only visibility when creating an app. Later releases inherit it."),
    audience: AppAudience.optional().describe("Owner-managed private viewers. Fixed at creation. Omit for a shared app."),
    note: z.string().trim().min(1).max(500).optional().describe("Release note for this version"),
  })
  .superRefine((input, ctx) => {
    const sources = [input.dir !== undefined, input.file !== undefined, input.html !== undefined].filter(Boolean).length;
    if (sources !== 1) {
      ctx.addIssue({
        code: "custom",
        message: "provide exactly one of 'dir', 'file', or 'html'",
        path: ["dir"],
      });
    }
  });
export type AppPublishInput = z.input<typeof AppPublishInput>;

export const AppPublishOutput = z.object({
  id: AppId,
  version: AppVersion,
  previousVersion: AppVersion.optional(),
  generation: z.number().int().nonnegative(),
  status: z.enum(["active", "pendingApproval"]),
  pendingPermissions: z.array(z.string()).optional(),
  title: z.string().min(1),
  description: z.string().optional(),
  icon: z.string().optional(),
  entry: z.string().min(1),
  url: z.string().min(1),
  versionUrl: z.string().min(1),
  cockpitPath: z.string().min(1),
  author: z.string().min(1).optional(),
  external: z.array(z.string()).optional(),
  pinned: z.boolean(),
  workflows: z.record(z.string(), z.string()),
  workflowBindings: z.record(z.string(), AppWorkflowBindingSchema),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  changed: z.boolean(),
  createdAt: z.number().int().nonnegative(),
});
export type AppPublishOutput = z.infer<typeof AppPublishOutput>;

export const AppListInput = z.object({
  viewerId: ViewerId.optional().describe("Owner only. Restrict results to the authenticated viewer."),
  includeRemoved: z.boolean().optional().describe("Include soft-removed apps (default false)"),
  pinnedOnly: z.boolean().optional().describe("Only return pinned apps (default false)"),
  limit: z.number().int().min(1).max(100).optional().describe("Max apps per page (default 20, max 100)"),
  cursor: CursorField,
});

export const AppListOutput = z.object({
  apps: z.array(AppSummarySchema),
  total: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});
export type AppListOutput = z.infer<typeof AppListOutput>;

export const AppGetInput = z.object({
  viewerId: ViewerId.optional().describe("Owner only. Enforce the authenticated viewer's audience."),
  id: AppId.describe("App identifier"),
  versions: z.boolean().optional().describe("Include version history list (default false)"),
  versionDigest: AppVersion.optional().describe("Select a single release when reading version history"),
  versionLimit: z.number().int().min(1).max(100).optional().describe("Max version rows returned when versions=true"),
  includeReports: z.boolean().optional().describe("Include recent runtime reports (default false)"),
  reportLimit: z.number().int().min(1).max(100).optional().describe("Max reports returned when includeReports=true"),
  detail: z.enum(["summary", "full"]).optional().describe('Detail level: "summary" (default) or "full"'),
});

export const AppActivateInput = z.object({
  viewerId: ViewerId.optional(),
  expectedHead: AppVersion.nullable().optional().describe("Only switch when the active digest still matches"),
  id: AppId.describe("App identifier"),
  version: AppVersion.describe("Existing approved 64-hex version digest to activate"),
  forceIncompatibleSchema: z
    .boolean()
    .optional()
    .describe("Explicitly permit activating a release whose dataSchema differs incompatibly"),
});

export const AppActivateOutput = z.object({
  id: AppId,
  version: AppVersion,
  previousVersion: AppVersion.optional(),
  generation: z.number().int().positive(),
  title: z.string().min(1),
  entry: z.string().min(1),
  url: z.string().min(1),
  versionUrl: z.string().min(1),
  workflows: z.record(z.string(), z.string()),
  workflowBindings: z.record(z.string(), AppWorkflowBindingSchema),
  triggersCount: z.number().int().nonnegative(),
  changed: z.boolean(),
});
export type AppActivateOutput = z.infer<typeof AppActivateOutput>;

export const AppApproveInput = z.object({
  viewerId: ViewerId.optional(),
  expectedPermissions: z.array(z.string().min(1)).optional().describe("Require the exact permissions reviewed for the pending release"),
  expectedCapabilities: AppEffectivePolicySchema.shape.capabilities.optional()
    .describe("Require the exact capabilities shown during review"),
  expectedAudience: AppAudience.nullable().optional()
    .describe("Require the reviewed audience, null for a shared app or ['owner'] for an owner-only app"),
  expectedHead: AppVersion.nullable().optional().describe("Only switch when the active digest still matches"),
  id: AppId.describe("App identifier"),
  version: AppVersion.describe("Pending release digest to approve or reject"),
  approve: z.boolean().optional().describe("True to approve and activate (default true); false to reject"),
  forceIncompatibleSchema: z.boolean().optional(),
});

export const AppApproveOutput = z.object({
  id: AppId,
  version: AppVersion,
  approvalStatus: AppApprovalStatus,
  activated: z.boolean(),
  generation: z.number().int().nonnegative().optional(),
  previousVersion: AppVersion.optional(),
});
export type AppApproveOutput = z.infer<typeof AppApproveOutput>;

export const AppWorkflowStartInput = z.strictObject({
  id: AppId.describe("App identifier"),
  workflow: z.string().trim().min(1).describe("Local workflow name declared in the active release (workflows/<name>.ts)"),
  expectedGeneration: z.number().int().positive().optional(),
  expectedHead: AppVersion.optional(),
  expectedWorkflowId: z.string().min(1).optional(),
  expectedWorkflowVersion: z.string().min(1).optional(),
  viewerId: ViewerId.optional().describe("Owner only. Bind the run to an authenticated viewer."),
  requestId: z.string().min(1).max(128).optional().describe("Stable request key scoped to this app and authenticated viewer"),
  args: z.unknown().optional().describe("Optional input arguments for the workflow"),
});

export const AppWorkflowStartOutput = z.object({
  run: z.string().min(1),
  appId: AppId,
  digest: AppVersion,
  generation: z.number().int().positive(),
  workflowId: z.string().min(1),
  workflowVersion: z.string().min(1),
});
export type AppWorkflowStartOutput = z.infer<typeof AppWorkflowStartOutput>;

export const AppRemoveInput = z.object({
  viewerId: ViewerId.optional(),
  id: AppId.describe("App identifier"),
  purge: z.boolean().optional().describe("Also delete stored bundle/user files on disk and all KV entries in namespace app:<id>"),
});

export const AppRemoveOutput = z.object({
  id: AppId,
  removed: z.boolean(),
  purged: z.boolean(),
  deletedKvKeys: z.number().int().nonnegative(),
  uninstalledTriggers: z.number().int().nonnegative(),
});
export type AppRemoveOutput = z.infer<typeof AppRemoveOutput>;

export const AppOpenInput = z.object({
  viewerId: ViewerId.optional(),
  id: AppId.describe("App identifier to open"),
  path: z.string().trim().min(1).max(1024).optional().describe("Optional internal subpath inside the app"),
});

export const AppOpenOutput = z.object({
  id: AppId,
  version: AppVersion,
  path: z.string().optional(),
  url: z.string().min(1),
  cockpitPath: z.string().min(1),
});
export type AppOpenOutput = z.infer<typeof AppOpenOutput>;

export const AppReportInput = z.object({
  viewerId: ViewerId.optional(),
  id: AppId.describe("App identifier"),
  version: AppVersion.describe("64-hex version digest of the running app"),
  kind: AppReportKind.optional().describe('Report kind: "error" (default), "unhandledrejection", or "custom"'),
  code: z.string().max(64).optional().describe("Optional short error code"),
  message: z.string().min(1).max(4096).describe("Error or diagnostic message"),
  stack: z.string().max(32768).optional().describe("Optional sanitized stack trace"),
  source: z.string().max(1024).optional().describe("Optional source filename"),
  line: z.number().int().nonnegative().optional(),
  col: z.number().int().nonnegative().optional(),
});

export const AppReportOutput = z.object({
  reportId: z.number().int().positive(),
  id: AppId,
  version: AppVersion,
  kind: AppReportKind,
  occurrences: z.number().int().positive(),
  deduplicated: z.boolean(),
  createdAt: z.number().int().nonnegative(),
});
export type AppReportOutput = z.infer<typeof AppReportOutput>;

export const appPublish = actionRef("app.publish", {
  description:
    "Publish an interactive sandboxed web app from inline HTML, a single file, or a directory bundle. Compiles TSX/React at publish time, validates workflows and permissions atomically, and advances the active generation.",
  input: AppPublishInput,
  output: AppPublishOutput,
  target: (input) => appTarget(input.id),
});

export const appList = actionRef("app.list", {
  description: "List published Niwa apps with active version, generation, pin state, and counts.",
  input: AppListInput,
  output: AppListOutput,
});

export const appGet = actionRef("app.get", {
  description: "Read one Niwa app's active version, generation, effective policy, workflow bindings, and files.",
  input: AppGetInput,
  output: AppDetailSchema,
  target: (input) => appTarget(input.id),
});

export const appActivate = actionRef("app.activate", {
  description:
    "Create a new generation activating an existing approved release digest, restoring its exact workflow code and triggers while verifying data schema compatibility.",
  input: AppActivateInput,
  output: AppActivateOutput,
  target: (input) => appTarget(input.id),
});

export const appApprove = actionRef("app.approve", {
  description: "Approve or reject extra permissions requested by a pendingApproval app release and activate it atomically.",
  input: AppApproveInput,
  output: AppApproveOutput,
  target: (input) => appTarget(input.id),
});

export const appWorkflowStart = actionRef("app.workflow.start", {
  description: "Start a local workflow bound to an app's active generation pinned to its exact release workflow version.",
  input: AppWorkflowStartInput,
  output: AppWorkflowStartOutput,
  target: (input) => appTarget(input.id),
});

export const appWorkflowProvenance = actionRef("app.workflow.provenance", {
  description: "Look up provider-attested app launch records for exact run ids.",
  internal: true,
  input: z.strictObject({
    runs: z.array(z.string().min(1)).max(200),
    workflowIds: z.array(z.string().min(1)).max(200).optional(),
  }),
  output: z.object({ entries: z.array(AppWorkflowStarted.schema), managed: z.array(z.string()).optional() }),
});

export const appRemove = actionRef("app.remove", {
  description: "Remove an app from active serving and cancel its triggers (pass purge=true to also delete files and KV state).",
  input: AppRemoveInput,
  output: AppRemoveOutput,
  target: (input) => appTarget(input.id),
});

export const appOpen = actionRef("app.open", {
  description: "Emit app.opened so an active Cockpit session opens the app.",
  input: AppOpenInput,
  output: AppOpenOutput,
  target: (input) => appTarget(input.id),
});

export const appReport = actionRef("app.report", {
  description: "Record a sanitized, deduplicated runtime error or diagnostic for a specific app release digest.",
  input: AppReportInput,
  output: AppReportOutput,
  target: (input) => appTarget(input.id),
});
