/**
 * Pack all publishable workspace packages in topological order + SHA-256 checksums + manifest.json.
 *
 * Usage:
 *   bun scripts/package-release.ts [tag] [outDir]
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = join(REPO_ROOT, "packages");

interface PkgManifest {
  name: string;
  version: string;
  private?: boolean;
  files?: string[];
  exports?: Record<string, string>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, unknown>;
  devDependencies?: Record<string, string>;
  [key: string]: unknown;
}

function runSync(cmd: string[], cwd: string): string {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (!proc.success) {
    throw new Error(`${cmd.join(" ")} failed (exit ${String(proc.exitCode)}):\n${proc.stderr.toString()}\n${proc.stdout.toString()}`);
  }
  return proc.stdout.toString();
}

function copyTree(srcDir: string, dstDir: string): void {
  if (!existsSync(srcDir)) return;
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".DS_Store" || entry.name === "test" || /\.test\.tsx?$/.test(entry.name)) {
      continue;
    }
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    const stat = lstatSync(src);
    if (stat.isSymbolicLink()) throw new Error(`Unexpected symlink in packaged sources: ${src}`);
    if (stat.isDirectory()) {
      mkdirSync(dst, { recursive: true });
      copyTree(src, dst);
    } else if (stat.isFile()) {
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      chmodSync(dst, stat.mode & 0o777);
    }
  }
}

interface PackageEntry {
  readonly dir: string;
  readonly manifest: PkgManifest;
}

function topoSort(entries: readonly PackageEntry[]): PackageEntry[] {
  const byName = new Map(entries.map((e) => [e.manifest.name, e]));
  const visited = new Set<string>();
  const active = new Set<string>();
  const ordered: PackageEntry[] = [];

  const visit = (name: string): void => {
    if (visited.has(name)) return;
    if (active.has(name)) throw new Error(`Cyclic workspace dependency involving ${name}`);
    active.add(name);
    const entry = byName.get(name)!;
    const deps = { ...entry.manifest.dependencies, ...entry.manifest.peerDependencies };
    for (const dep of Object.keys(deps).sort()) {
      if (byName.has(dep)) visit(dep);
    }
    active.delete(name);
    visited.add(name);
    ordered.push(entry);
  };

  for (const entry of [...entries].sort((a, b) => a.manifest.name.localeCompare(b.manifest.name))) {
    visit(entry.manifest.name);
  }
  return ordered;
}

export function packageRepoRelease(tagArg?: string, outDirArg?: string): void {
  const outDir = resolve(outDirArg ?? join(REPO_ROOT, ".dist", "release"));
  mkdirSync(outDir, { recursive: true });

  const entries: PackageEntry[] = [];
  for (const d of readdirSync(PACKAGES_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!d.isDirectory()) continue;
    const manifestPath = join(PACKAGES_DIR, d.name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PkgManifest;
    if (manifest.private === true) continue;
    entries.push({ dir: d.name, manifest });
  }
  if (entries.length === 0) throw new Error("No publishable packages found under packages/");

  const version = entries[0]!.manifest.version;
  for (const entry of entries) {
    if (entry.manifest.version !== version) {
      throw new Error(`Package ${entry.manifest.name} version ${entry.manifest.version} differs from ${version}`);
    }
  }
  if (tagArg !== undefined && tagArg !== "") {
    const expected = tagArg.startsWith("v") ? tagArg.slice(1) : tagArg;
    if (expected !== version) {
      throw new Error(`Release tag "${tagArg}" does not match package version "${version}"`);
    }
  }

  const ordered = topoSort(entries);
  const keepStageRoot = process.env["NIWA_PACKAGE_STAGE_OUT"];
  if (keepStageRoot) {
    rmSync(keepStageRoot, { recursive: true, force: true });
    mkdirSync(keepStageRoot, { recursive: true });
  }

  const packed: Array<{ name: string; version: string; archive: string; sha256: string }> = [];

  for (const entry of ordered) {
    const srcRoot = join(PACKAGES_DIR, entry.dir);
    const stageDir = mkdtempSync(join(tmpdir(), `niwa-pkg-${entry.dir}-`));
    try {
      copyTree(join(srcRoot, "src"), join(stageDir, "src"));
      if (existsSync(join(srcRoot, "skills"))) copyTree(join(srcRoot, "skills"), join(stageDir, "skills"));
      const licenseSrc = existsSync(join(srcRoot, "LICENSE")) ? join(srcRoot, "LICENSE") : join(REPO_ROOT, "LICENSE");
      copyFileSync(licenseSrc, join(stageDir, "LICENSE"));
      const readmeSrc = existsSync(join(srcRoot, "README.md")) ? join(srcRoot, "README.md") : join(REPO_ROOT, "README.md");
      copyFileSync(readmeSrc, join(stageDir, "README.md"));

      const publishManifest: PkgManifest = structuredClone(entry.manifest);
      delete publishManifest.devDependencies;
      delete publishManifest["scripts"];

      const rewriteDeps = (bag?: Record<string, string>): void => {
        if (!bag) return;
        for (const [k, v] of Object.entries(bag)) {
          if (v === "workspace:*") bag[k] = `^${version}`;
          else if (v === "*") throw new Error(`Unpinned "*" dependency ${k} in ${entry.manifest.name}`);
        }
      };
      rewriteDeps(publishManifest.dependencies);
      rewriteDeps(publishManifest.peerDependencies);

      writeFileSync(join(stageDir, "package.json"), JSON.stringify(publishManifest, null, 2) + "\n");

      const packOut = runSync(["npm", "pack", "--pack-destination", outDir], stageDir).trim();
      const packedFilename = packOut.split("\n").pop()?.trim();
      if (!packedFilename || !packedFilename.endsWith(".tgz")) {
        throw new Error(`Unexpected npm pack output for ${entry.manifest.name}: ${packOut}`);
      }
      const shortName = entry.manifest.name.replace(/^@niwa-labs\//, "");
      const archive = `${shortName}-${version}.tgz`;
      const packedPath = join(outDir, packedFilename);
      const archivePath = join(outDir, archive);
      if (packedPath !== archivePath) {
        copyFileSync(packedPath, archivePath);
        rmSync(packedPath, { force: true });
      }
      const sha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
      writeFileSync(`${archivePath}.sha256`, `${sha256}  ${archive}\n`);
      packed.push({ name: entry.manifest.name, version, archive, sha256 });

      if (keepStageRoot) {
        cpSync(stageDir, join(keepStageRoot, entry.dir), { recursive: true });
      }
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  writeFileSync(join(outDir, "manifest.json"), JSON.stringify({ version, packages: packed }, null, 2) + "\n");
  console.log(`Packed ${String(packed.length)} package(s) at v${version} into ${outDir}`);
}

if (import.meta.main) {
  const [tagArg, outDirArg] = process.argv.slice(2);
  packageRepoRelease(tagArg, outDirArg);
}
