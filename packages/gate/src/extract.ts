/**
 * Extract structured command/file-tool context and session/worktree metadata
 * from a reverse permission `RequestCreated` record across all Niwa harnesses
 * (Claude Code, Codex, ACP, and custom harnesses).
 */

import path from "node:path";
import type { z } from "zod";

import { isToolSubject } from "@niwa-labs/niwa/core";
import type { Address, HandlerContext, JournalReader, Question, StoredRecord, ToolSubject } from "@niwa-labs/niwa/core";
import { WorktreeCreated, WorktreeRemoved, gitRootMatch } from "@niwa-labs/niwa/git/records";
import type { RequestCreated } from "@niwa-labs/niwa/requests/records";
import { SessionReverseAsked, SessionStarted, sessionGet } from "@niwa-labs/niwa/sessions/records";
import type { SessionRef } from "@niwa-labs/niwa/sessions/records";

import { isPathInsideRoots } from "./parser/index.ts";

export interface ExtractedPermissionRequest {
  readonly requestId: z.output<typeof RequestCreated.schema>["id"];
  readonly session?: SessionRef;
  readonly sessionId?: string;
  readonly starter?: Address;
  readonly tool: string;
  readonly kind: string;
  readonly isShell: boolean;
  readonly isExtraPermissions: boolean;
  readonly command?: string;
  readonly filePaths: readonly string[];
  readonly commandDisplay: string;
  readonly cwd: string;
  readonly worktreeRoot: string;
}

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "shell",
  "sh",
  "zsh",
  "powershell",
  "commandexecution",
  "run_command",
  "execute",
  "terminal",
]);

const FILE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "ls",
  "edit",
  "write",
  "notebookedit",
  "filechange",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function tryParseJsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

function readStringField(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) return val;
  }
  return undefined;
}

function extractPathsFromObject(obj: Record<string, unknown> | undefined): string[] {
  if (!obj) return [];
  const paths: string[] = [];
  for (const key of ["file_path", "notebook_path", "path", "filePath", "target_file"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) paths.push(val.trim());
  }
  const list = obj["paths"];
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item === "string" && item.trim().length > 0) paths.push(item.trim());
    }
  }
  return paths;
}

