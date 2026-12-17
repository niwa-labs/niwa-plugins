/**
 * policy.ts — Niwa Apps access policy evaluation (Owner Override #1) and data schema compatibility checks.
 *
 * Owner Override #1 (MANDATORY):
 * - `apps({ fullAccessPlugins?: readonly string[] })` in `host.ts` grants Niwa Apps full automatic
 *   access to all actions of the listed plugins WITHOUT per-release manual approval prompts.
 * - `apps({ autoApprovedActions?: readonly string[] })` grants automatic access to specific actions
 *   or `prefix.*` patterns (e.g. read-only actions) while keeping unlisted actions of the same plugin
 *   gated behind explicit owner approval (`pendingApproval` -> `app.approve`).
 * - Unlisted plugins/actions remain restricted and require explicit owner approval (`pendingApproval` -> `app.approve`).
 * - Security-critical host boundaries (`access.*`, `plugin.*`, `niwa.host.*`, app lifecycle self-escalation,
 *   owner decisions, generic dispatchers) are ALWAYS hard-blocked regardless of config.
 */

import type {
  AppApprovalStatus,
  AppDataSchema,
  AppEffectivePolicy,
  AppPermissions,
  AppWorkflowBinding,
} from "./records.ts";

const HARD_BLOCKED_PREFIXES = ["access.", "plugin.", "niwa.host.", "kv."] as const;
const HARD_BLOCKED_EXACT = new Set([
  "app.publish",
  "app.activate",
  "app.remove",
  "app.approve",
  "app.workflow.start",
  "app.workflow.provenance",
  "initiative.generate",
  "initiative.approve",
  "initiative.review",
  "initiative.restore",
  "request.answer",
  "initiative.check",
  "initiative.decide",
  "initiative.submit",
  "initiative.delegate",
  "initiative.refresh",
  "delegate.decide",
  "delegate.revoke",
  "rin.proposal.approve",
  "rin.proposal.reject",
  "rin.edit.apply",
  "tool_call",
  "tool_search",
]);

const DEFAULT_PLUGIN_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  commitments: ["commitment.", "commitments."],
  sessions: ["session.", "sessions."],
  requests: ["request.", "requests."],
  tasks: ["task.", "tasks."],
  messages: ["message.", "messages."],
  timer: ["timer.", "timers."],
  timers: ["timer.", "timers."],
  agent: ["agent.", "agents."],
  agents: ["agent.", "agents."],
  workflow: ["workflow.", "workflows."],
  workflows: ["workflow.", "workflows."],
  apps: ["app.", "apps."],
};

/** Actions that an untrusted sandboxed app can NEVER request or execute. */
export function isHardBlockedAppAction(action: string): boolean {
  if (HARD_BLOCKED_EXACT.has(action)) return true;
  return HARD_BLOCKED_PREFIXES.some((prefix) => action.startsWith(prefix));
}

/** Check whether an action or permission pattern belongs to a configured `fullAccessPlugins` entry. */
export function pluginCoversPermission(
  pluginName: string,
  permission: string,
  customPrefixes?: Readonly<Record<string, readonly string[]>>,
): boolean {
  const cleanPlugin = pluginName.trim().toLowerCase();
  const cleanPerm = permission.trim().toLowerCase();
  if (
    cleanPlugin === "" ||
    cleanPlugin === "*" ||
    cleanPlugin === "access" ||
    cleanPlugin === "plugin" ||
    cleanPlugin === "host"
  ) {
    return false;
  }
  if (cleanPerm === cleanPlugin) return true;
  if (cleanPerm === `${cleanPlugin}.*` || cleanPerm.startsWith(`${cleanPlugin}.`)) return true;

  const extra = customPrefixes?.[cleanPlugin] ?? customPrefixes?.[pluginName] ?? [];
  for (const prefix of extra) {
    const norm = prefix.toLowerCase();
    const withDot = norm.endsWith(".") ? norm : `${norm}.`;
    if (cleanPerm === norm || cleanPerm === `${withDot}*` || cleanPerm.startsWith(withDot)) return true;
  }

  const defaults = DEFAULT_PLUGIN_PREFIXES[cleanPlugin];
  if (defaults !== undefined) {
    for (const prefix of defaults) {
      const stem = prefix.endsWith(".") ? prefix.slice(0, -1) : prefix;
      if (cleanPerm === stem || cleanPerm === `${prefix}*` || cleanPerm.startsWith(prefix)) return true;
    }
  }

  if (cleanPlugin.endsWith("s") && cleanPlugin.length > 2) {
    const singular = cleanPlugin.slice(0, -1);
    if (cleanPerm === singular || cleanPerm === `${singular}.*` || cleanPerm.startsWith(`${singular}.`)) return true;
  }
  return false;
}

