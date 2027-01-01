import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const entry = fileURLToPath(new URL("./cli.ts", import.meta.url));
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const STATIC_IMPORT = /^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"([^"]+)"/gm;

/** The files `node cli.ts` loads before any command runs, and the packages they name. */
function staticClosure(start: string) {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    for (const [, specifier] of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
      if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
      else if (!specifier.startsWith("node:")) packages.add(specifier);
    }
  };
  visit(start);
  return { files: [...files], packages: [...packages] };
}

/** The CLI's own files, with no node_modules anywhere above them. `adapt` also gets the modules it loads on use. */
function isolatedCopy(t: TestContext, ...lazy: string[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "archway-standalone-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [entry, ...lazy.map((m) => fileURLToPath(new URL(m, import.meta.url)))].flatMap((start) => staticClosure(start).files);
  for (const file of [...new Set(files), fileURLToPath(new URL("../package.json", import.meta.url))]) {
    const to = join(dir, relative(repo, file));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(file, to);
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "standalone-probe", private: true, type: "module" }));
  return { dir, cli: join(dir, relative(repo, entry)) };
}

test("the CLI's start-up imports name no npm package", () => {
  assert.deepEqual(staticClosure(entry).packages, []);
});

test("help, version and mcp config run in a fresh directory where graphql cannot be resolved", (t) => {
  const { dir, cli } = isolatedCopy(t);
  assert.throws(() => createRequire(join(dir, "probe.js")).resolve("graphql"), { code: "MODULE_NOT_FOUND" });
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  for (const args of [["--help"], ["shopify", "--help"], ["doctor", "--help"], ["app", "inspect", "--help"], ["shopify", "migrate-theme", "--help"], ["shopify", "adapt", "--help"], ["mcp", "config", "--help"]]) {
    const out = run(...args);
    assert.equal(out.status, 0, `${args.join(" ")}: ${out.stderr}`);
    assert.match(out.stdout, /Usage: archway /, args.join(" "));
    assert.equal(out.stderr, "", args.join(" "));
  }
  assert.equal(run("--version").stdout, `${version}\n`);
  const mcp = run("mcp", "config", "--client", "claude-code");
  assert.equal(mcp.status, 0, mcp.stderr);
  assert.match(mcp.stdout, /claude mcp add/);
  assert.match(mcp.stdout, /\$ARCHWAY_MCP_KEY/);
});

test("shopify adapt without graphql says which package to install, and names no stack trace", (t) => {
  const { dir, cli } = isolatedCopy(t, "./coverage.ts", "./scan.ts");
  const app = join(dir, "app");
  mkdirSync(app);
  const out = spawnSync(process.execPath, [cli, "shopify", "adapt", app, "--api-url", "http://127.0.0.1:4318", "--org-id", "00000000-0000-4000-8000-000000000001"], {
    cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "" },
  });
  assert.equal(out.status, 1);
  assert.equal(out.stderr, "archway shopify adapt requires the graphql package. Run pnpm install or install graphql.\n");
});
