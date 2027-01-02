// Compiles @archway-ai/mcp runtime modules into standalone ESM JavaScript + .d.ts declarations in packages/mcp/dist/
// and verifies that no emitted runtime file imports outside packages/mcp or its declared dependencies.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(scriptDir, "..");
const distDir = join(pkgDir, "dist");
const pkgJsonPath = join(pkgDir, "package.json");
const buildTsconfig = join(pkgDir, "tsconfig.build.json");

const EXPECTED_MODULES = [
  "cli",
  "config",
  "engine",
  "http",
  "request",
  "resources",
  "server",
  "tools",
  "validate",
] as const;

const IMPORT_SPECIFIER = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

function packageNameOf(specifier: string): string {
  if (specifier.startsWith("@")) {
    const [scope, name] = specifier.split("/");
    return `${scope}/${name}`;
  }
  return specifier.split("/")[0]!;
}

function findTscBin(): string {
  const local = join(pkgDir, "node_modules", ".bin", "tsc");
  if (existsSync(local)) return local;
  const workspace = resolve(pkgDir, "../../node_modules/.bin/tsc");
  if (existsSync(workspace)) return workspace;
  return "tsc";
}

export function buildMcp(): void {
  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { dependencies?: Record<string, string> };
  const allowedDeps = new Set(Object.keys(pkg.dependencies ?? {}));

  rmSync(distDir, { recursive: true, force: true });

  const tsc = spawnSync(findTscBin(), ["-p", buildTsconfig], { cwd: pkgDir, encoding: "utf8" });
  if (tsc.status !== 0) {
    throw new Error(`tsc -p tsconfig.build.json failed:\n${tsc.stdout}${tsc.stderr}`);
  }

  for (const mod of EXPECTED_MODULES) {
    assert.ok(existsSync(join(distDir, `${mod}.js`)), `missing dist/${mod}.js`);
    assert.ok(existsSync(join(distDir, `${mod}.d.ts`)), `missing dist/${mod}.d.ts`);
  }

  const cliPath = join(distDir, "cli.js");
  const cliSource = readFileSync(cliPath, "utf8");
  if (!cliSource.startsWith("#!/usr/bin/env node\n")) {
    const withoutShebang = cliSource.replace(/^#!.*\r?\n/, "");
    writeFileSync(cliPath, `#!/usr/bin/env node\n${withoutShebang}`);
  }
  chmodSync(cliPath, 0o755);

  const jsFiles = readdirSync(distDir).filter((f) => f.endsWith(".js")).sort();
  assert.equal(jsFiles.length, EXPECTED_MODULES.length, `unexpected emitted JS files: ${jsFiles.join(", ")}`);

  for (const file of jsFiles) {
    const text = readFileSync(join(distDir, file), "utf8");
    for (const match of text.matchAll(IMPORT_SPECIFIER)) {
      const specifier = match[1] ?? match[2] ?? "";
      if (!specifier || specifier.startsWith("node:")) continue;
      if (specifier.startsWith(".")) {
        assert.ok(
          specifier.startsWith("./") && !specifier.includes(".."),
          `dist/${file} has relative import escaping packages/mcp/dist: ${specifier}`,
        );
        const target = join(distDir, specifier);
        assert.ok(existsSync(target), `dist/${file} imports missing local target ${specifier}`);
        continue;
      }
      const dep = packageNameOf(specifier);
      assert.ok(
        allowedDeps.has(dep),
        `dist/${file} imports undeclared external package ${JSON.stringify(specifier)}`,
      );
    }
  }
}

if (import.meta.main) {
  buildMcp();
}
