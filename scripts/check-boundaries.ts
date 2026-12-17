import { readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import * as ts from "typescript";

export type Repo = "niwa" | "plugins" | "rin" | "pstack" | "mcode-stack";

// Zones, lowest first. A package may import its own zone or a lower one.
// Leaves (surfaces, compositions, the umbrella, testing) are imported by
// nothing except the umbrella.
export type Zone = "independent" | "foundation" | "built" | "leaf";

export type Kind =
  | "library"
  | "foundation"
  | "plugin"
  | "script-library"
  | "app"
  | "surface"
  | "composition"
  | "testing"
  | "umbrella";

/** "*" allows every exported entry; a list allows only those entries. */
export type EntryAllowance = "*" | readonly string[];

export type PackageSpec = {
  repo: Repo;
  zone: Zone;
  kind: Kind;
  entries: readonly string[];
  /** Entries a package may export but need not. */
  optionalEntries?: readonly string[];
  deps: Readonly<Record<string, EntryAllowance>>;
};

const ZONE_RANK: Record<Zone, number> = { independent: 0, foundation: 1, built: 2, leaf: 3 };

const ROOT = ["."] as const;
/** The client module entries a plugin may export for the browser UI, plus optional surface rows. */
const COCKPIT_ENTRY = "./cockpit";
const UI_ENTRY = "./ui";
const SURFACE_ENTRY = "./surface";
const SURFACE_CONTRACT_ENTRY = "./contract";
const SURFACE_CONTRACT = { "@niwa-labs/surface": [SURFACE_CONTRACT_ENTRY] } as const;
/** What a browser UI module is built on; only the files of the ui entry may import them. */
const COCKPIT_LIBS = {
  "@niwa-labs/ui": ROOT,
  "@niwa-labs/ui-kit": ROOT,
} as const;
const PLUGIN = [".", "./records"] as const;
const PLUGIN_FLOW = [".", "./records", "./flow"] as const;
const CONTRACTS = { "@niwa-labs/core": ROOT } as const;
const SCRIPT_TYPES = { "@niwa-labs/script": "*" } as const;
const RECORDS = ["./records"] as const;
const ON_HOST = { "@niwa-labs/plugin": "*", ...CONTRACTS } as const;

// History keeps no state of its own: it reads and searches transcripts, and sessions calls it while
// it runs. Sessions may therefore import its root entry, not only its records.
const ROOT_READERS: Readonly<Record<string, readonly string[]>> = { "@niwa-labs/history": ["@niwa-labs/sessions"] };

function lib(deps: PackageSpec["deps"] = {}): PackageSpec {
  return { repo: "niwa", zone: "independent", kind: "library", entries: ROOT, deps };
}

function basePlugin(deps: PackageSpec["deps"] = {}, entries: readonly string[] = PLUGIN): PackageSpec {
  return {
    repo: "niwa",
    zone: "built",
    kind: "plugin",
    entries,
    optionalEntries: [COCKPIT_ENTRY, UI_ENTRY, SURFACE_ENTRY],
    deps: { ...ON_HOST, ...COCKPIT_LIBS, ...SURFACE_CONTRACT, ...deps },
  };
}

function extraPlugin(deps: PackageSpec["deps"] = {}, entries: readonly string[] = PLUGIN): PackageSpec {
  return {
    repo: "plugins",
    zone: "built",
    kind: "plugin",
    entries,
    optionalEntries: [COCKPIT_ENTRY, UI_ENTRY, SURFACE_ENTRY],
    deps: { ...ON_HOST, ...COCKPIT_LIBS, ...SURFACE_CONTRACT, ...deps },
  };
}

function leaf(kind: Kind, deps: PackageSpec["deps"], repo: Repo = "niwa"): PackageSpec {
  return { repo, zone: "leaf", kind, entries: ROOT, deps };
}

const KIND_DEPS = { ...CONTRACTS, "@niwa-labs/harness": "*", "@niwa-labs/sandbox": "*" } as const;

const NIWA_CORE_GRAPH: Record<string, PackageSpec> = {
  // Zone I: needs no host; at most the contracts entry of core.
  "@niwa-labs/script": { ...lib(), entries: [".", "./api"] },
  "@niwa-labs/flow": lib({ "@niwa-labs/script": "*" }),
  "@niwa-labs/harness": { ...lib({ ...CONTRACTS, "@niwa-labs/sandbox": "*" }), entries: [".", "./options"] },
  "@niwa-labs/acp": lib({ ...CONTRACTS, "@niwa-labs/harness": "*" }),
  "@niwa-labs/harness-agy": lib({ ...KIND_DEPS, "@niwa-labs/acp": "*" }),
  "@niwa-labs/harness-claude": lib(KIND_DEPS),
  "@niwa-labs/harness-deepseek": lib({ ...KIND_DEPS, "@niwa-labs/acp": "*" }),
  "@niwa-labs/harness-grok": lib({ ...KIND_DEPS, "@niwa-labs/acp": "*" }),
  "@niwa-labs/harness-mcode": { ...lib({ ...KIND_DEPS, "@niwa-labs/acp": "*" }), entries: [".", "./shared"] },
  "@niwa-labs/harness-ncode": lib({ ...KIND_DEPS, "@niwa-labs/acp": "*", "@niwa-labs/harness-mcode": "*" }),
  "@niwa-labs/harness-codex": lib(KIND_DEPS),
  "@niwa-labs/harness-pi": lib(KIND_DEPS),
  "@niwa-labs/harness-zcode": lib(KIND_DEPS),
  "@niwa-labs/harness-opencode": lib({ ...KIND_DEPS, "@niwa-labs/acp": "*" }),
  "@niwa-labs/digest": lib({ "@niwa-labs/harness": "*" }),
  "@niwa-labs/sandbox": { ...lib(), entries: [".", "./profiles"] },
  "@niwa-labs/signal": lib(CONTRACTS),
  "@niwa-labs/ui-kit": { ...lib(), entries: [".", "./theme.css"] },
  "@niwa-labs/upstream-map": { ...lib(), entries: [".", "./cli"] },

  // Zone II: the foundation.
  "@niwa-labs/core": { repo: "niwa", zone: "foundation", kind: "foundation", entries: [".", "./journal"], deps: {} },
  "@niwa-labs/plugin": { repo: "niwa", zone: "foundation", kind: "foundation", entries: ROOT, deps: CONTRACTS },
  "@niwa-labs/client": { repo: "niwa", zone: "foundation", kind: "foundation", entries: [".", "./lite"], deps: CONTRACTS },
  "@niwa-labs/host": {
    repo: "niwa",
    zone: "foundation",
    kind: "foundation",
    entries: ROOT,
    deps: { "@niwa-labs/core": "*", "@niwa-labs/plugin": "*", "@niwa-labs/client": "*" },
  },

  // Zone III: base plugins.
  "@niwa-labs/kv": basePlugin(),
  "@niwa-labs/decision": basePlugin(SCRIPT_TYPES, PLUGIN_FLOW),
  "@niwa-labs/requests": basePlugin(),
  "@niwa-labs/tasks": basePlugin({ "@niwa-labs/messages": "*" }),
  "@niwa-labs/timer": basePlugin(),
  "@niwa-labs/git": basePlugin(SCRIPT_TYPES),
  "@niwa-labs/proc": basePlugin({ "@niwa-labs/sandbox": "*" }, PLUGIN_FLOW),
  "@niwa-labs/history": basePlugin({ "@niwa-labs/harness": "*", "@niwa-labs/digest": "*" }, PLUGIN_FLOW),
  "@niwa-labs/sessions": basePlugin({
    "@niwa-labs/history": "*",
    "@niwa-labs/requests": "*",
    "@niwa-labs/harness": "*",
    "@niwa-labs/sandbox": "*",
    "@niwa-labs/signal": "*",
  }),
  "@niwa-labs/messages": basePlugin({ "@niwa-labs/sessions": "*" }),
  "@niwa-labs/agent": basePlugin({
    "@niwa-labs/sessions": "*",
    "@niwa-labs/history": "*",
    "@niwa-labs/messages": "*",
    "@niwa-labs/requests": "*",
    "@niwa-labs/tasks": "*",
    ...SCRIPT_TYPES,
  }),
  // The script libraries ship with the workflow module, and a script imports the records and flow entries of tasks and
  // history by name: a stored or boxed script finds them where it finds niwa's packages.
  "@niwa-labs/workflow": basePlugin({
    "@niwa-labs/flow": "*",
    "@niwa-labs/flow-code": "*",
    "@niwa-labs/flow-eval": "*",
    "@niwa-labs/decision": "*",
    "@niwa-labs/tasks": "*",
    "@niwa-labs/history": "*",
    "@niwa-labs/harness": "*",
    "@niwa-labs/sessions": "*",
    "@niwa-labs/git": "*",
    "@niwa-labs/kv": "*",
    "@niwa-labs/requests": "*",
    "@niwa-labs/messages": "*",
    "@niwa-labs/timer": "*",
    "@niwa-labs/script": "*",
    "@niwa-labs/sandbox": "*",
  }),

  // Zone III: surface engine, browser UI SDK, harness adapters, script libraries, and legacy cockpit SDK.
  "@niwa-labs/surface": {
    repo: "niwa",
    zone: "built",
    kind: "plugin",
    entries: [".", "./contract", "./encoders"],
    optionalEntries: [UI_ENTRY],
    deps: { ...ON_HOST, ...COCKPIT_LIBS },
  },
  "@niwa-labs/ui": {
    repo: "niwa",
    zone: "built",
    kind: "library",
    entries: ROOT,
    deps: { ...CONTRACTS, "@niwa-labs/client": "*", "@niwa-labs/ui-kit": "*", ...SURFACE_CONTRACT },
  },
  "@niwa-labs/adapters": {
    repo: "niwa",
    zone: "built",
    kind: "library",
    entries: ROOT,
    optionalEntries: ["./lite", "./claude", "./codex", "./shell", "./hooks"],
    deps: { ...CONTRACTS, "@niwa-labs/client": "*", "@niwa-labs/surface": "*" },
  },
  "@niwa-labs/flow-code": {
    repo: "niwa",
    zone: "built",
    kind: "script-library",
    entries: ROOT,
    deps: { "@niwa-labs/flow": "*", "@niwa-labs/git": "*", "@niwa-labs/proc": "*" },
  },
  "@niwa-labs/flow-eval": { repo: "niwa", zone: "built", kind: "script-library", entries: ROOT, deps: { "@niwa-labs/flow": "*" } },

  // Leaves: the cockpit app, surfaces, testing.
  "@niwa-labs/cockpit": leaf("app", {
    ...CONTRACTS,
    "@niwa-labs/ui": "*",
    "@niwa-labs/ui-kit": "*",
    "@niwa-labs/client": "*",
    ...SURFACE_CONTRACT,
  }),
  "@niwa-labs/cli": leaf("surface", {
    "@niwa-labs/client": "*",
    "@niwa-labs/surface": "*",
    "@niwa-labs/adapters": "*",
    ...CONTRACTS,
  }),
  "@niwa-labs/mcp": leaf("surface", {
    "@niwa-labs/client": "*",
    "@niwa-labs/surface": "*",
    "@niwa-labs/adapters": "*",
    ...CONTRACTS,
  }),
  "@niwa-labs/tui": leaf("surface", {
    "@niwa-labs/client": "*",
    "@niwa-labs/surface": "*",
    "@niwa-labs/adapters": "*",
    ...CONTRACTS,
  }),
  "@niwa-labs/web": leaf("surface", {
    "@niwa-labs/client": "*",
    "@niwa-labs/surface": "*",
    "@niwa-labs/ui": "*",
    ...CONTRACTS,
  }),
  "@niwa-labs/telegram": leaf("surface", {
    "@niwa-labs/agent": RECORDS,
    "@niwa-labs/client": "*",
    "@niwa-labs/plugin": "*",
    "@niwa-labs/messages": "*",
    "@niwa-labs/requests": "*",
    ...CONTRACTS,
  }),
  "@niwa-labs/testing": leaf("testing", {
    "@niwa-labs/host": "*",
    "@niwa-labs/harness": "*",
    "@niwa-labs/workflow": "*",
    "@niwa-labs/client": "*",
    "@niwa-labs/sandbox": "*",
    "@niwa-labs/kv": "*",
    "@niwa-labs/requests": "*",
    "@niwa-labs/tasks": "*",
    "@niwa-labs/timer": "*",
    "@niwa-labs/git": "*",
    "@niwa-labs/history": "*",
    "@niwa-labs/messages": "*",
    "@niwa-labs/sessions": "*",
    "@niwa-labs/plugin": "*",
    "@niwa-labs/surface": "*",
    ...CONTRACTS,
  }),
};

const OTHER_REPOS_GRAPH: Record<string, PackageSpec> = {
  "@niwa-labs/niwa-apps": extraPlugin({
    "@niwa-labs/kv": RECORDS,
    "@niwa-labs/sessions": RECORDS,
    "@niwa-labs/workflow": RECORDS,
  }),
  "@niwa-labs/niwa-cass": extraPlugin(),
  "@niwa-labs/niwa-continuity": extraPlugin({
    "@niwa-labs/niwa-commitments": RECORDS,
    "@niwa-labs/history": RECORDS,
    "@niwa-labs/niwa-memory": RECORDS,
    "@niwa-labs/sessions": RECORDS,
    "@niwa-labs/niwa-swarm": RECORDS,
    "@niwa-labs/timer": RECORDS,
  }),
  "@niwa-labs/niwa-forge": extraPlugin({}, PLUGIN_FLOW),
  "@niwa-labs/niwa-gate": extraPlugin({
    "@niwa-labs/decision": RECORDS,
    "@niwa-labs/git": RECORDS,
    "@niwa-labs/requests": RECORDS,
    "@niwa-labs/sessions": RECORDS,
  }),
  "@niwa-labs/niwa-initiative": extraPlugin({ "@niwa-labs/timer": RECORDS, "@niwa-labs/niwa-apps": RECORDS }),
  "@niwa-labs/niwa-watch": extraPlugin(),
  "@niwa-labs/niwa-triage": extraPlugin({
    "@niwa-labs/requests": RECORDS,
    "@niwa-labs/sessions": RECORDS,
    "@niwa-labs/niwa-watch": RECORDS,
    "@niwa-labs/workflow": RECORDS,
  }),
  "@niwa-labs/niwa-retry": extraPlugin({ "@niwa-labs/sessions": RECORDS, "@niwa-labs/timer": RECORDS }, [".", "./flow"]),
  "@niwa-labs/niwa-evidence": extraPlugin(),
  "@niwa-labs/niwa-plan": extraPlugin(),
  // Memory answers delegate's request for context, whose types live in delegate's records; delegate
  // never imports memory.
  "@niwa-labs/niwa-memory": extraPlugin({
    "@niwa-labs/requests": RECORDS,
    "@niwa-labs/agent": RECORDS,
    "@niwa-labs/niwa-delegate": RECORDS,
    ...SCRIPT_TYPES,
  }),
  "@niwa-labs/niwa-commitments": extraPlugin({
    "@niwa-labs/agent": RECORDS,
    "@niwa-labs/requests": RECORDS,
    "@niwa-labs/tasks": RECORDS,
    "@niwa-labs/timer": RECORDS,
    ...SCRIPT_TYPES,
  }),
  "@niwa-labs/niwa-dev": extraPlugin({
    "@niwa-labs/workflow": RECORDS,
    "@niwa-labs/sessions": RECORDS,
    "@niwa-labs/proc": RECORDS,
    ...SCRIPT_TYPES,
  }),
  "@niwa-labs/niwa-delegate": extraPlugin({
    "@niwa-labs/requests": RECORDS,
    "@niwa-labs/workflow": RECORDS,
    ...SCRIPT_TYPES,
  }),
  "@niwa-labs/niwa-swarm": extraPlugin(
    {
      "@niwa-labs/sessions": RECORDS,
      "@niwa-labs/workflow": RECORDS,
      "@niwa-labs/git": RECORDS,
      "@niwa-labs/requests": RECORDS,
      "@niwa-labs/script": "*",
      "@niwa-labs/flow": "*",
    },
    PLUGIN_FLOW,
  ),

  // Compositions assemble their modules, so they import factories directly.
  // Rin also reads the records of the base plugins her attention follows, arms her timer, and offers
  // her own page to the cockpit.
  "@niwa-labs/niwa-rin": {
    ...leaf(
      "composition",
      {
        "@niwa-labs/agent": "*",
        "@niwa-labs/niwa-memory": "*",
        "@niwa-labs/niwa-initiative": "*",
        "@niwa-labs/niwa-commitments": "*",
        "@niwa-labs/niwa-delegate": "*",
        "@niwa-labs/history": "*",
        "@niwa-labs/messages": RECORDS,
        "@niwa-labs/requests": "*",
        "@niwa-labs/workflow": RECORDS,
        "@niwa-labs/timer": "*",
        "@niwa-labs/surface": "*",
        ...SCRIPT_TYPES,
        ...ON_HOST,
        ...COCKPIT_LIBS,
      },
      "rin",
    ),
    optionalEntries: [COCKPIT_ENTRY, UI_ENTRY, SURFACE_ENTRY],
  },
  // pstack's playbooks use the workflow session SDK and flow libraries. Its fixtures use session record contracts.
  // The composition installs forge, watch, evidence and plan.
  "@niwa-labs/niwa-pstack": {
    ...leaf(
      "composition",
      {
        "@niwa-labs/harness": ["./options"],
        "@niwa-labs/sessions": RECORDS,
        "@niwa-labs/workflow": RECORDS,
        "@niwa-labs/flow": "*",
        "@niwa-labs/flow-eval": "*",
        "@niwa-labs/niwa-forge": "*",
        "@niwa-labs/niwa-watch": "*",
        "@niwa-labs/niwa-evidence": "*",
        "@niwa-labs/niwa-plan": "*",
        "@niwa-labs/flow-code": "*",
        "@niwa-labs/upstream-map": "*",
        "@niwa-labs/surface": "*",
        ...SCRIPT_TYPES,
        ...ON_HOST,
        ...COCKPIT_LIBS,
      },
      "pstack",
    ),
    optionalEntries: [COCKPIT_ENTRY, UI_ENTRY, SURFACE_ENTRY],
  },
  "@niwa-labs/niwa-mcode-stack": {
    ...leaf(
      "composition",
      {
        "@niwa-labs/harness": ["./options"],
        "@niwa-labs/upstream-map": "*",
        "@niwa-labs/surface": "*",
        ...SCRIPT_TYPES,
        ...ON_HOST,
        ...COCKPIT_LIBS,
      },
      "mcode-stack",
    ),
    optionalEntries: [COCKPIT_ENTRY, UI_ENTRY, SURFACE_ENTRY],
  },
};

const UMBRELLA_SUBPATH_TO_PKG: Readonly<Record<string, string>> = Object.fromEntries(
  Object.keys(NIWA_CORE_GRAPH).map((pkgName) => [pkgName.slice("@niwa-labs/".length), pkgName]),
);

const UMBRELLA_OPTIONAL_ENTRIES: readonly string[] = [
  "./tsconfig",
  ...Object.entries(NIWA_CORE_GRAPH).flatMap(([pkgName, spec]) => {
    const base = pkgName.slice("@niwa-labs/".length);
    const all = [...spec.entries, ...(spec.optionalEntries ?? [])];
    return all.map((entry) => (entry === "." ? `./${base}` : `./${base}/${entry.slice(2)}`));
  }),
];

const UMBRELLA_DEPS: Record<string, EntryAllowance> = Object.fromEntries(
  Object.keys(NIWA_CORE_GRAPH).map((name) => [name, "*"]),
);

export const GRAPH: Readonly<Record<string, PackageSpec>> = {
  ...NIWA_CORE_GRAPH,
  ...OTHER_REPOS_GRAPH,
  "@niwa-labs/niwa": {
    ...leaf("umbrella", UMBRELLA_DEPS),
    optionalEntries: UMBRELLA_OPTIONAL_ENTRIES,
  },
};

export const TESTING_PACKAGE = "@niwa-labs/testing";
export const NIWA_UMBRELLA = "@niwa-labs/niwa";

export type SourceFile = { path: string; source: string };

export type PackageInput = {
  /** Directory of the package, relative to the repository root. */
  dir: string;
  manifest: {
    name?: string;
    exports?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  /** Every file of the package, paths relative to the repository root. */
  files: SourceFile[];
};

export type Violation = { file: string; rule: string; message: string };

type Rule =
  | "unknown-package"
  | "exports"
  | "manifest-dependency"
  | "internal-file"
  | "undeclared"
  | "zone"
  | "graph"
  | "plugin-entry"
  | "cockpit-entry";

/** Splits `@niwa-labs/x/sub` into a package name and an export key. */
export function parseSpecifier(specifier: string): { name: string; entry: string } | null {
  const parts = specifier.split("/");
  if (parts[0] === "@niwa-labs" && parts.length >= 2) {
    const rest = parts.slice(2).join("/");
    return { name: `@niwa-labs/${parts[1]}`, entry: rest === "" ? "." : `./${rest}` };
  }
  return null;
}

/**
 * Resolves an import specifier against the package graph.
 * Public `@niwa-labs/niwa/<module>[/<subpath>]` imports map onto the underlying Niwa module in the
 * graph while still being satisfied by a `"@niwa-labs/niwa"` manifest dependency.
 */
function resolveImport(specifier: string): { declaredName: string; name: string; entry: string } | null {
  const parsed = parseSpecifier(specifier);
  if (parsed === null) return null;
  if (parsed.name === NIWA_UMBRELLA && parsed.entry !== ".") {
    const subParts = parsed.entry.slice(2).split("/");
    const head = subParts[0];
    const mapped = head === undefined ? undefined : UMBRELLA_SUBPATH_TO_PKG[head];
    if (mapped !== undefined) {
      const tail = subParts.slice(1).join("/");
      return { declaredName: NIWA_UMBRELLA, name: mapped, entry: tail === "" ? "." : `./${tail}` };
    }
  }
  return { declaredName: parsed.name, name: parsed.name, entry: parsed.entry };
}

export function importsOf(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map((f) => f.fileName);
}

function isTestFile(path: string): boolean {
  return /\.test\.tsx?$/.test(path) || path.split("/").includes("test");
}

function isFlowFile(pkgDir: string, path: string): boolean {
  const inside = relative(pkgDir, path).split(sep).join("/");
  return inside === "src/flow.ts" || inside.startsWith("src/flow/");
}

/** The files of a plugin's browser UI module (`src/ui/` or legacy `src/cockpit/`). */
function isCockpitFile(pkgDir: string, path: string): boolean {
  const inside = relative(pkgDir, path).split(sep).join("/");
  return (
    /^src\/(?:cockpit|ui)(\.tsx?)?$/.test(inside) ||
    inside.startsWith("src/cockpit/") ||
    inside.startsWith("src/ui/")
  );
}

/** Standalone example bundles (such as reference Niwa Apps) live outside a package's host source tree. */
function isExampleFile(pkgDir: string, path: string): boolean {
  const inside = relative(pkgDir, path).split(sep).join("/");
  return inside.startsWith("examples/");
}

/** What only a browser UI module may import: the UI SDK, ui-kit, and React. */
function isCockpitLibrary(specifier: string): boolean {
  return (
    specifier === "@niwa-labs/ui" ||
    specifier.startsWith("@niwa-labs/ui/") ||
    specifier === "@niwa-labs/ui-kit" ||
    specifier.startsWith("@niwa-labs/ui-kit/") ||
    specifier === "@niwa-labs/niwa/ui" ||
    specifier.startsWith("@niwa-labs/niwa/ui/") ||
    specifier === "@niwa-labs/niwa/ui-kit" ||
    specifier.startsWith("@niwa-labs/niwa/ui-kit/") ||
    /^react(-dom)?(\/|$)/.test(specifier) ||
    specifier.startsWith("@tanstack/react-")
  );
}

function declaredDeps(manifest: PackageInput["manifest"]): Record<string, string> {
  return { ...manifest.peerDependencies, ...manifest.devDependencies, ...manifest.dependencies };
}

function entryAllowed(allowance: EntryAllowance | undefined, entry: string): boolean {
  if (allowance === undefined) return false;
  return allowance === "*" || allowance.includes(entry);
}

/** Zone I may reach the foundation only through the contracts entry of core. */
function zoneException(from: PackageSpec, to: string, entry: string): boolean {
  return from.zone === "independent" && to === "@niwa-labs/core" && entry === ".";
}

function isValidExternalRange(range: string): boolean {
  return range === "*" || /^(?:\^|>=)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\s+<\d+\.\d+\.\d+)?$/.test(range);
}

export function checkPackages(
  packages: PackageInput[],
  graph: Readonly<Record<string, PackageSpec>> = GRAPH,
): Violation[] {
  const violations: Violation[] = [];
  const report = (file: string, rule: Rule, message: string) => violations.push({ file, rule, message });
  const local = new Set(packages.map((p) => p.manifest.name));

  for (const pkg of packages) {
    const manifestPath = join(pkg.dir, "package.json");
    const name = pkg.manifest.name;
    const spec = name === undefined ? undefined : graph[name];
    if (name === undefined || spec === undefined) {
      report(manifestPath, "unknown-package", `${name ?? pkg.dir} is not in the package graph`);
      continue;
    }

    const exported = Object.keys(pkg.manifest.exports ?? {}).sort();
    const expected = [...spec.entries].sort();
    const optional = spec.optionalEntries ?? [];
    const required = exported.filter((key) => !optional.includes(key));
    if (required.join() !== expected.join()) {
      const maybe = optional.length === 0 ? "" : ` and may export ${optional.join(", ")}`;
      report(manifestPath, "exports", `${name} must export exactly ${expected.join(", ")}${maybe}`);
    }
    const filePaths = new Set(pkg.files.map((f) => f.path));
    for (const [key, target] of Object.entries(pkg.manifest.exports ?? {})) {
      if (!filePaths.has(join(pkg.dir, target))) {
        report(manifestPath, "exports", `${name} export ${key} points to missing ${target}`);
      }
    }

    const usesNiwaCore =
      spec.repo !== "niwa" &&
      Object.keys(spec.deps).some((dep) => graph[dep]?.repo === "niwa");

    const declared = declaredDeps(pkg.manifest);
    for (const [dep, range] of Object.entries(declared)) {
      if (parseSpecifier(dep) === null) continue;
      const isTesting = dep === TESTING_PACKAGE && pkg.manifest.devDependencies?.[dep] !== undefined;
      const isUmbrellaDep = dep === NIWA_UMBRELLA && usesNiwaCore;
      if (spec.deps[dep] === undefined && !isTesting && !isUmbrellaDep) {
        report(manifestPath, "manifest-dependency", `${name} declares ${dep}, which the graph does not allow`);
      }
      if (local.has(dep)) {
        if (range !== "workspace:*") {
          report(manifestPath, "manifest-dependency", `${name} must declare ${dep} as "workspace:*"`);
        }
      } else if (!isValidExternalRange(range)) {
        report(manifestPath, "manifest-dependency", `${name} must declare ${dep} as "*" or a valid semver range`);
      }
    }

    for (const file of pkg.files) {
      if (!/\.(ts|tsx|mts|cts)$/.test(file.path)) continue;
      if (isExampleFile(pkg.dir, file.path)) continue;
      const cockpitFile = isCockpitFile(pkg.dir, file.path);
      for (const specifier of importsOf(file.source)) {
        if (specifier.startsWith(".")) {
          const target = resolve("/", dirname(file.path), specifier);
          const root = resolve("/", pkg.dir);
          if (target !== root && !target.startsWith(root + sep)) {
            report(file.path, "internal-file", `${specifier} reaches outside ${name}; import a package entry instead`);
          } else if (spec.kind === "plugin" && !cockpitFile && !isTestFile(file.path) && isCockpitFile(root, target)) {
            report(file.path, "cockpit-entry", `${specifier} reaches the cockpit module, which only the cockpit loads`);
          }
          continue;
        }
        if (spec.kind === "plugin" && !cockpitFile && !isTestFile(file.path) && isCockpitLibrary(specifier)) {
          report(file.path, "cockpit-entry", `${specifier} may be imported only by the cockpit module of ${name}`);
        }
        const resolved = resolveImport(specifier);
        if (resolved === null || resolved.name === name) continue;
        const target = graph[resolved.name];
        if (target === undefined) {
          report(file.path, "unknown-package", `${resolved.name} is not in the package graph`);
          continue;
        }
        const allEntries = [...target.entries, ...(target.optionalEntries ?? [])];
        if (!allEntries.includes(resolved.entry)) {
          report(file.path, "internal-file", `${specifier} is not an exported entry of ${resolved.name}`);
          continue;
        }
        const isDeclared =
          declared[resolved.declaredName] !== undefined ||
          declared[resolved.name] !== undefined;
        if (!isDeclared) {
          report(file.path, "undeclared", `${name} imports ${resolved.declaredName} without declaring it in package.json`);
        }
        if (resolved.name === TESTING_PACKAGE && isTestFile(file.path)) continue;
        if (resolved.name === TESTING_PACKAGE && spec.kind === "umbrella") {
          const inside = relative(pkg.dir, file.path).split(sep).join("/");
          if (inside === "src/exports/testing/index.ts") continue;
        }

        if (target.zone === "leaf" && spec.kind !== "umbrella") {
          report(file.path, "zone", `${resolved.name} is a leaf; only the umbrella may import it`);
        } else if (ZONE_RANK[target.zone] > ZONE_RANK[spec.zone] && !zoneException(spec, resolved.name, resolved.entry)) {
          report(file.path, "zone", `${name} (${spec.zone}) must not import ${resolved.name} (${target.zone})`);
        }

        if (!entryAllowed(spec.deps[resolved.name], resolved.entry)) {
          report(file.path, "graph", `${name} may not import ${specifier} per the package graph`);
        }

        if (target.kind === "plugin" && (spec.kind === "plugin" || spec.kind === "script-library")) {
          const scripted = spec.kind === "script-library" || isFlowFile(pkg.dir, file.path);
          const reads = resolved.entry === "." && (ROOT_READERS[resolved.name] ?? []).includes(name);
          const surfaceContract = resolved.name === "@niwa-labs/surface" && resolved.entry === SURFACE_CONTRACT_ENTRY;
          const ok =
            resolved.entry === "./records" ||
            surfaceContract ||
            reads ||
            (scripted && resolved.entry === "./flow");
          if (!ok) {
            const allowed = scripted ? "/records or /flow" : "/records";
            report(file.path, "plugin-entry", `${name} must import plugin ${resolved.name} only through ${allowed}`);
          }
        }
      }
    }
  }
  return violations;
}

/** Checks that the graph data itself obeys the zone and plugin rules. */
export function checkGraph(graph: Readonly<Record<string, PackageSpec>> = GRAPH): string[] {
  const problems: string[] = [];
  for (const [name, spec] of Object.entries(graph)) {
    for (const entry of spec.entries) {
      if (entry !== "." && !entry.startsWith("./")) problems.push(`${name}: bad entry ${entry}`);
    }
    for (const [dep, allowance] of Object.entries(spec.deps)) {
      const target = graph[dep];
      if (target === undefined) {
        problems.push(`${name} -> ${dep}: unknown package`);
        continue;
      }
      const targetEntries = [...target.entries, ...(target.optionalEntries ?? [])];
      if (allowance !== "*") {
        for (const entry of allowance) {
          if (!targetEntries.includes(entry)) problems.push(`${name} -> ${dep}: ${entry} is not exported`);
        }
      }
      const entries = allowance === "*" ? target.entries : allowance;
      if (target.zone === "leaf" && spec.kind !== "umbrella") {
        problems.push(`${name} -> ${dep}: leaf dependency`);
      } else if (
        ZONE_RANK[target.zone] > ZONE_RANK[spec.zone] &&
        !entries.every((entry) => zoneException(spec, dep, entry))
      ) {
        problems.push(`${name} -> ${dep}: upward dependency`);
      }
    }
  }
  return problems;
}

async function readRepository(root: string): Promise<PackageInput[]> {
  const packages: PackageInput[] = [];
  const dirs = readdirSync(join(root, "packages"), { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const entry of dirs) {
    const dir = join("packages", entry.name);
    const manifestFile = Bun.file(join(root, dir, "package.json"));
    const manifest = (await manifestFile.exists()) ? ((await manifestFile.json()) as PackageInput["manifest"]) : {};
    const files: SourceFile[] = [];
    for await (const path of new Bun.Glob(`${dir}/**/*`).scan({ cwd: root })) {
      if (path.split("/").includes("node_modules")) continue;
      const source = /\.(ts|tsx|mts|cts)$/.test(path) ? await Bun.file(join(root, path)).text() : "";
      files.push({ path, source });
    }
    packages.push({ dir, manifest, files });
  }
  return packages;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const problems = checkGraph();
  for (const problem of problems) console.error(`graph: ${problem}`);
  const violations = checkPackages(await readRepository(root));
  for (const v of violations) console.error(`${v.file}: [${v.rule}] ${v.message}`);
  if (problems.length > 0 || violations.length > 0) process.exit(1);
  console.log("boundaries ok");
}
