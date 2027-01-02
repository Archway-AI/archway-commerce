import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { API_VERSION as ENGINE_API_VERSION } from "../../../src/http/api-version.ts";
import { TOOLSETS as MCP_TOOLSETS } from "../../mcp/src/config.ts";
import { API_VERSION as CLI_API_VERSION, TOOLSETS as CLI_TOOLSETS } from "./constants.ts";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const pkgDir = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(new URL("./cli.ts", import.meta.url));
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const STATIC_IMPORT = /^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"([^"]+)"/gm;
const ORG = "00000000-0000-4000-8000-000000000001";
const OWNER_KEY = `cmk_${"o".repeat(43)}`;

const execFileAsync = promisify(execFile);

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

function listFilesRecursive(rootDir: string, base = rootDir): string[] {
  const out: string[] = [];
  for (const item of readdirSync(rootDir, { withFileTypes: true })) {
    const full = join(rootDir, item.name);
    if (item.isDirectory()) out.push(...listFilesRecursive(full, base));
    else out.push(relative(base, full).replaceAll("\\", "/"));
  }
  return out.sort();
}

const NODE_FIRST_PATH = `${dirname(process.execPath)}${process.env.PATH ? `${delimiter}${process.env.PATH}` : ""}`;

async function runBinAsync(binPath: string, args: string[], cwd: string) {
  return execFileAsync(binPath, args, {
    cwd,
    env: { PATH: NODE_FIRST_PATH },
  }).then(
    (r) => ({ status: 0, stdout: r.stdout, stderr: r.stderr }),
    (e: { code?: number; stdout?: string; stderr?: string }) => ({ status: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }),
  );
}

function findInstalledPackageJson(pkgName: string, fromDir: string): string {
  let current = fromDir;
  while (true) {
    const candidate = join(current, "node_modules", ...pkgName.split("/"), "package.json");
    if (existsSync(candidate)) return realpathSync(candidate);
    const parent = dirname(current);
    if (parent === current) throw new Error(`runtime dependency ${pkgName} not found from ${fromDir}`);
    current = parent;
  }
}

function installTarballInNodeModules(tgzPath: string, projectDir: string, deps: readonly string[] = []) {
  const nodeModules = join(projectDir, "node_modules");
  const installedRoot = join(nodeModules, "@archway", "commerce-cli");
  const binDir = join(nodeModules, ".bin");
  mkdirSync(installedRoot, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "empty-consumer", private: true, type: "module" }));

  const untar = spawnSync("tar", ["-xzf", tgzPath, "--strip-components=1", "-C", installedRoot], { encoding: "utf8" });
  assert.equal(untar.status, 0, `tar extract failed: ${untar.stderr}`);

  const manifest = JSON.parse(readFileSync(join(installedRoot, "package.json"), "utf8")) as {
    name: string;
    private?: boolean;
    engines?: Record<string, string>;
    bin?: Record<string, string>;
    exports?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const binTarget = join(installedRoot, manifest.bin!.archway);
  const binLink = join(binDir, "archway");
  symlinkSync(relative(binDir, binTarget), binLink);

  for (const dep of deps) {
    const srcDep = dirname(findInstalledPackageJson(dep, pkgDir));
    const dstDep = join(nodeModules, ...dep.split("/"));
    mkdirSync(dirname(dstDep), { recursive: true });
    symlinkSync(srcDep, dstDep);
  }
  return { installedRoot, binLink, binTarget, manifest };
}

async function serveStub(t: TestContext, handle: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => handle(req, body, res));
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("the CLI's start-up imports name no npm package and stay inside packages/cli", () => {
  const closure = staticClosure(entry);
  assert.deepEqual(closure.packages, []);
  for (const file of closure.files) {
    assert.ok(!relative(pkgDir, file).startsWith(".."), `startup import escapes packages/cli: ${file}`);
  }
  assert.equal(CLI_API_VERSION, ENGINE_API_VERSION);
  assert.deepEqual(CLI_TOOLSETS, MCP_TOOLSETS);
});