/** Extract shell command, file paths, and per-request cwd from raw harness payload + ToolSubject. */
export function extractToolPayload(
  question: Extract<Question, { kind: "permission" }>,
  raw?: { readonly method: string; readonly params: unknown },
): {
  readonly tool: string;
  readonly kind: string;
  readonly isShell: boolean;
  readonly isExtraPermissions: boolean;
  readonly command?: string;
  readonly filePaths: readonly string[];
  readonly requestCwd?: string;
  readonly commandDisplay: string;
} {
  const subject: ToolSubject | undefined = isToolSubject(question.subject) ? question.subject : undefined;
  const params = asRecord(raw?.params);

  // 1. Codex `item/commandExecution/requestApproval`
  if (raw?.method === "item/commandExecution/requestApproval" && params) {
    const command = readStringField(params, ["command"]);
    const requestCwd = readStringField(params, ["cwd"]);
    if (command !== undefined) {
      return {
        tool: subject?.tool ?? "commandExecution",
        kind: subject?.kind ?? "execute",
        isShell: true,
        isExtraPermissions: false,
        command,
        filePaths: [],
        ...(requestCwd === undefined ? {} : { requestCwd }),
        commandDisplay: command,
      };
    }
  }

  // 2. Codex `item/permissions/requestApproval` (network / filesystem permission elevation)
  if (raw?.method === "item/permissions/requestApproval" || subject?.kind === "permissions") {
    return {
      tool: subject?.tool ?? "permissions",
      kind: "permissions",
      isShell: false,
      isExtraPermissions: true,
      filePaths: [],
      commandDisplay: subject?.target ?? question.title,
    };
  }

  // 3. Codex `item/fileChange/requestApproval`
  if (raw?.method === "item/fileChange/requestApproval") {
    const paths = (subject?.target ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => (line.startsWith("root ") ? line.slice("root ".length).trim() : line));
    return {
      tool: subject?.tool ?? "fileChange",
      kind: "edit",
      isShell: false,
      isExtraPermissions: false,
      filePaths: paths,
      commandDisplay: paths.length > 0 ? `fileChange ${paths.join(", ")}` : question.title,
    };
  }

  // 4. Claude Code `canUseTool` (`{ toolName, input, blockedPath }`)
  if (raw?.method === "canUseTool" && params) {
    const toolName = readStringField(params, ["toolName"]) ?? subject?.tool ?? subject?.kind ?? "unknown";
    const toolLower = toolName.toLowerCase();
    const inputObj = asRecord(params["input"]);
    const isShell = SHELL_TOOL_NAMES.has(toolLower) || subject?.kind === "execute";
    if (isShell) {
      const command = readStringField(inputObj, ["command", "cmd", "script"]) ?? extractCommandFromTarget(subject?.target);
      const requestCwd = readStringField(inputObj, ["cwd", "workdir"]);
      return {
        tool: toolName,
        kind: subject?.kind ?? "execute",
        isShell: true,
        isExtraPermissions: false,
        ...(command === undefined ? {} : { command }),
        filePaths: [],
        ...(requestCwd === undefined ? {} : { requestCwd }),
        commandDisplay: command ?? subject?.target ?? question.title,
      };
    }
    const paths = extractPathsFromObject(inputObj);
    const blockedPath = readStringField(params, ["blockedPath"]);
    if (paths.length === 0 && blockedPath) paths.push(blockedPath);
    if (paths.length === 0 && subject?.target && FILE_TOOL_NAMES.has(toolLower)) {
      paths.push(subject.target);
    }
    return {
      tool: toolName,
      kind: subject?.kind ?? "other",
      isShell: false,
      isExtraPermissions: false,
      filePaths: paths,
      commandDisplay: paths.length > 0 ? `${toolName} ${paths.join(", ")}` : `${toolName}: ${subject?.target ?? question.title}`,
    };
  }

  // 5. ACP `session/request_permission` (`{ toolCall: { name, kind, rawInput, locations } }`)
  const toolCall = asRecord(params?.["toolCall"]);
  if (toolCall) {
    const toolName = readStringField(toolCall, ["name"]) ?? subject?.tool ?? subject?.kind ?? "unknown";
    const kind = readStringField(toolCall, ["kind"]) ?? subject?.kind ?? "other";
    const rawInput = asRecord(toolCall["rawInput"]);
    const isShell = kind === "execute" || SHELL_TOOL_NAMES.has(toolName.toLowerCase());
    if (isShell) {
      const command =
        readStringField(rawInput, ["command", "cmd", "script"]) ??
        extractCommandFromTarget(subject?.target);
      const requestCwd = readStringField(rawInput, ["cwd", "workdir"]);
      return {
        tool: toolName,
        kind,
        isShell: true,
        isExtraPermissions: false,
        ...(command === undefined ? {} : { command }),
        filePaths: [],
        ...(requestCwd === undefined ? {} : { requestCwd }),
        commandDisplay: command ?? subject?.target ?? question.title,
      };
    }
    const paths: string[] = [];
    const locations = toolCall["locations"];
    if (Array.isArray(locations)) {
      for (const loc of locations) {
        const p = readStringField(asRecord(loc), ["path"]);
        if (p) paths.push(p);
      }
    }
    for (const p of extractPathsFromObject(rawInput)) {
      if (!paths.includes(p)) paths.push(p);
    }
    return {
      tool: toolName,
      kind,
      isShell: false,
      isExtraPermissions: false,
      filePaths: paths,
      commandDisplay: paths.length > 0 ? `${toolName} ${paths.join(", ")}` : `${toolName}: ${subject?.target ?? question.title}`,
    };
  }

  // 6. Generic fallback using `question.subject` alone (covers custom/test harnesses).
  const tool = subject?.tool ?? subject?.kind ?? "unknown";
  const kind = subject?.kind ?? "other";
  const toolLower = tool.toLowerCase();
  const isShell = kind === "execute" || SHELL_TOOL_NAMES.has(toolLower);

  if (isShell) {
    const command = extractCommandFromTarget(subject?.target) ?? subject?.target;
    return {
      tool,
      kind,
      isShell: true,
      isExtraPermissions: false,
      ...(command === undefined ? {} : { command }),
      filePaths: [],
      commandDisplay: command ?? question.title,
    };
  }

  const isFile = kind === "read" || kind === "search" || kind === "edit" || FILE_TOOL_NAMES.has(toolLower);
  const parsedTarget = subject?.target ? tryParseJsonRecord(subject.target) : undefined;
  const filePaths = isFile
    ? parsedTarget
      ? extractPathsFromObject(parsedTarget)
      : subject?.target
        ? subject.target
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l.length > 0)
        : []
    : [];

  return {
    tool,
    kind,
    isShell: false,
    isExtraPermissions: false,
    filePaths,
    commandDisplay: filePaths.length > 0 ? `${tool} ${filePaths.join(", ")}` : `${tool}: ${subject?.target ?? question.title}`,
  };
}

