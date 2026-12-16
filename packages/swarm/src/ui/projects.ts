import type { NiwaClient } from "@niwa-labs/niwa/ui";
import { callSwarm, readAppState, stateKey, writeAppState } from "./client.ts";

export interface GitRoot {
  readonly id: string;
  readonly rev: number;
  readonly name: string;
  readonly remote: { readonly host: string; readonly path: string } | null;
  readonly base: string;
  readonly source: "config" | "action";
}

export interface GitRootPin {
  readonly id: string;
  readonly rev: number;
}

interface GitRootListPage {
  readonly items: readonly GitRoot[];
  readonly nextCursor: string | null;
}

interface GitRootResolveResult {
  readonly root: GitRoot;
  readonly local: string;
  readonly worktreesRoot: string;
}

export interface ResolvedGitRoot {
  readonly root: GitRoot;
  readonly rootPin: GitRootPin;
  readonly repo: { readonly host: string; readonly path: string; readonly local: string };
  readonly base: string;
  readonly worktrees: string;
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isAbsolutePath = (v: string) => nonEmpty(v) && /^(?:\/|[a-z]:[\\/])[^\0\r\n]+$/i.test(v);

function validRemote(remote: GitRoot["remote"]): boolean {
  return remote === null || (nonEmpty(remote?.host) && nonEmpty(remote?.path));
}

export function isValidGitRoot(root: unknown): root is GitRoot {
  if (!root || typeof root !== "object") return false;
  const r = root as GitRoot;
  return (
    typeof r.id === "string" &&
    /^root-[0-9a-f]{32}$/.test(r.id) &&
    Number.isSafeInteger(r.rev) &&
    r.rev > 0 &&
    nonEmpty(r.name) &&
    validRemote(r.remote) &&
    nonEmpty(r.base) &&
    (r.source === "action" || r.source === "config")
  );
}

export function sameGitRoot(a: GitRoot, b: GitRoot): boolean {
  return (
    a.id === b.id &&
    a.rev === b.rev &&
    a.name === b.name &&
    a.base === b.base &&
    (a.remote?.host ?? null) === (b.remote?.host ?? null) &&
    (a.remote?.path ?? null) === (b.remote?.path ?? null)
  );
}

export function toRootPin(root: GitRoot): GitRootPin {
  return {
    id: root.id,
    rev: root.rev,
  };
}

export interface RootCatalog {
  readonly roots: readonly GitRoot[];
  readonly selected?: GitRoot;
}

export async function listRegisteredRoots(
  client: NiwaClient,
  viewerId: string,
  previous?: GitRoot | null,
): Promise<RootCatalog> {
  const prefKey = stateKey(viewerId, "selectedRootId");
  let savedId: string | undefined;
  if (previous === undefined) {
    const saved = await readAppState<unknown>(client, prefKey);
    if (nonEmpty(saved)) savedId = saved;
  }

  const roots: GitRoot[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;

  do {
    const page: GitRootListPage = await callSwarm<GitRootListPage>(
      client,
      "git.root.list",
      cursor ? { cursor } : {},
    );
    if (!Array.isArray(page?.items)) {
      throw new Error("Не удалось прочитать реестр проектов Niwa.");
    }
    for (const root of page.items) {
      if (!isValidGitRoot(root) || seen.has(root.id)) {
        throw new Error("Реестр проектов изменился. Обновите список.");
      }
      roots.push(root);
      seen.add(root.id);
    }
    cursor = page.nextCursor ?? null;
    if (cursor !== null && (!cursor || cursor !== page.items[page.items.length - 1]?.id)) {
      throw new Error("Нарушен порядок страниц реестра проектов.");
    }
  } while (cursor);

  const selected =
    previous === undefined
      ? savedId
        ? roots.find((r) => r.id === savedId) ?? roots[0]
        : roots[0]
      : previous
        ? roots.find((r) => sameGitRoot(previous, r))
        : undefined;

  if (selected && roots[0] !== selected) {
    const idx = roots.indexOf(selected);
    if (idx > 0) {
      roots.splice(idx, 1);
      roots.unshift(selected);
    }
  }

  return { roots, selected };
}

export async function resolveRegisteredRoot(
  client: NiwaClient,
  selected: GitRoot,
): Promise<ResolvedGitRoot> {
  const result = await callSwarm<GitRootResolveResult>(client, "git.root.resolve", {
    id: selected.id,
    rev: selected.rev,
  });
  if (
    !isValidGitRoot(result?.root) ||
    !sameGitRoot(selected, result.root) ||
    !isAbsolutePath(result.local) ||
    !isAbsolutePath(result.worktreesRoot)
  ) {
    throw new Error("Привязка проекта изменилась. Выберите проект заново.");
  }
  const { remote, base, name } = result.root;
  const safeLocalSlug = name.trim().replace(/[\s*@:{}%/\\]+/g, "-") || "repo";
  return {
    root: result.root,
    rootPin: toRootPin(result.root),
    repo: remote
      ? { host: remote.host, path: remote.path, local: result.local }
      : { host: "local", path: safeLocalSlug, local: result.local },
    base,
    worktrees: result.worktreesRoot,
  };
}

export function rememberSelectedRoot(
  client: NiwaClient,
  viewerId: string,
  rootId: string,
): Promise<void> {
  return writeAppState(client, stateKey(viewerId, "selectedRootId"), rootId);
}