test("help, version and mcp config run in a fresh directory where graphql cannot be resolved", (t) => {
  const { dir, cli } = isolatedCopy(t);
  assert.throws(() => createRequire(join(dir, "probe.js")).resolve("graphql"), { code: "MODULE_NOT_FOUND" });
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  for (const args of [
    ["--help"],
    ["shopify", "--help"],
    ["doctor", "--help"],
    ["app", "inspect", "--help"],
    ["shopify", "migrate-theme", "--help"],
    ["shopify", "adapt", "--help"],
    ["mcp", "config", "--help"],
    ["payments", "--help"],
    ["payments", "reconciliation", "--help"],
    ["payments", "reconciliation", "list", "--help"],
    ["payments", "reconciliation", "resolve", "--help"],
  ]) {
    const out = run(...args);
    assert.equal(out.status, 0, `${args.join(" ")}: ${out.stderr}`);
    assert.match(out.stdout, /Usage: archway /, args.join(" "));
    assert.equal(out.stderr, "", args.join(" "));
  }
  assert.equal(run("--version").stdout, `${version}\n`);
  const mcp = run("mcp", "config", "--client", "claude-code");
  assert.equal(mcp.status, 0, mcp.stderr);
  assert.match(mcp.stdout, /claude mcp add/);
  assert.match(mcp.stdout, /\$ARCHWAY_AGENT_KEY/);
});

test("shopify adapt without graphql says which package to install, and names no stack trace", (t) => {
  const { dir, cli } = isolatedCopy(t, "./coverage.ts", "./scan.ts");
  const app = join(dir, "app");
  mkdirSync(app);
  const out = spawnSync(process.execPath, [cli, "shopify", "adapt", app, "--api-url", "http://127.0.0.1:4318", "--org-id", ORG], {
    cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "" },
  });
  assert.equal(out.status, 1);
  assert.equal(out.stderr, "archway shopify adapt requires the graphql package. Run pnpm install or install graphql.\n");
});

