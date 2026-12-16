/**
 * Clean-room installation verifier for packed tarballs in `releaseDir`.
 *
 * Usage:
 *   bun scripts/verify-release.ts <releaseDir> [--extra <tarball-or-dir>...]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface Manifest {
  readonly version: string;
  readonly packages: ReadonlyArray<{
    readonly name: string;
    readonly version: string;
    readonly archive: string;
    readonly sha256: string;
  }>;
}

function runSync(cmd: string[], cwd: string): string {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", timeout: 180_000 });
  if (!proc.success) {
    throw new Error(`${cmd.join(" ")} failed (exit ${String(proc.exitCode)}):\n${proc.stderr.toString()}\n${proc.stdout.toString()}`);
  }
  return proc.stdout.toString();
}

function collectExtraTarballs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "--extra") continue;
    const target = resolve(args[++i] ?? "");
    if (target.endsWith(".tgz")) {
      out.push(target);
    } else if (existsSync(join(target, "manifest.json"))) {
      const m = JSON.parse(readFileSync(join(target, "manifest.json"), "utf8")) as Manifest;
      for (const pkg of m.packages) out.push(join(target, pkg.archive));
    } else if (existsSync(target)) {
      for (const f of readdirSync(target).sort()) {
        if (f.endsWith(".tgz")) out.push(join(target, f));
      }
    }
  }
  return out;
}

export function verifyRepoRelease(releaseDirArg: string, extraArgs: readonly string[] = []): void {
  const releaseDir = resolve(releaseDirArg);
  const manifest = JSON.parse(readFileSync(join(releaseDir, "manifest.json"), "utf8")) as Manifest;

  for (const pkg of manifest.packages) {
    const archivePath = join(releaseDir, pkg.archive);
    const actualSha = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    const expectedShaFile = readFileSync(`${archivePath}.sha256`, "utf8");
    if (actualSha !== pkg.sha256 || expectedShaFile !== `${actualSha}  ${pkg.archive}\n`) {
      throw new Error(`Checksum mismatch for ${pkg.archive}`);
    }
  }

  const extras = collectExtraTarballs(extraArgs);
  const sandboxDir = mkdtempSync(join(tmpdir(), "niwa-pkg-verify-"));
  try {
    const overrides: Record<string, string> = {};
    for (const pkg of manifest.packages) {
      overrides[pkg.name] = `file:${join(releaseDir, pkg.archive)}`;
    }
    for (const extra of extras) {
      const metaRaw = runSync(["tar", "-xOf", extra, "package/package.json"], sandboxDir);
      const meta = JSON.parse(metaRaw) as { name: string };
      overrides[meta.name] = `file:${extra}`;
    }

    const deps: Record<string, string> = {
      "@niwa-labs/niwa": overrides["@niwa-labs/niwa"] ?? "^0.10.0",
      "drizzle-orm": "^0.45.4",
    };
    for (const pkg of manifest.packages) {
      deps[pkg.name] = `file:${join(releaseDir, pkg.archive)}`;
    }

    writeFileSync(
      join(sandboxDir, "package.json"),
      JSON.stringify(
        { name: "niwa-pkg-release-verify", private: true, type: "module", dependencies: deps, overrides },
        null,
        2,
      ) + "\n",
    );

    runSync(["bun", "install"], sandboxDir);

    const importLines: string[] = [];
    const typeLines: string[] = [];
    let idx = 0;
    for (const pkg of manifest.packages) {
      const installedManifestPath = join(sandboxDir, "node_modules", ...pkg.name.split("/"), "package.json");
      const installed = JSON.parse(readFileSync(installedManifestPath, "utf8")) as { exports?: Record<string, string> };
      for (const expKey of Object.keys(installed.exports ?? {}).sort()) {
        if (expKey === "./ui" || expKey === "./cockpit") continue;
        const spec = expKey === "." ? pkg.name : `${pkg.name}/${expKey.slice(2)}`;
        idx += 1;
        importLines.push(`import * as m${idx} from ${JSON.stringify(spec)};`);
        importLines.push(`if (Object.keys(m${idx}).length === 0) throw new Error("Empty module: " + ${JSON.stringify(spec)});`);
        typeLines.push(`import type * as t${idx} from ${JSON.stringify(spec)}; export type T${idx} = typeof t${idx};`);
      }
    }
    importLines.push(`console.log("imported", ${String(idx)}, "entries ok");`);

    writeFileSync(join(sandboxDir, "smoke.ts"), importLines.join("\n") + "\n");
    const smokeOut = runSync([process.execPath, join(sandboxDir, "smoke.ts")], sandboxDir);
    if (!smokeOut.includes("entries ok")) throw new Error(`Unexpected smoke output: ${smokeOut}`);

    writeFileSync(join(sandboxDir, "types.ts"), typeLines.join("\n") + "\n");
    writeFileSync(
      join(sandboxDir, "tsconfig.json"),
      JSON.stringify({ extends: "@niwa-labs/niwa/tsconfig", include: ["types.ts"] }, null, 2) + "\n",
    );
    const tscBin = join(sandboxDir, "node_modules", ".bin", "tsc");
    runSync([tscBin, "--noEmit", "-p", "tsconfig.json"], sandboxDir);

    console.log(`Verified ${String(manifest.packages.length)} package(s) cleanly (${String(idx)} entries imported + tsc ok)`);
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [releaseDirArg, ...rest] = process.argv.slice(2);
  if (!releaseDirArg) {
    console.error("Usage: bun scripts/verify-release.ts <releaseDir> [--extra <tarball-or-dir>...]");
    process.exit(2);
  }
  verifyRepoRelease(releaseDirArg, rest);
}