/** Check whether an already-approved permission pattern covers a requested permission. */
function approvedSetCovers(
  approved: ReadonlySet<string>,
  requested: string,
  customPrefixes?: Readonly<Record<string, readonly string[]>>,
): boolean {
  if (approved.has(requested)) return true;
  for (const existing of approved) {
    if (existing.endsWith(".*")) {
      const prefix = existing.slice(0, -1);
      if (requested.startsWith(prefix)) return true;
    } else if (!existing.includes(".")) {
      if (pluginCoversPermission(existing, requested, customPrefixes)) return true;
    }
  }
  return false;
}

function isForbiddenPermissionItem(item: string): boolean {
  const lower = item.toLowerCase();
  return (
    lower === "*" ||
    isHardBlockedAppAction(item) ||
    isHardBlockedAppAction(lower) ||
    lower === "access" ||
    lower === "plugin" ||
    lower === "host"
  );
}

function sanitizeAutoApprovedActions(actions: readonly string[] | undefined): string[] {
  if (actions === undefined || actions.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of actions) {
    const item = raw.trim();
    if (item === "") continue;
    const lower = item.toLowerCase();
    if (isForbiddenPermissionItem(item) || lower === "kv" || lower === "niwa.host") {
      continue;
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export interface PolicyEvaluationInput {
  readonly fullAccessPlugins: readonly string[];
  readonly autoApprovedActions?: readonly string[];
  readonly pluginActionPrefixes?: Readonly<Record<string, readonly string[]>>;
  readonly requested?: AppPermissions;
  readonly previouslyApproved?: readonly string[];
  readonly previouslyApprovedExternal?: readonly string[];
  readonly workflowBindings: Readonly<Record<string, AppWorkflowBinding>>;
}

export interface PolicyEvaluationResult {
  readonly approvalStatus: AppApprovalStatus;
  readonly pendingPermissions: readonly string[];
  readonly requestedList: readonly string[];
  readonly effectivePolicy: AppEffectivePolicy;
}

/**
 * Evaluate a release's requested permissions against host `fullAccessPlugins`,
 * `autoApprovedActions`, and any previously approved permissions for this app.
 *
 * - Default capabilities (own KV `state`, own `files`, `report`, `ui`) require ZERO approval.
 * - Any requested plugin/action covered by `fullAccessPlugins` or `autoApprovedActions` requires ZERO approval.
 * - Sanitized `autoApprovedActions` are always included in `effectivePolicy.approvedActions`.
 * - Hard-blocked security boundaries are rejected regardless of config.
 * - Any requested plugin/action NOT covered by host config (and not previously approved) puts
 *   the release into `pendingApproval` without disrupting the currently active version.
 */
export function evaluateReleasePolicy(input: PolicyEvaluationInput): PolicyEvaluationResult {
  const fullAccess = [...new Set(input.fullAccessPlugins.map((p) => p.trim()).filter((p) => p.length > 0))];
  const autoApproved = sanitizeAutoApprovedActions(input.autoApprovedActions);
  const autoApprovedSet = new Set(autoApproved);
  const prevApprovedSet = new Set(input.previouslyApproved ?? []);
  const prevExternalSet = new Set(input.previouslyApprovedExternal ?? []);

  const requestedList: string[] = [];
  const pendingPermissions: string[] = [];
  const baseApprovedActions: string[] = [...new Set([...autoApproved, ...prevApprovedSet])];

  const req = input.requested;
  const candidateItems: string[] = [];
  if (req?.plugins !== undefined) candidateItems.push(...req.plugins);
  if (req?.actions !== undefined) candidateItems.push(...req.actions);
  if (req?.sessions === true) candidateItems.push("sessions");
  if (req?.requests === true) candidateItems.push("requests");

  for (const rawItem of candidateItems) {
    const item = rawItem.trim();
    if (item === "") continue;
    requestedList.push(item);

    if (isForbiddenPermissionItem(item)) {
      pendingPermissions.push(`forbidden:${item}`);
      continue;
    }

    const coveredByFullAccess = fullAccess.some((plug) =>
      pluginCoversPermission(plug, item, input.pluginActionPrefixes),
    );
    if (coveredByFullAccess) {
      continue;
    }

    if (approvedSetCovers(autoApprovedSet, item, input.pluginActionPrefixes)) {
      continue;
    }

    if (approvedSetCovers(prevApprovedSet, item, input.pluginActionPrefixes)) {
      continue;
    }

    pendingPermissions.push(item);
  }

  const reqExternal = req?.external ?? [];
  for (const origin of reqExternal) {
    if (!prevExternalSet.has(origin)) {
      pendingPermissions.push(`external:${origin}`);
    }
  }

  const uniquePending = [...new Set(pendingPermissions)];
  const approvalStatus: AppApprovalStatus = uniquePending.length === 0 ? "approved" : "pendingApproval";

  const baseApprovedSet = new Set(baseApprovedActions);
  const hasSessions =
    fullAccess.some((p) => pluginCoversPermission(p, "sessions", input.pluginActionPrefixes)) ||
    (approvalStatus === "approved" &&
      (req?.sessions === true || approvedSetCovers(baseApprovedSet, "sessions", input.pluginActionPrefixes)));
  const hasRequests =
    fullAccess.some((p) => pluginCoversPermission(p, "requests", input.pluginActionPrefixes)) ||
    (approvalStatus === "approved" &&
      (req?.requests === true || approvedSetCovers(baseApprovedSet, "requests", input.pluginActionPrefixes)));

  const effectivePolicy: AppEffectivePolicy = {
    fullAccessPlugins: fullAccess,
    approvedActions:
      approvalStatus === "approved" ? [...new Set([...baseApprovedActions, ...requestedList])] : baseApprovedActions,
    capabilities: {
      state: true,
      files: req?.files ?? true,
      workflows: req?.workflows ?? (Object.keys(input.workflowBindings).length > 0 || fullAccess.some((p) => pluginCoversPermission(p, "workflow", input.pluginActionPrefixes))),
      sessions: hasSessions,
      requests: hasRequests,
    },
    workflowBindings: input.workflowBindings,
    approvalStatus,
    external: approvalStatus === "approved" ? [...new Set([...prevExternalSet, ...reqExternal])] : [...prevExternalSet],
  };

  return {
    approvalStatus,
    pendingPermissions: uniquePending,
    requestedList: [...new Set(requestedList)],
    effectivePolicy,
  };
}

/**
 * Check whether activating a release with `target` data schema is compatible with the
 * currently active `current` data schema (Astra §2.7 item 5).
 */
export function checkDataSchemaCompatibility(
  current: AppDataSchema | undefined,
  target: AppDataSchema | undefined,
): { readonly compatible: true } | { readonly compatible: false; readonly reason: string } {
  if (current === undefined || target === undefined) {
    return { compatible: true };
  }
  if (current.version !== target.version) {
    const targetDeclaresCurrent = target.compatibleWith?.includes(current.version) === true;
    const currentDeclaresTarget = current.compatibleWith?.includes(target.version) === true;
    if (!targetDeclaresCurrent && !currentDeclaresTarget) {
      return {
        compatible: false,
        reason: `data schema v${String(target.version)} is incompatible with active data schema v${String(current.version)}; restore a compatible data snapshot or pass forceIncompatibleSchema: true`,
      };
    }
  }
  if (current.fields !== undefined && target.fields !== undefined) {
    for (const [field, currentType] of Object.entries(current.fields)) {
      const targetType = target.fields[field];
      if (targetType !== undefined && targetType !== currentType) {
        return {
          compatible: false,
          reason: `data schema field "${field}" type changed (${currentType} -> ${targetType})`,
        };
      }
    }
  }
  return { compatible: true };
}