test("npm pack builds a compiled JS CLI tarball that runs from node_modules/.bin/archway for help, mcp config, doctor, reconciliation, shopify adapt, and migrate-theme", async (t) => {
  const isolated = realpathSync(mkdtempSync(join(tmpdir(), "archway-cli-pack-")));
  t.after(() => rmSync(isolated, { recursive: true, force: true }));
  const packDir = join(isolated, "tarball");
  const zeroDepProject = join(isolated, "consumer-no-deps");
  const fullProject = join(isolated, "consumer-with-deps");
  mkdirSync(packDir);
  mkdirSync(zeroDepProject);
  mkdirSync(fullProject);

  const packed = spawnSync("npm", ["pack", "--pack-destination", packDir], { cwd: pkgDir, encoding: "utf8" });
  assert.equal(packed.status, 0, `npm pack failed: ${packed.stdout}\n${packed.stderr}`);
  const tgzName = packed.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  assert.ok(tgzName && tgzName.endsWith(".tgz"), `expected .tgz filename from npm pack, got: ${packed.stdout}`);
  const tgzPath = join(packDir, tgzName);
  assert.ok(existsSync(tgzPath), `packed tarball missing at ${tgzPath}`);

  const { installedRoot, binLink, binTarget, manifest } = installTarballInNodeModules(tgzPath, zeroDepProject);
  assert.equal(manifest.name, "@archway/commerce-cli");
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.engines?.node, ">=22.18.0");
  assert.equal(manifest.bin?.archway, "./dist/cli.js");
  assert.equal(manifest.exports?.["."], "./dist/cli.js");
  assert.equal(manifest.exports?.["./doctor"], "./dist/doctor.js");
  assert.equal(manifest.exports?.["./mcp-config"], "./dist/mcp-config.js");
  assert.equal(manifest.exports?.["./reconciliation"], "./dist/reconciliation.js");
  const runtimeDeps = ["@babel/parser", "graphql", "liquidjs", "smol-toml"] as const;
  for (const dep of runtimeDeps) {
    assert.ok(manifest.dependencies?.[dep], `missing runtime dependency ${dep}`);
  }

  const packedFiles = listFilesRecursive(installedRoot);
  assert.ok(packedFiles.includes("dist/cli.js"), "tarball must include dist/cli.js");
  assert.ok(packedFiles.includes("dist/doctor.js"), "tarball must include dist/doctor.js");
  assert.ok(packedFiles.includes("dist/mcp-config.js"), "tarball must include dist/mcp-config.js");
  assert.ok(packedFiles.includes("dist/reconciliation.js"), "tarball must include dist/reconciliation.js");
  assert.ok(packedFiles.includes("dist/schemas/admin.graphql"), "tarball must include dist/schemas/admin.graphql");
  assert.ok(packedFiles.includes("README.md"), "tarball must include README.md");
  assert.deepEqual(packedFiles.filter((f) => f.endsWith(".ts")), [], "tarball must not ship raw TypeScript files");
  assert.ok((statSync(binTarget).mode & 0o111) !== 0, "dist/cli.js must be executable");
  assert.ok(readFileSync(binTarget, "utf8").startsWith("#!/usr/bin/env node\n"), "dist/cli.js must carry a Node shebang");

  assert.throws(() => createRequire(join(zeroDepProject, "probe.js")).resolve("graphql"), { code: "MODULE_NOT_FOUND" });
  const closure = staticClosure(binTarget);
  assert.deepEqual(closure.packages, []);
  for (const file of closure.files) {
    assert.ok(!relative(installedRoot, file).startsWith(".."), `packed CLI import escapes tarball: ${file}`);
  }

  // Verify package exports resolve and execute under real node_modules rules on Node 26+.
  const exportCheck = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import { formatChecks } from "@archway/commerce-cli/doctor";',
        'import { mcpConfig } from "@archway/commerce-cli/mcp-config";',
        'import { RESOLUTIONS } from "@archway/commerce-cli/reconciliation";',
        'console.log(JSON.stringify({ doctor: typeof formatChecks, mcp: typeof mcpConfig, resolutions: RESOLUTIONS.length }));',
      ].join("\n"),
    ],
    { cwd: zeroDepProject, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
  );
  assert.equal(exportCheck.status, 0, exportCheck.stderr);
  assert.deepEqual(JSON.parse(exportCheck.stdout), { doctor: "function", mcp: "function", resolutions: 4 });

  const helpOut = await runBinAsync(binLink, ["--help"], zeroDepProject);
  assert.equal(helpOut.status, 0, helpOut.stderr);
  assert.match(helpOut.stdout, /Usage: archway doctor/);
  assert.match(helpOut.stdout, /Usage: archway payments reconciliation list/);
  assert.equal(helpOut.stderr, "");

  const versionOut = await runBinAsync(binLink, ["--version"], zeroDepProject);
  assert.equal(versionOut.status, 0, versionOut.stderr);
  assert.equal(versionOut.stdout, `${version}\n`);

  const mcpOut = await runBinAsync(binLink, ["mcp", "config", "--client", "cursor"], zeroDepProject);
  assert.equal(mcpOut.status, 0, mcpOut.stderr);
  const mcpJson = JSON.parse(mcpOut.stdout) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
  assert.equal(mcpJson.mcpServers["archway-commerce"].command, "archway-commerce-mcp");
  assert.deepEqual(mcpJson.mcpServers["archway-commerce"].args, ["--toolsets", "core"]);
  assert.equal(mcpJson.mcpServers["archway-commerce"].env.ARCHWAY_AGENT_KEY, "$ARCHWAY_AGENT_KEY");

  const mcpHttpOut = await runBinAsync(binLink, ["mcp", "config", "--transport", "http", "--client", "cursor"], zeroDepProject);
  assert.equal(mcpHttpOut.status, 0, mcpHttpOut.stderr);
  assert.deepEqual(JSON.parse(mcpHttpOut.stdout), {
    mcpServers: { "archway-commerce": { type: "http", url: "http://127.0.0.1:4715/mcp" } },
  });

  const seen: { method?: string; url?: string; auth?: string; key?: string; body: string }[] = [];
  const stubUrl = await serveStub(t, (req, body, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      key: req.headers["idempotency-key"] as string | undefined,
      body,
    });
    if (req.url === "/health" || req.url === "/api/health") {
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    }
    if (req.url === "/ready") {
      return res.writeHead(200, { "content-type": "application/json", "x-archway-version": "0.1.0-beta.10" }).end(JSON.stringify({ ok: true }));
    }
    if (req.url === "/") {
      return res.writeHead(200, { "content-type": "application/json", "x-archway-version": "0.1.0-beta.10" }).end(JSON.stringify({
        service: "archway-commerce",
        version: "0.1.0-beta.10",
        apiVersion: CLI_API_VERSION,
      }));
    }
    if (req.url === "/playground") {
      return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>");
    }
    if (req.url === `/admin/v1/orgs/${ORG}/payments/reconciliation` && req.method === "GET") {
      if (req.headers.authorization !== `Bearer ${OWNER_KEY}`) {
        return res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "forbidden" }));
      }
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        items: [
          {
            operationId: "op_pp_42",
            provider: "paypal",
            kind: "confirm",
            state: "reconciling",
            reason: "shipping_address_mismatch",
            orderId: "00000000-0000-4000-8000-000000000099",
            orderNumber: 1099,
            checkoutId: "00000000-0000-4000-8000-000000000088",
            providerOperationId: "CAP-99",
            amountMinor: "4999",
            currency: "USD",
            candidates: [
              { id: "REF-99", status: "COMPLETED", amountMinor: "4999", currency: "USD", createdAt: null, correlationTag: null },
            ],
            createdAt: "2026-04-01T10:00:00.000Z",
            updatedAt: "2026-04-01T10:01:00.000Z",
          },
        ],
        counts: { total: 1, reconciling: 1, needsManualResolution: 0, unknown: 0 },
      }));
    }
    if (req.url === `/admin/v1/orgs/${ORG}/payments/reconciliation/op_pp_42/resolve` && req.method === "POST") {
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        ok: true,
        operationId: "op_pp_42",
        provider: "paypal",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
        providerReferenceId: "CAP-99",
        resolvedBy: "person:owner-1",
        resolvedAt: "2026-04-01T10:02:00.000Z",
      }));
    }
    return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
  });

  const doctorOut = await runBinAsync(binLink, ["doctor", "--api-url", stubUrl, "--admin-url", stubUrl, "--json"], zeroDepProject);
  assert.equal(doctorOut.status, 0, doctorOut.stdout + doctorOut.stderr);
  const doctorReport = JSON.parse(doctorOut.stdout) as { ok: boolean; checks: { name: string; status: string; detail: string }[] };
  assert.equal(doctorReport.ok, true);
  const versionCheck = doctorReport.checks.find((c) => c.name === "engine / image version");
  assert.equal(versionCheck?.status, "ok");
  assert.match(versionCheck?.detail ?? "", /engine 0\.1\.0-beta\.10/);

  const listOut = await runBinAsync(
    binLink,
    ["payments", "reconciliation", "list", "--api-url", stubUrl, "--org-id", ORG, "--token", OWNER_KEY],
    zeroDepProject,
  );
  assert.equal(listOut.status, 0, listOut.stderr);
  assert.match(listOut.stdout, /op_pp_42 \[paypal\/confirm\] state=reconciling amount=49\.99 USD \(4999 minor\)/);
  assert.match(listOut.stdout, /order=#1099 orderId=00000000-0000-4000-8000-000000000099 checkout=00000000-0000-4000-8000-000000000088 ref=CAP-99/);
  assert.match(listOut.stdout, /REF-99 status=COMPLETED amount=49\.99 USD \(4999 minor\)/);
  assert.doesNotMatch(listOut.stdout, /\[paypal\/operation\]|at=null|tag=null/);
  assert.ok(!listOut.stdout.includes(OWNER_KEY));

  const resolveOut = await runBinAsync(
    binLink,
    [
      "payments", "reconciliation", "resolve",
      "--api-url", stubUrl, "--org-id", ORG, "--token", OWNER_KEY,
      "--operation-id", "op_pp_42", "--resolution", "confirm",
      "--reason", "Address confirmed in PayPal", "--idempotency-key", "pack-resolve-42",
    ],
    zeroDepProject,
  );
  assert.equal(resolveOut.status, 0, resolveOut.stderr);
  assert.match(resolveOut.stdout, /Resolved payment operation op_pp_42/);
  const postCall = seen.find((s) => s.method === "POST");
  assert.equal(postCall?.key, "pack-resolve-42");
  assert.deepEqual(JSON.parse(postCall?.body ?? "{}"), { resolution: "confirm", reason: "Address confirmed in PayPal" });

  const missingDepApp = join(zeroDepProject, "missing-dep-app");
  mkdirSync(missingDepApp);
  const missingDepAdapt = await runBinAsync(
    binLink,
    ["shopify", "adapt", missingDepApp, "--api-url", "http://127.0.0.1:4318", "--org-id", ORG],
    zeroDepProject,
  );
  assert.equal(missingDepAdapt.status, 1);
  assert.equal(missingDepAdapt.stderr, "archway shopify adapt requires the graphql package. Run pnpm install or install graphql.\n");

  // Install into a clean project with only the four declared runtime dependencies and run shopify adapt + migrate-theme.
  const installedFull = installTarballInNodeModules(tgzPath, fullProject, runtimeDeps);
  const fixtureApp = join(fullProject, "fixture-shopify-app");
  mkdirSync(join(fixtureApp, "app"), { recursive: true });
  writeFileSync(
    join(fixtureApp, "shopify.app.toml"),
    [
      'name = "Fixture App"',
      "embedded = false",
      "[access_scopes]",
      'scopes = "read_products,write_orders,read_price_rules"',
      "[[webhooks.subscriptions]]",
      'topics = ["orders/create", "products/update"]',
      'filter = "financial_status:paid"',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(fixtureApp, "app", "queries.ts"),
    [
      "export const LIST_PRODUCTS = `#graphql",
      "  query ListProducts { products(first: 5) { nodes { id title } } }",
      "`;",
      "export const REFUSED_EXCHANGE = `#graphql",
      "  mutation ProcessExchange($id: ID!, $line: ID!, $variant: ID!) {",
      "    returnProcess(input: { returnId: $id, returnLineItems: [{ id: $line, quantity: 1 }], exchangeLineItems: [{ id: $variant, quantity: 1 }] }) {",
      "      userErrors { field message }",
      "    }",
      "  }",
      "`;",
      "",
    ].join("\n"),
  );

  const adaptConfigOut = join(fullProject, "archway.shopify.json");
  const adaptOut = await runBinAsync(
    installedFull.binLink,
    ["shopify", "adapt", fixtureApp, "--api-url", "http://127.0.0.1:4318", "--org-id", ORG, "--output", adaptConfigOut],
    fullProject,
  );
  assert.equal(adaptOut.status, 0, adaptOut.stderr);
  assert.equal(adaptOut.stderr, "");
  assert.match(adaptOut.stdout, /Admin GraphQL coverage source: bundled Admin GraphQL schema \(dist\/schemas\/admin\.graphql\)/);
  assert.match(adaptOut.stdout, /\| Webhook \| orders\/create \(filter: financial_status:paid\) \| Supported \| Emitted by Archway\. Filter syntax valid/);
  assert.match(adaptOut.stdout, /\| Required scope \| read_products \| Supported \|/);
  assert.match(adaptOut.stdout, /\| Required scope \| read_price_rules \| Unsupported \| Removed in API version 2026-10/);
  assert.match(adaptOut.stdout, /\| Admin GraphQL \| ListProducts \| Schema compatible \|/);
  assert.match(adaptOut.stdout, /\| Admin GraphQL \| ProcessExchange \| Explicitly refused at runtime \|/);

  const adaptConfig = JSON.parse(readFileSync(adaptConfigOut, "utf8")) as {
    apiBaseUrl: string;
    orgId: string;
    adminApi: { tokenEnv: string };
    adminGraphql: { url: string; tokenHeader: string; tokenEnv: string } | null;
    writeTokenGuidance?: string;
  };
  assert.equal(adaptConfig.apiBaseUrl, "http://127.0.0.1:4318");
  assert.equal(adaptConfig.orgId, ORG);
  assert.equal(adaptConfig.adminApi.tokenEnv, "ARCHWAY_OWNER_KEY");
  assert.equal(adaptConfig.adminGraphql?.url, `http://127.0.0.1:4318/admin/api/${CLI_API_VERSION}/graphql.json`);
  assert.equal(adaptConfig.adminGraphql?.tokenEnv, "ARCHWAY_OWNER_KEY");
  assert.ok(adaptConfig.writeTokenGuidance, "writeTokenGuidance must be written for write scopes / mutations");

  const fixtureTheme = join(fullProject, "fixture-theme");
  mkdirSync(join(fixtureTheme, "templates"), { recursive: true });
  mkdirSync(join(fixtureTheme, "sections"), { recursive: true });
  writeFileSync(join(fixtureTheme, "templates", "index.json"), JSON.stringify({ sections: { hero: { type: "image-banner" } }, order: ["hero"] }));
  writeFileSync(
    join(fixtureTheme, "sections", "image-banner.liquid"),
    '<section>{{ section.settings.heading }}</section>{% schema %}{"name":"Hero","settings":[{"id":"heading","type":"text","label":"Heading"}]}{% endschema %}',
  );
  const planDir = join(fullProject, "theme-plan");
  const themeOut = await runBinAsync(
    installedFull.binLink,
    ["shopify", "migrate-theme", fixtureTheme, "--target", "astro", "--out", planDir, "--api-url", "http://127.0.0.1:4318", "--org-id", ORG],
    fullProject,
  );
  assert.equal(themeOut.status, 0, themeOut.stderr);
  assert.match(themeOut.stdout, /Templates: 1, sections: 1/);
  assert.ok(existsSync(join(planDir, "theme-migration-plan.json")));
  assert.ok(existsSync(join(planDir, "THEME_MIGRATION.md")));
});

