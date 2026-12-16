/**
 * Toggle local sibling-repo `link:` overrides in root `package.json` for monorepo development.
 *
 * Usage:
 *   bun scripts/dev-link.ts link    # link sibling repos under ../
 *   bun scripts/dev-link.ts unlink  # remove link: overrides (required for main / CI)
 *   bun scripts/dev-link.ts check   # fail if package.json contains any link: overrides
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(ROOT, "package.json");
const SIBLING_REPOS = [
  {
    "name": "niwa",
    "rel": "../niwa"
  }
] as const;

function collectLocalOverrides(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const repo of SIBLING_REPOS) {
    const pkgsDir = resolve(ROOT, repo.rel, "packages");
    if (!existsSync(pkgsDir)) continue;
    for (const entry of readdirSync(pkgsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const manifestPath = join(pkgsDir, entry.name, "package.json");
      if (!existsSync(manifestPath)) continue;
      const m = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: string };
      if (!m.name) continue;
      out[m.name] = `link:${repo.rel}/packages/${entry.name}`;
    }
  }
  const drizzlePath = resolve(ROOT, "../niwa/packages/plugin/node_modules/drizzle-orm");
  if (existsSync(drizzlePath)) {
    out["drizzle-orm"] = "link:../niwa/packages/plugin/node_modules/drizzle-orm";
  }
  return out;
}

const cmd = process.argv[2];
const pkg = JSON.parse(readFileSync(MANIFEST, "utf8")) as Record<string, unknown>;
const current = (pkg["overrides"] ?? {}) as Record<string, string>;

if (cmd === "link") {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(current)) {
    if (typeof v === "string" && v.startsWith("link:")) continue;
    cleaned[k] = v;
  }
  const linked = collectLocalOverrides();
  pkg["overrides"] = { ...cleaned, ...linked };
  writeFileSync(MANIFEST, JSON.stringify(pkg, null, 2) + "\n");
  console.log(`Applied ${String(Object.keys(linked).length)} local sibling link overrides to package.json`);
} else if (cmd === "unlink") {
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(current)) {
    if (typeof v === "string" && v.startsWith("link:")) continue;
    next[k] = v;
  }
  if (Object.keys(next).length === 0) delete pkg["overrides"];
  else pkg["overrides"] = next;
  writeFileSync(MANIFEST, JSON.stringify(pkg, null, 2) + "\n");
  console.log("Removed local link overrides from package.json");
} else if (cmd === "check") {
  const bad = Object.entries(current).filter(([, v]) => typeof v === "string" && v.startsWith("link:"));
  if (bad.length > 0) {
    console.error("package.json contains local link: overrides:", bad.map(([k, v]) => `${k}=${v}`).join(", "));
    process.exit(1);
  }
  console.log("No link: overrides in package.json");
} else {
  console.error("Usage: bun scripts/dev-link.ts <link|unlink|check>");
  process.exit(2);
}