function extractCommandFromTarget(target: string | undefined): string | undefined {
  if (!target) return undefined;
  const parsed = tryParseJsonRecord(target);
  if (parsed) {
    const cmd = readStringField(parsed, ["command", "cmd", "script"]);
    if (cmd) return cmd;
  }
  return target;
}

/** Find an active managed worktree path containing `cwd` from journal records. */
function findManagedWorktreeFromJournal(journal: JournalReader | undefined, cwd: string): string | undefined {
  if (!journal) return undefined;
  const removed = new Set<string>();
  for (const row of journal.find({ type: WorktreeRemoved.name })) {
    const parsed = WorktreeRemoved.schema.safeParse(row.data);
    if (parsed.success) removed.add(parsed.data.id);
  }
  let bestMatch: string | undefined;
  for (const row of journal.find({ type: WorktreeCreated.name })) {
    const parsed = WorktreeCreated.schema.safeParse(row.data);
    if (!parsed.success || removed.has(parsed.data.id)) continue;
    const wtPath = path.resolve(parsed.data.path);
    if (isPathInsideRoots(cwd, cwd, [wtPath])) {
      if (bestMatch === undefined || wtPath.length > bestMatch.length) {
        bestMatch = wtPath;
      }
    }
  }
  return bestMatch;
}

/**
 * Resolve full permission request context by linking `RequestCreated` back to
 * `SessionReverseAsked`, `SessionStarted` / `session.get`, and managed worktree metadata.
 */
export async function resolvePermissionRequest(
  created: z.output<typeof RequestCreated.schema>,
  stored: StoredRecord,
  journal: JournalReader | undefined,
  ctx: HandlerContext,
  options?: {
    readonly defaultWorktreeRoot?: string;
    readonly resolveWorktreeRoot?: (cwd: string) => string | undefined;
  },
): Promise<ExtractedPermissionRequest | undefined> {
  if (created.input.kind !== "permission") return undefined;

  const causeRecord = stored.cause !== null ? journal?.get(stored.cause) : undefined;
  const reverseAsked =
    causeRecord !== undefined && causeRecord.type === SessionReverseAsked.name
      ? SessionReverseAsked.schema.safeParse(causeRecord.data).data
      : undefined;

  const session = reverseAsked?.session;
  const starter = reverseAsked?.starter;
  const payload = extractToolPayload(created.input, reverseAsked?.raw);

  // Resolve session metadata from journal `SessionStarted` (fast path) and `session.get` (fallback).
  let sessionId: string | undefined;
  let sessionCwd: string | undefined;

  if (session !== undefined) {
    const startedRow = journal?.find({ type: SessionStarted.name, field: "session", equals: session }).at(-1);
    const started = startedRow !== undefined ? SessionStarted.schema.safeParse(startedRow.data).data : undefined;
    if (started !== undefined) {
      sessionId = started.id;
      sessionCwd = started.cwd;
    }
    if (sessionCwd === undefined && sessionId !== undefined) {
      const got = await ctx.outcome(sessionGet, { id: sessionId });
      if (got.status === "completed" && got.value.cwd) {
        sessionCwd = got.value.cwd;
      }
    }
  }

  const effectiveSessionCwd = sessionCwd ?? payload.requestCwd ?? options?.defaultWorktreeRoot ?? process.cwd();
  const effectiveCommandCwd = payload.requestCwd ?? effectiveSessionCwd;

  // Determine primary worktree boundary root.
  let worktreeRoot =
    options?.resolveWorktreeRoot?.(effectiveSessionCwd) ??
    findManagedWorktreeFromJournal(journal, effectiveSessionCwd);

  if (worktreeRoot === undefined && path.isAbsolute(effectiveSessionCwd)) {
    const matched = await ctx.outcome(gitRootMatch, { cwd: effectiveSessionCwd });
    if (matched.status === "completed" && matched.value.worktree !== null) {
      worktreeRoot = matched.value.worktree;
    }
  }

  worktreeRoot = path.resolve(worktreeRoot ?? options?.defaultWorktreeRoot ?? effectiveSessionCwd);

  return {
    requestId: created.id,
    ...(session === undefined ? {} : { session }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(starter === undefined ? {} : { starter }),
    tool: payload.tool,
    kind: payload.kind,
    isShell: payload.isShell,
    isExtraPermissions: payload.isExtraPermissions,
    ...(payload.command === undefined ? {} : { command: payload.command }),
    filePaths: payload.filePaths,
    commandDisplay: payload.commandDisplay,
    cwd: path.resolve(effectiveCommandCwd),
    worktreeRoot,
  };
}