type PackedDep = {
  name: string;
  version: string;
  manifest: Record<string, unknown>;
  tarballName: string;
  tarballBytes: Buffer;
  shasum: string;
  integrity: string;
};

function packDeclaredDependencyClosure(scratchDir: string): Map<string, PackedDep> {
  const cliManifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const seen = new Map<string, PackedDep>();
  const stageRoot = join(scratchDir, "dep-stage");
  mkdirSync(stageRoot, { recursive: true });

  const walk = (depName: string, fromDir: string) => {
    const pkgJsonPath = findInstalledPackageJson(depName, fromDir);
    const depDir = dirname(pkgJsonPath);
    const manifest = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown> & {
      name: string;
      version: string;
      dependencies?: Record<string, string>;
    };
    const key = `${manifest.name}@${manifest.version}`;
    if (seen.has(key)) return;

    const slug = `${manifest.name.replace(/^@/, "").replaceAll("/", "-")}-${manifest.version}`;
    const pkgStage = join(stageRoot, slug);
    const pkgPayloadDir = join(pkgStage, "package");
    mkdirSync(pkgStage, { recursive: true });
    cpSync(depDir, pkgPayloadDir, { recursive: true, dereference: true });

    const tarballName = `${slug}.tgz`;
    const tarballPath = join(stageRoot, tarballName);
    const tarRes = spawnSync("tar", ["-czf", tarballPath, "-C", pkgStage, "package"], { encoding: "utf8" });
    assert.equal(tarRes.status, 0, `tar failed for ${key}: ${tarRes.stderr}`);
    const tarballBytes = readFileSync(tarballPath);
    const shasum = createHash("sha1").update(tarballBytes).digest("hex");
    const integrity = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;

    seen.set(key, { name: manifest.name, version: manifest.version, manifest, tarballName, tarballBytes, shasum, integrity });
    for (const childDep of Object.keys(manifest.dependencies ?? {})) {
      walk(childDep, depDir);
    }
  };

  for (const depName of Object.keys(cliManifest.dependencies ?? {})) {
    walk(depName, pkgDir);
  }
  return seen;
}

function assertNoSymlinksEscape(rootDir: string, allowedRoot: string) {
  const realAllowed = realpathSync(allowedRoot);
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const target = realpathSync(full);
        const rel = relative(realAllowed, target);
        assert.ok(!rel.startsWith("..") && !rel.startsWith("/"), `symlink ${full} escapes ${realAllowed} -> ${target}`);
      } else if (st.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(rootDir);
}

test("genuine empty-project npm install of packed @archway/commerce-cli tarball runs offline without workspace symlinks for --help, doctor --json, shopify adapt, migrate-theme, and mcp config", async (t) => {
  const isolated = realpathSync(mkdtempSync(join(tmpdir(), "archway-cli-empty-install-")));
  t.after(() => rmSync(isolated, { recursive: true, force: true }));

  const packDir = join(isolated, "pack");
  const registryScratch = join(isolated, "registry");
  const npmCacheDir = join(isolated, "npm-cache");
  const emptyProject = join(isolated, "empty-consumer");
  mkdirSync(packDir);
  mkdirSync(registryScratch);
  mkdirSync(npmCacheDir);
  mkdirSync(emptyProject);

  const packed = spawnSync("npm", ["pack", "--pack-destination", packDir], { cwd: pkgDir, encoding: "utf8" });
  assert.equal(packed.status, 0, `npm pack failed: ${packed.stdout}\n${packed.stderr}`);
  const tgzName = packed.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  assert.ok(tgzName && tgzName.endsWith(".tgz"), `expected .tgz filename from npm pack, got: ${packed.stdout}`);
  const tgzPath = join(packDir, tgzName);

  const depsByKey = packDeclaredDependencyClosure(registryScratch);
  const byName = new Map<string, PackedDep[]>();
  const byTarball = new Map<string, PackedDep>();
  for (const dep of depsByKey.values()) {
    byName.set(dep.name, [...(byName.get(dep.name) ?? []), dep]);
    byTarball.set(dep.tarballName, dep);
  }

  let registryUrl = "";
  registryUrl = await serveStub(t, (req, _body, res) => {
    const rawPath = (req.url ?? "/").split("?")[0] ?? "/";
    if (rawPath.startsWith("/-/tarball/")) {
      const name = decodeURIComponent(rawPath.slice("/-/tarball/".length));
      const dep = byTarball.get(name);
      if (!dep) return res.writeHead(404).end();
      return res.writeHead(200, { "content-type": "application/octet-stream" }).end(dep.tarballBytes);
    }
    const pkgName = decodeURIComponent(rawPath.slice(1));
    const versions = byName.get(pkgName);
    if (!versions || versions.length === 0) {
      return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: `Not found: ${pkgName}` }));
    }
    const latest = versions.at(-1)!;
    const versionsObj = Object.fromEntries(
      versions.map((d) => [
        d.version,
        {
          ...d.manifest,
          dist: {
            tarball: `${registryUrl}/-/tarball/${encodeURIComponent(d.tarballName)}`,
            shasum: d.shasum,
            integrity: d.integrity,
          },
        },
      ]),
    );
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      name: pkgName,
      "dist-tags": { latest: latest.version },
      versions: versionsObj,
    }));
  });

  writeFileSync(join(emptyProject, "package.json"), JSON.stringify({ name: "empty-consumer", private: true, type: "module" }, null, 2));

  const installResult = await execFileAsync(
    "npm",
    [
      "install",
      "--registry", registryUrl,
      "--cache", npmCacheDir,
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      tgzPath,
    ],
    {
      cwd: emptyProject,
      env: { PATH: NODE_FIRST_PATH, HOME: isolated },
    },
  ).then(
    (r) => ({ status: 0, stdout: r.stdout, stderr: r.stderr }),
    (e: { code?: number; stdout?: string; stderr?: string }) => ({ status: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }),
  );
  assert.equal(installResult.status, 0, `npm install failed:\n${installResult.stdout}\n${installResult.stderr}`);

  const installedCliDir = join(emptyProject, "node_modules", "@archway", "commerce-cli");
  const binLink = join(emptyProject, "node_modules", ".bin", "archway");
  assert.ok(existsSync(installedCliDir), "node_modules/@archway/commerce-cli must exist");
  assert.equal(lstatSync(installedCliDir).isSymbolicLink(), false, "installed CLI must be unpacked, not symlinked");
  assert.ok(
    !relative(emptyProject, realpathSync(installedCliDir)).startsWith(".."),
    "installed CLI must resolve inside the empty consumer project",
  );
  assertNoSymlinksEscape(join(emptyProject, "node_modules"), emptyProject);

  const consumerPkgText = readFileSync(join(emptyProject, "package.json"), "utf8");
  const consumerLockText = readFileSync(join(emptyProject, "package-lock.json"), "utf8");
  assert.doesNotMatch(consumerPkgText, /packages\/cli\/src/, "package.json must not reference workspace packages/cli/src");
  assert.doesNotMatch(consumerLockText, /packages\/cli\/src/, "package-lock.json must not reference workspace packages/cli/src");

  const helpOut = await runBinAsync(binLink, ["--help"], emptyProject);
  assert.equal(helpOut.status, 0, helpOut.stderr);
  assert.match(helpOut.stdout, /Usage: archway doctor/);
  assert.match(helpOut.stdout, /Usage: archway shopify adapt/);

  const stubUrl = await serveStub(t, (req, _body, res) => {
    if (req.url === "/health" || req.url === "/api/health") {
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    }
    if (req.url === "/ready") {
      return res.writeHead(200, { "content-type": "application/json", "x-archway-version": "0.1.0-beta.11" }).end(JSON.stringify({ ok: true }));
    }
    if (req.url === "/") {
      return res.writeHead(200, { "content-type": "application/json", "x-archway-version": "0.1.0-beta.11" }).end(JSON.stringify({
        service: "archway-commerce",
        version: "0.1.0-beta.11",
        apiVersion: CLI_API_VERSION,
      }));
    }
    if (req.url === "/playground") {
      return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>");
    }
    return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
  });

  const doctorOut = await runBinAsync(binLink, ["doctor", "--api-url", stubUrl, "--admin-url", stubUrl, "--json"], emptyProject);
  assert.equal(doctorOut.status, 0, doctorOut.stdout + doctorOut.stderr);
  assert.equal((JSON.parse(doctorOut.stdout) as { ok: boolean }).ok, true);

  const appDir = join(emptyProject, "sample-shopify-app");
  mkdirSync(join(appDir, "app"), { recursive: true });
  writeFileSync(
    join(appDir, "shopify.app.toml"),
    ['name = "Clean Install App"', "[access_scopes]", 'scopes = "read_products"', "[[webhooks.subscriptions]]", 'topics = ["orders/create"]', ""].join("\n"),
  );
  writeFileSync(
    join(appDir, "app", "query.ts"),
    'export const Q = `#graphql\n  query Products { products(first: 2) { nodes { id title } } }\n`;\n',
  );
  const adaptConfigPath = join(emptyProject, "archway.shopify.json");
  const adaptOut = await runBinAsync(
    binLink,
    ["shopify", "adapt", appDir, "--output", adaptConfigPath],
    emptyProject,
  );
  assert.equal(adaptOut.status, 0, adaptOut.stderr);
  assert.match(adaptOut.stdout, /Admin GraphQL coverage source: bundled Admin GraphQL schema \(dist\/schemas\/admin\.graphql\)/);
  assert.match(adaptOut.stdout, /\| Admin GraphQL \| Products \| Schema compatible \|/);
  assert.ok(existsSync(adaptConfigPath));
  const cleanAdaptCfg = JSON.parse(readFileSync(adaptConfigPath, "utf8")) as {
    apiBaseUrl: string;
    orgId: string;
    adminApi: { tokenEnv: string };
  };
  assert.equal(cleanAdaptCfg.apiBaseUrl, "http://127.0.0.1:4318");
  assert.equal(cleanAdaptCfg.orgId, ORG);
  assert.equal(cleanAdaptCfg.adminApi.tokenEnv, "ARCHWAY_ADMIN_TOKEN");

  const themeDir = join(emptyProject, "sample-theme");
  mkdirSync(join(themeDir, "templates"), { recursive: true });
  mkdirSync(join(themeDir, "sections"), { recursive: true });
  writeFileSync(join(themeDir, "templates", "index.json"), JSON.stringify({ sections: { hero: { type: "hero" } }, order: ["hero"] }));
  writeFileSync(
    join(themeDir, "sections", "hero.liquid"),
    '<section>{{ section.settings.title }}</section>{% schema %}{"name":"Hero","settings":[{"id":"title","type":"text","label":"Title"}]}{% endschema %}',
  );
  const themePlanDir = join(emptyProject, "theme-plan");
  const themeOut = await runBinAsync(
    binLink,
    ["shopify", "migrate-theme", themeDir, "--target", "astro", "--out", themePlanDir, "--api-url", "http://127.0.0.1:4318", "--org-id", ORG],
    emptyProject,
  );
  assert.equal(themeOut.status, 0, themeOut.stderr);
  assert.match(themeOut.stdout, /Templates: 1, sections: 1/);
  assert.ok(existsSync(join(themePlanDir, "theme-migration-plan.json")));

  const mcpCursor = await runBinAsync(binLink, ["mcp", "config", "--client", "cursor"], emptyProject);
  assert.equal(mcpCursor.status, 0, mcpCursor.stderr);
  const mcpJson = JSON.parse(mcpCursor.stdout) as { mcpServers: Record<string, { command: string; args: string[] }> };
  assert.equal(mcpJson.mcpServers["archway-commerce"].command, "archway-commerce-mcp");

  const mcpAll = await runBinAsync(binLink, ["mcp", "config"], emptyProject);
  assert.equal(mcpAll.status, 0, mcpAll.stderr);
  assert.match(mcpAll.stdout, /@archway-ai\/mcp is currently private and installed from a repo checkout until published to npm/);
  assert.match(mcpAll.stdout, /scripts\/quickstart\.sh --mcp/);
});
